import { constants } from "node:fs";
import { access, mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { PupilError } from "../core/types.js";

/** Presets `pupil init` can scaffold. Both default to the local mock agent so the first run is green. */
export const INIT_PRESETS = ["openai-chat", "iris-http"] as const;
export type InitPreset = (typeof INIT_PRESETS)[number];

export interface InitOptions {
  /** Directory to scaffold into. */
  dir: string;
  preset?: InitPreset;
  /** The agent's API root (`openai-chat`) or origin (`iris-http`). Defaults to the local mock agent. */
  baseUrl?: string;
  /** Name of the env var holding the key. Only the name is ever written, never a key. */
  apiKeyEnv?: string;
  /** Exact `@irisworks/pupil` version the CI workflow installs. */
  pupilVersion: string;
  /** Overwrite files that already exist. */
  force?: boolean;
  /** Skip the GitHub Actions workflow. */
  ci?: boolean;
}

export interface InitFile {
  /** Path relative to the target directory, always `/`-separated. */
  path: string;
  content: string;
}

export interface InitResult {
  /** Files written, relative to the target directory. */
  written: string[];
  /** Files that already existed and were overwritten (a subset of `written`). */
  overwritten: string[];
  preset: InitPreset;
  baseUrl: string;
  apiKeyEnv: string | undefined;
}

const MOCK_ORIGIN = "http://127.0.0.1:5050";
const DEFAULT_BASE_URLS: Record<InitPreset, string> = {
  "openai-chat": `${MOCK_ORIGIN}/v1`,
  "iris-http": MOCK_ORIGIN,
};
const DEFAULT_API_KEY_ENV = "OPENAI_API_KEY";
// Same shape the openai presets accept; checked here so a bad name fails at init, not first run.
const API_KEY_ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*(_API_KEY|_KEY|_TOKEN)$/;
const PUPIL_VERSION = /^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$/;

function validateBaseUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new PupilError(`--base-url "${value}" is not a valid URL`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new PupilError("--base-url must start with http:// or https://");
  }
  if (url.username || url.password) {
    throw new PupilError(
      "--base-url must not contain credentials; put the key in an environment variable instead",
    );
  }
  // The value lands in a `${VAR:-default}` template, so anything that could end the template
  // early, start a new one, or break out of the YAML string is refused rather than escaped.
  if (/[\s"'`$\\{}]/.test(value)) {
    throw new PupilError(`--base-url "${value}" contains characters that are not allowed`);
  }
  return value.replace(/\/+$/, "");
}

export function buildInitFiles(options: InitOptions): { files: InitFile[]; plan: InitResult } {
  const preset = options.preset ?? "openai-chat";
  if (!INIT_PRESETS.includes(preset)) {
    throw new PupilError(`--preset must be one of: ${INIT_PRESETS.join(", ")}`);
  }
  const baseUrl = validateBaseUrl(options.baseUrl ?? DEFAULT_BASE_URLS[preset]);
  const apiKeyEnv =
    preset === "openai-chat" ? (options.apiKeyEnv ?? DEFAULT_API_KEY_ENV) : undefined;
  if (options.apiKeyEnv !== undefined && preset !== "openai-chat") {
    throw new PupilError(
      "--api-key-env only applies to --preset openai-chat; iris-http reads IRIS_API_TOKEN",
    );
  }
  if (apiKeyEnv !== undefined && !API_KEY_ENV_NAME.test(apiKeyEnv)) {
    throw new PupilError(
      `--api-key-env "${apiKeyEnv}" must be an env var name ending in _API_KEY, _KEY or _TOKEN`,
    );
  }
  if (!PUPIL_VERSION.test(options.pupilVersion)) {
    throw new PupilError(
      `pupil version "${options.pupilVersion}" must be an exact version such as 0.4.0`,
    );
  }

  const secretEnv = apiKeyEnv ?? "IRIS_API_TOKEN";
  const driverConfig = [
    `    baseUrl: \${AGENT_BASE_URL:-${baseUrl}}`,
    ...(apiKeyEnv
      ? [
          "    # The NAME of the env var holding your key. The key itself never goes in a file.",
          "    # Unset or empty means no auth header, which suits local servers.",
          `    apiKeyEnv: ${apiKeyEnv}`,
          "    # model: gpt-4o-mini      # sent as `model`; servers hosting one model ignore it",
        ]
      : [
          "    # Auth comes from the IRIS_API_TOKEN environment variable (or `pupil run --bearer-token`).",
        ]),
  ].join("\n");

  const config = `# Pupil project config. Docs: https://github.com/irisworks/iris-pupil#readme
scenarios: evals

driver:
  type: rest
  preset: ${preset}
  config:
    # AGENT_BASE_URL overrides the default, so CI can point at a different deployment.
    # The default is the local mock agent: \`pupil mock-agent --port 5050\`.
${driverConfig}

# Run history. \`pupil baseline <runId>\` marks the run later runs are compared against.
history:
  dir: .pupil

# Optional: name the agent so \`pupil compare\` can tell runs of different agents apart.
# target:
#   system: my-agent
`;

  const scenario = `id: hello
name: Agent answers a basic request
tags:
  - smoke
# A smoke test: it passes when the agent replies with anything at all. Once that is green on your
# agent, tighten it with an assertion on something the agent must say or do. See the quickstart.
input: Hello! Please reply with a short greeting.
expect:
  assertions:
    - type: regex
      target: response.text
      value: "\\\\S"
  thresholds:
    - metric: latency_ms
      max: 30000
`;

  const files: InitFile[] = [
    { path: "pupil.config.yaml", content: config },
    { path: "evals/hello.yaml", content: scenario },
  ];

  if (options.ci !== false) {
    files.push({
      path: ".github/workflows/pupil.yml",
      content: `name: Pupil

on:
  pull_request:

permissions:
  contents: read
  pull-requests: write # lets the action create and update its single PR comment

jobs:
  pupil:
    runs-on: ubuntu-latest
    timeout-minutes: 20
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 22
      # Pins the action to the release tag that matches the Pupil version it installs.
      - uses: irisworks/iris-pupil@v${options.pupilVersion}
        with:
          version: "${options.pupilVersion}"
          scenarios: evals
        env:
          # CI cannot reach 127.0.0.1 on your laptop. Set a repository variable AGENT_BASE_URL to a
          # deployment CI can reach, and a repository secret ${secretEnv} if it needs a key.
          AGENT_BASE_URL: \${{ vars.AGENT_BASE_URL }}
          ${secretEnv}: \${{ secrets.${secretEnv} }}
`,
    });
  }

  return {
    files,
    plan: { written: files.map((f) => f.path), overwritten: [], preset, baseUrl, apiKeyEnv },
  };
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Writes the scaffold. Existing files are never touched unless `force` is set, and the check is
 * made for every file before the first write, so a refusal leaves the directory exactly as it was.
 */
export async function scaffoldProject(options: InitOptions): Promise<InitResult> {
  const { files, plan } = buildInitFiles(options);
  const taken: string[] = [];
  for (const file of files) {
    if (await exists(join(options.dir, file.path))) taken.push(file.path);
  }
  if (taken.length > 0 && !options.force) {
    throw new PupilError(
      `Refusing to overwrite existing file${taken.length === 1 ? "" : "s"}: ${taken.join(", ")}. ` +
        "Re-run with --force to replace them, or --no-ci to leave the workflow alone.",
    );
  }
  for (const file of files) {
    const target = join(options.dir, file.path);
    await mkdir(dirname(target), { recursive: true });
    // `wx` makes a file that appeared after the check above an error instead of a silent overwrite.
    await writeFile(target, file.content, { encoding: "utf-8", flag: options.force ? "w" : "wx" });
  }
  return { ...plan, overwritten: taken };
}
