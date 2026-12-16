import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const script = resolve(import.meta.dirname, "../../scripts/check-release.mjs");
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "pupil-release-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function check(
  tag: string,
  version = "0.4.0",
  changelog?: string,
  env: Record<string, string> = {},
) {
  writeFileSync(join(dir, "package.json"), JSON.stringify({ version }));
  if (changelog !== undefined) writeFileSync(join(dir, "CHANGELOG.md"), changelog);
  const result = spawnSync(process.execPath, [script, tag, dir], {
    encoding: "utf-8",
    env: { ...process.env, RELEASE_DRY_RUN: "", ...env },
  });
  return { status: result.status, out: result.stdout + result.stderr };
}

const GOOD = "# Changelog\n\n## [Unreleased]\n\n## [0.4.0] - 2026-12-17\n";

describe("scripts/check-release.mjs", () => {
  it("accepts a matching tag with a changelog section", () => {
    expect(check("v0.4.0", "0.4.0", GOOD).status).toBe(0);
  });

  it("accepts a matching prerelease", () => {
    const log = "## [0.5.0-rc.1] - 2026-12-30\n";
    expect(check("v0.5.0-rc.1", "0.5.0-rc.1", log).status).toBe(0);
  });

  it("refuses a tag that does not match package.json", () => {
    const result = check("v0.4.1", "0.4.0", GOOD);
    expect(result.status).toBe(1);
    expect(result.out).toContain("does not match package.json version 0.4.0");
  });

  it.each(["0.4.0", "v0.4", "release-0.4.0", "v0.4.0.1", ""])(
    "refuses non-semver tag %j",
    (tag) => {
      const result = check(tag, "0.4.0", GOOD);
      expect(result.status).toBe(1);
      expect(result.out).toContain("not a semver tag");
    },
  );

  it("refuses a release with no changelog section", () => {
    const result = check("v0.4.0", "0.4.0", "# Changelog\n\n## [Unreleased]\n");
    expect(result.status).toBe(1);
    expect(result.out).toContain('no "## [0.4.0]" section');
  });

  it("refuses a placeholder changelog date, except in a dry run", () => {
    const log = "## [Unreleased]\n\n## [0.4.0] - YYYY-MM-DD\n";
    const result = check("v0.4.0", "0.4.0", log);
    expect(result.status).toBe(1);
    expect(result.out).toContain("placeholder date");
    expect(check("v0.4.0", "0.4.0", log, { RELEASE_DRY_RUN: "true" }).status).toBe(0);
  });

  it("refuses a release with no changelog file", () => {
    const result = check("v0.4.0", "0.4.0");
    expect(result.status).toBe(1);
    expect(result.out).toContain("CHANGELOG.md is missing");
  });
});
