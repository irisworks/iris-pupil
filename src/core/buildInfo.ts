import { readFileSync } from "node:fs";

export const UNKNOWN_COMMIT = "unknown";

export interface BuildInfo {
  version: string;
  /** Full commit SHA the build came from, or "unknown". */
  commit: string;
}

const packageUrl = new URL("../../package.json", import.meta.url);
// dist/buildInfo.json is written by scripts/write-build-info.mjs at build time.
// It does not exist when running from src/ (tests), which yields "unknown".
const buildInfoUrl = new URL("../buildInfo.json", import.meta.url);

function readJson(url: URL): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(readFileSync(url, "utf-8"));
    return typeof parsed === "object" && parsed !== null
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

export function readBuildInfo(options: { packageUrl?: URL; buildInfoUrl?: URL } = {}): BuildInfo {
  const pkg = readJson(options.packageUrl ?? packageUrl);
  const info = readJson(options.buildInfoUrl ?? buildInfoUrl);
  const commit = info?.commit;
  return {
    version: typeof pkg?.version === "string" ? pkg.version : "0.0.0",
    commit: typeof commit === "string" && /^[0-9a-f]{7,40}$/.test(commit) ? commit : UNKNOWN_COMMIT,
  };
}

/** "0.4.0 (commit 1a2b3c4d5e6f)" — what `pupil --version` prints. */
export function formatVersion(info: BuildInfo): string {
  const commit = info.commit === UNKNOWN_COMMIT ? UNKNOWN_COMMIT : info.commit.slice(0, 12);
  return `${info.version} (commit ${commit})`;
}
