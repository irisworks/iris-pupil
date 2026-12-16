import { mkdtemp, mkdir, copyFile, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Ajv } from "ajv";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SCHEMA_VERSION } from "../core/schemaVersion.js";
import { buildRunJson, buildStepSummaryMarkdown, formatJUnitXml } from "../cli/reporting.js";
import {
  compareRuns,
  formatRunComparison,
  JsonRunHistoryStore,
  normalizeRunResult,
} from "./index.js";

/**
 * Compatibility gate: every file under tests/fixtures/runs/ is a real result
 * recorded by an earlier shape of Pupil. Current code must still read,
 * compare and report each one. Adding or changing a RunResult field requires
 * adding/updating a fixture here (CLAUDE.md, "Schema compatibility").
 */
const fixturesDir = fileURLToPath(new URL("../../tests/fixtures/runs/", import.meta.url));
const schemaPath = fileURLToPath(new URL("../../schemas/run-result.schema.json", import.meta.url));

describe("run history fixtures from earlier releases", () => {
  let dir: string;
  let warnings: string[];
  let fixtures: string[];

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "pupil-fixtures-"));
    warnings = [];
    fixtures = (await readdir(fixturesDir)).filter((name) => name.endsWith(".json")).sort();
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  async function storeWithFixtures(): Promise<JsonRunHistoryStore> {
    await mkdir(join(dir, "runs"), { recursive: true });
    for (const name of fixtures) await copyFile(join(fixturesDir, name), join(dir, "runs", name));
    return new JsonRunHistoryStore({ dir, onWarning: (message) => warnings.push(message) });
  }

  it("keeps fixtures from at least two distinct earlier shapes", async () => {
    expect(fixtures.length).toBeGreaterThanOrEqual(2);
    const shapes = await Promise.all(
      fixtures.map(async (name) => {
        const raw = JSON.parse(await readFile(join(fixturesDir, name), "utf-8"));
        return `${raw.schemaVersion ?? "unversioned"}/${raw.target ? "target" : "no-target"}`;
      }),
    );
    expect(new Set(shapes).size).toBeGreaterThanOrEqual(2);
  });

  it("reads, compares and reports every fixture against every other", async () => {
    const store = await storeWithFixtures();
    const runs = await Promise.all(fixtures.map((name) => store.readRun(basename(name, ".json"))));

    for (const base of runs) {
      for (const current of runs) {
        const comparison = compareRuns(base, current);
        expect(comparison.schemaVersion).toBe(SCHEMA_VERSION);
        expect(formatRunComparison(comparison)).toContain(base.runId);
      }
    }
    for (const run of runs) {
      expect(buildRunJson(run, { strict: false, historyPath: "x" }).runId).toBe(run.runId);
      expect(formatJUnitXml(run, { strict: false })).toContain("<testsuite");
      expect(buildStepSummaryMarkdown(run, {})).toContain(run.runId);
    }
  });

  it("warns, and does not crash, on a fixture without target identity", async () => {
    const store = await storeWithFixtures();
    const legacy = await store.readRun("v0-pre-target");
    expect(legacy.target).toBeUndefined();
    expect(warnings.some((w) => w.includes("no target identity"))).toBe(true);
    expect(warnings.some((w) => w.includes("no schemaVersion"))).toBe(false);

    // The documented consequence: comparing against it is a hard mismatch.
    const current = await store.readRun("v1-target-invariants");
    const comparison = compareRuns(legacy, current);
    expect(comparison.targetIdentityUnknown).toBe(true);
    expect(comparison.targetMismatch.some((m) => m.severity === "hard")).toBe(true);
  });

  it("validates every fixture against the published run-result schema", async () => {
    const validate = new Ajv({ strict: false }).compile(
      JSON.parse(await readFile(schemaPath, "utf-8")),
    );
    for (const name of fixtures) {
      const raw = JSON.parse(await readFile(join(fixturesDir, name), "utf-8"));
      expect(validate(raw), `${name}: ${JSON.stringify(validate.errors)}`).toBe(true);
    }
  });
});

describe("replay diff fixtures", () => {
  it("validate against the published replay-diff schema", async () => {
    const dir = fileURLToPath(new URL("../../tests/fixtures/replay-diffs/", import.meta.url));
    const schema = fileURLToPath(new URL("../../schemas/replay-diff.schema.json", import.meta.url));
    const validate = new Ajv({ strict: false }).compile(
      JSON.parse(await readFile(schema, "utf-8")),
    );
    const names = (await readdir(dir)).filter((name) => name.endsWith(".json"));
    expect(names.length).toBeGreaterThan(0);
    for (const name of names) {
      const raw = JSON.parse(await readFile(join(dir, name), "utf-8"));
      expect(validate(raw), `${name}: ${JSON.stringify(validate.errors)}`).toBe(true);
    }
  });
});

