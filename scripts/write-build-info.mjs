#!/usr/bin/env node
// Embeds the build's commit into dist/buildInfo.json so `pupil --version` can
// report it from an npm-installed package (which has no .git directory).
// Runs as the last step of `npm run build`. Never fails the build: when no
// commit can be determined the field is "unknown".
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SHA = /^[0-9a-f]{40}$/;

function resolveCommit() {
  const fromEnv = process.env.PUPIL_BUILD_COMMIT ?? process.env.GITHUB_SHA;
  if (fromEnv && SHA.test(fromEnv.trim())) return fromEnv.trim();
  try {
    const out = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: root,
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (SHA.test(out)) return out;
  } catch {
    // Not a git checkout (e.g. building from a source tarball).
  }
  return "unknown";
}

const outDir = resolve(root, "dist");
mkdirSync(outDir, { recursive: true });
writeFileSync(
  resolve(outDir, "buildInfo.json"),
  `${JSON.stringify({ commit: resolveCommit() }, null, 2)}\n`,
);
