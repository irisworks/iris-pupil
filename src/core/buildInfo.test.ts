import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { formatVersion, readBuildInfo } from "./buildInfo.js";

const SHA = "0123456789abcdef0123456789abcdef01234567";
const repoRoot = resolve(import.meta.dirname, "../..");
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "pupil-buildinfo-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function write(name: string, content: string): URL {
  const path = join(dir, name);
  writeFileSync(path, content);
  return pathToFileURL(path);
}

describe("readBuildInfo", () => {
  it("reads version from package.json and commit from buildInfo.json", () => {
    const info = readBuildInfo({
      packageUrl: write("package.json", JSON.stringify({ version: "0.4.0" })),
      buildInfoUrl: write("buildInfo.json", JSON.stringify({ commit: SHA })),
    });
    expect(info).toEqual({ version: "0.4.0", commit: SHA });
  });

  it("falls back to unknown when buildInfo.json is missing, malformed or invalid", () => {
    const packageUrl = write("package.json", JSON.stringify({ version: "0.4.0" }));
    for (const content of [undefined, "not json", JSON.stringify({ commit: "xyz" }), "[]"]) {
      const buildInfoUrl =
        content === undefined
          ? pathToFileURL(join(dir, "absent.json"))
          : write("buildInfo.json", content);
      expect(readBuildInfo({ packageUrl, buildInfoUrl })).toEqual({
        version: "0.4.0",
        commit: "unknown",
      });
    }
  });
});

describe("formatVersion", () => {
  it("shortens the commit to 12 characters", () => {
    expect(formatVersion({ version: "0.4.0", commit: SHA })).toBe("0.4.0 (commit 0123456789ab)");
  });

  it("prints unknown as-is", () => {
    expect(formatVersion({ version: "0.4.0", commit: "unknown" })).toBe("0.4.0 (commit unknown)");
  });
});

describe("scripts/write-build-info.mjs", () => {
  function run(env: Record<string, string>): string {
    // The script writes into <root>/dist, so run a copy inside a scratch root.
    const scratch = join(dir, "root");
    mkdirSync(join(scratch, "scripts"), { recursive: true });
    const script = join(scratch, "scripts", "write-build-info.mjs");
    copyFileSync(join(repoRoot, "scripts/write-build-info.mjs"), script);
    const result = spawnSync(process.execPath, [script], {
      encoding: "utf-8",
      env: { PATH: process.env.PATH ?? "", ...env },
    });
    expect(result.status).toBe(0);
    return readFileSync(join(scratch, "dist", "buildInfo.json"), "utf-8");
  }

  it("embeds PUPIL_BUILD_COMMIT when set", () => {
    expect(JSON.parse(run({ PUPIL_BUILD_COMMIT: SHA }))).toEqual({ commit: SHA });
  });

  it("writes unknown outside a git checkout with no commit env", () => {
    expect(JSON.parse(run({ GIT_CEILING_DIRECTORIES: dir }))).toEqual({ commit: "unknown" });
  });
});