describe("normalizeRunResult", () => {
  const minimal = { runId: "r", verdict: "pass", results: [{ scenarioId: "s", verdict: "pass" }] };

  it("defaults missing fields with warnings instead of throwing", () => {
    const { run, warnings } = normalizeRunResult(minimal, "Run r");
    expect(run.results[0]).toMatchObject({ scores: [], turns: [], metrics: {} });
    expect(run.metadata).toEqual({});
    expect(run.summary.total).toBe(1);
    expect(warnings.length).toBeGreaterThanOrEqual(3);
  });

  it("passes unknown extra fields through", () => {
    const { run } = normalizeRunResult({ ...minimal, futureField: 1 }, "Run r");
    expect((run as unknown as Record<string, unknown>).futureField).toBe(1);
  });

  it("warns on a newer minor and rejects a newer major", () => {
    const [major, minor] = SCHEMA_VERSION.split(".").map(Number);
    const newerMinor = normalizeRunResult(
      { ...minimal, schemaVersion: `${major}.${minor! + 1}` },
      "Run r",
    );
    expect(newerMinor.warnings.some((w) => w.includes("newer"))).toBe(true);
    expect(() =>
      normalizeRunResult({ ...minimal, schemaVersion: `${major! + 1}.0` }, "Run r"),
    ).toThrow(/newer than/);
  });

  it("names the scenario fields it defaulted", () => {
    const { warnings } = normalizeRunResult(minimal, "Run r");
    expect(warnings).toContainEqual(expect.stringContaining("missing metrics, scores, turns"));
  });

  it("rejects scenario fields of the wrong type instead of emptying them", () => {
    const bad = (field: Record<string, unknown>) => ({
      ...minimal,
      results: [{ scenarioId: "s", verdict: "pass", ...field }],
    });
    expect(() => normalizeRunResult(bad({ scores: "x" }), "Run r")).toThrow(/results\[0\]\.scores/);
    expect(() => normalizeRunResult(bad({ turns: {} }), "Run r")).toThrow(/results\[0\]\.turns/);
    expect(() => normalizeRunResult(bad({ metrics: [] }), "Run r")).toThrow(
      /results\[0\]\.metrics/,
    );
  });

  it("rejects files that are not runs", () => {
    expect(() => normalizeRunResult({ nope: true }, "Run r")).toThrow(/not a Pupil run result/);
    expect(() => normalizeRunResult({ ...minimal, schemaVersion: "x" }, "Run r")).toThrow(
      /unreadable/,
    );
  });
});

describe("repeat-run fixture (schema 1.1)", () => {
  it("compares against single-run history as n=1 in both directions", async () => {
    const read = async (name: string) =>
      normalizeRunResult(JSON.parse(await readFile(join(fixturesDir, name), "utf-8")), name).run;
    const repeated = await read("v1.1-repeat.json");
    const legacy = await read("v1.0-stamped.json");

    expect(repeated.results[0]?.attempts).toHaveLength(5);
    expect(repeated.results[0]?.repeat).toMatchObject({ runs: 5, passed: 4, passRate: 0.8 });

    // Same scenario id so the comparison actually pairs them.
    const asLegacy = {
      ...legacy,
      results: [{ ...legacy.results[0]!, scenarioId: "iris-repeat-flaky" }],
    };
    for (const [base, current] of [
      [asLegacy, repeated],
      [repeated, asLegacy],
    ] as const) {
      const comparison = compareRuns(base, current);
      expect(comparison.scenarios[0]).toMatchObject({ status: "unchanged" });
      expect(comparison.scenarios[0]?.passRateRegression).toBeUndefined();
      expect(formatRunComparison(comparison)).toContain("n=5");
    }
  });
});

describe("quarantine fixture (schema 1.2)", () => {
  it("is read, reported and compared with the quarantined scenario visible but not gating", async () => {
    const read = async (name: string) =>
      normalizeRunResult(JSON.parse(await readFile(join(fixturesDir, name), "utf-8")), name).run;
    const quarantined = await read("v1.2-quarantine.json");
    const legacy = await read("v1.1-repeat.json");

    expect(quarantined.summary.quarantined).toBe(1);
    expect(quarantined.results[1]).toMatchObject({ verdict: "fail", quarantined: true });

    const json = buildRunJson(quarantined, { strict: true, historyPath: "x" });
    expect(json.quarantined?.map((entry) => entry.scenarioId)).toEqual(["iris-flaky-booking"]);
    expect(formatJUnitXml(quarantined, { strict: true })).toContain('failures="0"');
    expect(buildStepSummaryMarkdown(quarantined, {})).toContain("Quarantined scenarios");

    // Older readers' data stays comparable: no quarantined flag on 1.1 results.
    expect(legacy.results.every((r) => r.quarantined === undefined)).toBe(true);
    expect(compareRuns(legacy, quarantined).hasRegressions).toBe(false);
  });
});
