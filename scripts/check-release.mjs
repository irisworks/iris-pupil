#!/usr/bin/env node
// Guard for the release workflow: refuses a tag that is not a clean semver tag,
// does not match package.json's version, or has no CHANGELOG.md section.
// Usage: node scripts/check-release.mjs <tag> [repo-root]
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const SEMVER_TAG = /^v(\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?)$/;

export function checkRelease(tag, root) {
  const errors = [];
  const match = SEMVER_TAG.exec(tag ?? "");
  if (!match) {
    return [`tag "${tag}" is not a semver tag (expected vMAJOR.MINOR.PATCH[-prerelease])`];
  }
  const version = match[1];
  const pkg = JSON.parse(readFileSync(resolve(root, "package.json"), "utf-8"));
  if (pkg.version !== version) {
    errors.push(`tag ${tag} does not match package.json version ${pkg.version}`);
  }
  let changelog = "";
  try {
    changelog = readFileSync(resolve(root, "CHANGELOG.md"), "utf-8");
  } catch {
    errors.push("CHANGELOG.md is missing");
  }
  if (changelog) {
    const heading = new RegExp(`^## \\[${version.replace(/[.+]/g, "\\$&")}\\]`, "m");
    if (!heading.test(changelog)) {
      errors.push(`CHANGELOG.md has no "## [${version}]" section`);
    }
  }
  return errors;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const errors = checkRelease(process.argv[2], resolve(process.argv[3] ?? "."));
  if (errors.length > 0) {
    for (const error of errors) console.error(`::error::${error}`);
    process.exit(1);
  }
  console.log(`release guard passed for ${process.argv[2]}`);
}
