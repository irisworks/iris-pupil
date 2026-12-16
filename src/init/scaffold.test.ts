import { spawn, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { loadPupilConfig } from "../core/config.js";
import { createIrisMockAgent, type IrisMockAgent } from "../mock/irisMockAgent.js";
import { loadScenarios } from "../scenario/index.js";
import { buildInitFiles, scaffoldProject } from "./scaffold.js";

const cliPath = join(process.cwd(), "dist", "cli", "index.js");

function cli(args: string[], cwd: string, env: Record<string, string> = {}) {
  const base = { ...process.env };
  // Nothing here may reach a real network, tracer or judge.
  for (const key of Object.keys(base)) {
    if (/^(LANGFUSE_|JUDGE_|LITELLM_|IRIS_|OPENAI_|AGENT_|GITHUB_STEP_SUMMARY)/.test(key)) {
      delete base[key];
    }
  }
  return spawnSync(process.execPath, [cliPath, ...args], {
    cwd,
    encoding: "utf-8",
    env: { ...base, ...env },
    timeout: 60_000,
  });
}

/** Async so an in-process mock agent in this test process can still answer while the CLI runs. */
function cliAsync(
  args: string[],
  cwd: string,
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(LANGFUSE_|JUDGE_|LITELLM_|IRIS_|OPENAI_|AGENT_|GITHUB_STEP_SUMMARY)/.test(key)) {
      delete env[key];
    }
  }
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliPath, ...args], { cwd, env });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => child.kill(), 60_000);
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    child.on("error", reject);
    child.on("close", (status) => {
      clearTimeout(timer);
      resolve({ status, stdout, stderr });
    });
  });
}

