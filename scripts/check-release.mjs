#!/usr/bin/env node
// Guard for the release workflow: refuses a tag that is not a clean semver tag,
// does not match package.json's version, or has no CHANGELOG.md section.
// Usage: node scripts/check-release.mjs <tag> [repo-root]
import { readFileSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const SEMVER_TAG = /^v(\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?)$/;

export function checkRelease(tag, root, { allowPlaceholderDate = false } = {}) {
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
    const escaped = version.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const heading = new RegExp(`^## \\[${escaped}\\].*$`, "m");
    const found = heading.exec(changelog);
    if (!found) {
      errors.push(`CHANGELOG.md has no "## [${version}]" section`);
    } else if (!allowPlaceholderDate && found[0].includes("YYYY-MM-DD")) {
      errors.push(`CHANGELOG.md section for ${version} still has the YYYY-MM-DD placeholder date`);
    }
  }
  return errors;
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const errors = checkRelease(process.argv[2], resolve(process.argv[3] ?? "."), {
    allowPlaceholderDate: process.env.RELEASE_DRY_RUN === "true",
  });
  if (errors.length > 0) {
    for (const error of errors) console.error(`::error::${error}`);
    process.exit(1);
  }
  console.log(`release guard passed for ${process.argv[2]}`);
}
