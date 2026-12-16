#!/usr/bin/env node
// Generates the published JSON Schemas in schemas/ from the TypeScript types,
// and enforces the version-note rule.
//
//   node scripts/schemas.mjs generate [--note "why the shape changed"]
//   node scripts/schemas.mjs check
//
// `check` fails when (a) a checked-in schema differs from what the types
// generate, or (b) the schema hashes changed without a new SCHEMA_VERSION and a
// history note. `generate` refuses to record a changed shape without --note and
// without a bumped SCHEMA_VERSION in src/core/schemaVersion.ts.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createGenerator } from "ts-json-schema-generator";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const schemaDir = join(root, "schemas");
const historyPath = join(schemaDir, "schema-history.json");

/** name -> { file, type } : the documents Pupil publishes. */
const DOCUMENTS = {
  "run-result": { path: "src/core/types.ts", type: "RunResult" },
  "run-comparison": { path: "src/history/compare.ts", type: "RunComparison" },
  "run-json-output": { path: "src/cli/reporting.ts", type: "RunJsonOutput" },
  "replay-diff": { path: "src/core/replayDiff.ts", type: "ReplayDiff" },
};

function currentVersion() {
  const source = readFileSync(join(root, "src/core/schemaVersion.ts"), "utf-8");
  const match = /export const SCHEMA_VERSION = "(\d+\.\d+)";/.exec(source);
  if (!match) throw new Error("Could not read SCHEMA_VERSION from src/core/schemaVersion.ts");
  return match[1];
}

function buildSchemas(version) {
  const out = {};
  for (const [name, doc] of Object.entries(DOCUMENTS)) {
    const schema = createGenerator({
      path: join(root, doc.path),
      tsconfig: join(root, "tsconfig.json"),
      type: doc.type,
      expose: "export",
      topRef: false,
      // Readers must tolerate fields added by a later minor version.
      additionalProperties: true,
      skipTypeCheck: true,
    }).createSchema(doc.type);
    schema.$id = `https://raw.githubusercontent.com/irisworks/iris-pupil/main/schemas/${name}.schema.json`;
    schema.title = doc.type;
    schema["x-pupil-schema-version"] = version;
    out[name] = `${JSON.stringify(schema, null, 2)}\n`;
  }
  return out;
}

const sha = (text) => createHash("sha256").update(text).digest("hex");
const readHistory = () => {
  try {
    return JSON.parse(readFileSync(historyPath, "utf-8"));
  } catch {
    return { entries: [] };
  }
};
// Hash the shape only: the version stamp is excluded so a version bump alone
// does not look like a shape change (and the "revert the bump" check can fire).
const shapeOf = (text) => {
  const schema = JSON.parse(text);
  delete schema["x-pupil-schema-version"];
  return JSON.stringify(schema);
};
const hashesOf = (schemas) =>
  Object.fromEntries(Object.entries(schemas).map(([name, text]) => [name, sha(shapeOf(text))]));
const sameHashes = (a, b) => JSON.stringify(a) === JSON.stringify(b);

function fileText(name) {
  try {
    return readFileSync(join(schemaDir, `${name}.schema.json`), "utf-8");
  } catch {
    return undefined;
  }
}

const [mode, ...rest] = process.argv.slice(2);
const noteIndex = rest.indexOf("--note");
const note = noteIndex >= 0 ? rest[noteIndex + 1] : undefined;

const version = currentVersion();
const schemas = buildSchemas(version);
const hashes = hashesOf(schemas);
const history = readHistory();
const last = history.entries.at(-1);

if (mode === "generate") {
  const changed = !last || !sameHashes(last.hashes, hashes);
  if (changed) {
    if (last && last.version === version) {
      fail(
        `The generated schemas changed but SCHEMA_VERSION is still ${version}. Bump it in ` +
          "src/core/schemaVersion.ts (minor for additive changes, major for breaking ones).",
      );
    }
    if (!note) fail('The schemas changed: pass --note "what changed and why".');
    history.entries.push({ version, note, hashes });
  }
  mkdirSync(schemaDir, { recursive: true });
  for (const [name, text] of Object.entries(schemas)) {
    writeFileSync(join(schemaDir, `${name}.schema.json`), text, "utf-8");
  }
  writeFileSync(historyPath, `${JSON.stringify(history, null, 2)}\n`, "utf-8");
  console.log(changed ? `Schemas regenerated at version ${version}.` : "Schemas up to date.");
} else if (mode === "check") {
  const problems = [];
  for (const [name, text] of Object.entries(schemas)) {
    if (fileText(name) !== text) {
      problems.push(`schemas/${name}.schema.json is out of date with the types.`);
    }
  }
  if (!last) {
    problems.push("schemas/schema-history.json has no entries.");
  } else {
    if (!sameHashes(last.hashes, hashes)) {
      problems.push(
        last.version === version
          ? `The schemas changed but SCHEMA_VERSION is still ${version} with no new history note.`
          : `The schemas changed since the ${last.version} history entry; record a ${version} note.`,
      );
    } else if (last.version !== version) {
      problems.push(
        `SCHEMA_VERSION is ${version} but the last history entry is ${last.version} ` +
          "and the schemas did not change; revert the version bump.",
      );
    }
  }
  if (problems.length > 0) {
    for (const problem of problems) console.error(`schema:check: ${problem}`);
    console.error(
      'Fix: bump SCHEMA_VERSION, then run `npm run schema:generate -- --note "..."` and commit the result.',
    );
    process.exit(1);
  }
  console.log(`schema:check: schemas match the types at version ${version}.`);
} else {
  fail("Usage: schemas.mjs generate [--note <text>] | check");
}

function fail(message) {
  console.error(`schemas: ${message}`);
  process.exit(1);
}