describe("pupil init", () => {
  let dir: string;
  let mock: IrisMockAgent | undefined;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "pupil-init-"));
  });

  afterEach(async () => {
    await mock?.close();
    mock = undefined;
    await rm(dir, { recursive: true, force: true });
  });

  async function startMock(): Promise<number> {
    mock = createIrisMockAgent({ port: 0, apiToken: false });
    return (await mock.listen()).port;
  }

  it.each([
    ["openai-chat", (port: number) => `http://127.0.0.1:${port}/v1`],
    ["iris-http", (port: number) => `http://127.0.0.1:${port}`],
  ])(
    "scaffolds a project whose scenario runs green against the mock agent (%s)",
    async (preset, url) => {
      const port = await startMock();

      const init = cli(["init", "--preset", preset, "--base-url", url(port)], dir);
      expect(init.status, init.stderr).toBe(0);
      expect(init.stdout).toContain("Created pupil.config.yaml");
      expect(init.stdout).toContain("Created evals/hello.yaml");
      expect(init.stdout).toContain("Created .github/workflows/pupil.yml");

      const run = await cliAsync(["run", "--json"], dir);
      expect(run.status, run.stderr).toBe(0);
      const payload = JSON.parse(run.stdout) as {
        verdict: string;
        summary: { total: number; passed: number; needsReview: number };
      };
      expect(payload.verdict).toBe("pass");
      expect(payload.summary).toMatchObject({ total: 1, passed: 1, needsReview: 0 });
      // The scenario really reached the agent.
      expect(mock?.requests.length ?? 0).toBeGreaterThan(0);
    },
  );

  it("the bundled iris-basic example is green against the mock agent", async () => {
    const port = await startMock();
    const run = await cliAsync(
      [
        "run",
        join(process.cwd(), "examples/scenarios/iris-basic.yaml"),
        "--base-url",
        `http://127.0.0.1:${port}`,
        "--history-dir",
        join(dir, ".pupil"),
        "--json",
      ],
      dir,
    );
    expect(run.status, run.stderr).toBe(0);
    expect(JSON.parse(run.stdout)).toMatchObject({ verdict: "pass" });
  });

  it("generates files that load through the real config and scenario loaders", async () => {
    await scaffoldProject({ dir, pupilVersion: "0.4.0" });
    const config = await loadPupilConfig({ configPath: join(dir, "pupil.config.yaml") });
    expect(config.driver.preset).toBe("openai-chat");
    expect(config.driver.config).toMatchObject({
      baseUrl: "http://127.0.0.1:5050/v1",
      apiKeyEnv: "OPENAI_API_KEY",
    });
    const scenarios = await loadScenarios(join(dir, "evals"));
    expect(scenarios.map((s) => s.id)).toEqual(["hello"]);
    // Smoke scenario needs no manual scoring, or it would end needs_review.
    expect(scenarios[0].expect.manual).toBeUndefined();
  });

  it("AGENT_BASE_URL overrides the configured default", async () => {
    await scaffoldProject({ dir, pupilVersion: "0.4.0" });
    const config = await loadPupilConfig({
      configPath: join(dir, "pupil.config.yaml"),
      env: { AGENT_BASE_URL: "https://agent.example.test/v1" },
    });
    expect(config.driver.config).toMatchObject({ baseUrl: "https://agent.example.test/v1" });
  });

  it("writes a CI workflow that uses the pupil action pinned to the matching version", async () => {
    const { files } = buildInitFiles({ dir, pupilVersion: "0.4.0" });
    const workflow = files.find((f) => f.path === ".github/workflows/pupil.yml");
    const doc = parse(workflow?.content ?? "") as {
      permissions: Record<string, string>;
      jobs: { pupil: { steps: Array<{ uses?: string; with?: Record<string, string> }> } };
    };
    expect(doc.permissions["pull-requests"]).toBe("write");
    const action = doc.jobs.pupil.steps.find((s) => s.uses?.startsWith("irisworks/iris-pupil@"));
    expect(action?.uses).toBe("irisworks/iris-pupil@v0.4.0");
    expect(action?.with).toMatchObject({ version: "0.4.0", scenarios: "evals" });
  });

  it("never overwrites existing files, and writes nothing when any file is taken", async () => {
    await writeFile(join(dir, "pupil.config.yaml"), "# mine\n");
    const result = cli(["init"], dir);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Refusing to overwrite");
    expect(result.stderr).toContain("pupil.config.yaml");
    expect(await readFile(join(dir, "pupil.config.yaml"), "utf-8")).toBe("# mine\n");
    expect(await readdir(dir)).toEqual(["pupil.config.yaml"]);
  });

  it("overwrites only with --force", async () => {
    await writeFile(join(dir, "pupil.config.yaml"), "# mine\n");
    const result = cli(["init", "--force"], dir);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("Overwrote pupil.config.yaml");
    expect(await readFile(join(dir, "pupil.config.yaml"), "utf-8")).toContain("scenarios: evals");
  });

  it("--no-ci skips the workflow and leaves an existing one alone", async () => {
    await mkdir(join(dir, ".github/workflows"), { recursive: true });
    await writeFile(join(dir, ".github/workflows/pupil.yml"), "# mine\n");
    const result = cli(["init", "--no-ci"], dir);
    expect(result.status, result.stderr).toBe(0);
    expect(await readFile(join(dir, ".github/workflows/pupil.yml"), "utf-8")).toBe("# mine\n");
  });

  it("scaffolds into a named directory", async () => {
    const result = cli(["init", "agent-evals"], dir);
    expect(result.status, result.stderr).toBe(0);
    expect(await readdir(join(dir, "agent-evals"))).toEqual(
      expect.arrayContaining(["pupil.config.yaml", "evals", ".github"]),
    );
  });

  it("writes only env var names, never a key", async () => {
    const result = cli(["init", "--api-key-env", "MY_AGENT_API_KEY"], dir, {
      MY_AGENT_API_KEY: "sk-test-secret-value",
    });
    expect(result.status, result.stderr).toBe(0);
    for (const path of ["pupil.config.yaml", ".github/workflows/pupil.yml"]) {
      const text = await readFile(join(dir, path), "utf-8");
      expect(text).not.toContain("sk-test-secret-value");
      expect(text).toContain("MY_AGENT_API_KEY");
    }
  });

  it.each([
    [{ baseUrl: "ftp://example.test" }, "http:// or https://"],
    [{ baseUrl: "not a url" }, "not a valid URL"],
    [{ baseUrl: "https://user:pw@example.test/v1" }, "must not contain credentials"],
    [{ baseUrl: "https://example.test/v1}\ninjected: true" }, "not allowed"],
    [{ baseUrl: "https://example.test/${HOME}" }, "not allowed"],
    [{ apiKeyEnv: "lowercase" }, "must be an env var name"],
    [{ apiKeyEnv: "X: 1" }, "must be an env var name"],
    [{ preset: "iris-http" as const, apiKeyEnv: "A_API_KEY" }, "only applies to"],
  ])("rejects bad input %j before writing anything", async (input, message) => {
    expect(() => buildInitFiles({ dir, pupilVersion: "0.4.0", ...input })).toThrow(message);
    await expect(scaffoldProject({ dir, pupilVersion: "0.4.0", ...input })).rejects.toThrow();
    expect(await readdir(dir)).toEqual([]);
  });

  it("rejects an unknown preset and a non-exact version", () => {
    const bad = cli(["init", "--preset", "slack"], dir);
    expect(bad.status).toBe(1);
    expect(bad.stderr).toContain("--preset must be one of");
    expect(() => buildInitFiles({ dir, pupilVersion: "latest" })).toThrow("exact version");
  });
});

describe("README sample scenario", () => {
  it("passes the real scenario schema", async () => {
    const readme = await readFile(join(process.cwd(), "README.md"), "utf-8");
    const marker = readme.indexOf("<!-- scenario-sample-end -->");
    expect(marker).toBeGreaterThan(0);
    const before = readme.slice(0, marker);
    const open = before.lastIndexOf("```yaml\n");
    expect(open).toBeGreaterThanOrEqual(0);
    const sample = before.slice(open + "```yaml\n".length, before.lastIndexOf("```"));

    const dir = await mkdtemp(join(tmpdir(), "pupil-readme-"));
    try {
      await writeFile(join(dir, "sample.yaml"), sample);
      const scenarios = await loadScenarios(dir);
      expect(scenarios).toHaveLength(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("does not advertise drivers that do not exist", async () => {
    const readme = await readFile(join(process.cwd(), "README.md"), "utf-8");
    const architecture = readme.slice(
      readme.indexOf("## Architecture"),
      readme.indexOf("## Example workflow"),
    );
    expect(architecture).not.toMatch(/Slack Driver|MCP Driver/i);
  });
});
