import { isRecord } from "../core/json.js";
import {
  LEGACY_SCHEMA_VERSION,
  SCHEMA_VERSION,
  parseSchemaVersion,
} from "../core/schemaVersion.js";
import { PupilError, Verdict, type RunResult, type ScenarioResult } from "../core/types.js";

export interface NormalizedRun {
  run: RunResult;
  /** Human-readable notes about anything defaulted or unrecognised. Never fatal. */
  warnings: string[];
}

function defaultSummary(results: ScenarioResult[]): RunResult["summary"] {
  const gating = results.filter((result) => !result.quarantined);
  const quarantined = results.length - gating.length;
  const count = (verdict: Verdict) => gating.filter((result) => result.verdict === verdict).length;
  return {
    ...(quarantined > 0 && { quarantined }),
    total: results.length,
    passed: count(Verdict.Pass),
    failed: count(Verdict.Fail),
    needsReview: count(Verdict.NeedsReview),
    errors: count(Verdict.Error),
  };
}

/**
 * Turn a parsed history file into a RunResult the current code can use.
 *
 * Compatibility contract (CLAUDE.md, "Schema compatibility"): a missing
 * *optional or newer* field is defaulted and reported as a warning, never a
 * crash; a file that is not a run at all, or that comes from a newer MAJOR
 * schema this build cannot interpret, is rejected with a clear error. Unknown
 * extra fields pass through untouched.
 */
export function normalizeRunResult(raw: unknown, source: string): NormalizedRun {
  if (!isRecord(raw) || typeof raw.runId !== "string" || !Array.isArray(raw.results)) {
    throw new PupilError(
      `${source} is not a Pupil run result (expected an object with runId and results).`,
    );
  }

  const warnings: string[] = [];
  const supported = parseSchemaVersion(SCHEMA_VERSION)!;

  // An absent schemaVersion is just an older file: read it as LEGACY_SCHEMA_VERSION, silently.
  if (raw.schemaVersion !== undefined) {
    const declared = parseSchemaVersion(raw.schemaVersion);
    if (!declared) {
      throw new PupilError(
        `${source} has an unreadable schemaVersion: ${JSON.stringify(raw.schemaVersion)}.`,
      );
    }
    if (declared.major > supported.major) {
      throw new PupilError(
        `${source} uses schema ${raw.schemaVersion}, newer than the ${SCHEMA_VERSION} this version of Pupil reads. Upgrade Pupil to read it.`,
      );
    }
    if (declared.major === supported.major && declared.minor > supported.minor) {
      warnings.push(
        `${source} uses schema ${raw.schemaVersion}, newer than ${SCHEMA_VERSION}; fields this version does not know are ignored.`,
      );
    }
  }

  const defaulted = new Set<string>();
  const arrayField = <T>(entry: Record<string, unknown>, key: string, index: number): T[] => {
    const value = entry[key];
    if (Array.isArray(value)) return value as T[];
    if (value !== undefined) {
      throw new PupilError(
        `${source} has a malformed results[${index}].${key} (expected an array).`,
      );
    }
    defaulted.add(key);
    return [];
  };

  const results = (raw.results as unknown[]).map((entry, index): ScenarioResult => {
    if (!isRecord(entry) || typeof entry.scenarioId !== "string") {
      throw new PupilError(`${source} has a malformed results[${index}] (missing scenarioId).`);
    }
    if (entry.metrics !== undefined && !isRecord(entry.metrics)) {
      throw new PupilError(
        `${source} has a malformed results[${index}].metrics (expected an object).`,
      );
    }
    if (entry.metrics === undefined) defaulted.add("metrics");
    return {
      ...(entry as unknown as ScenarioResult),
      scores: arrayField(entry, "scores", index),
      turns: arrayField(entry, "turns", index),
      metrics: (entry.metrics as Record<string, number> | undefined) ?? {},
    };
  });
  if (defaulted.size > 0) {
    warnings.push(
      `${source} is missing ${[...defaulted].sort().join(", ")} on some scenarios; defaulted to empty.`,
    );
  }

  if (raw.target === undefined) {
    warnings.push(
      `${source} has no target identity (recorded by an older Pupil); comparing it counts as a hard target mismatch (exit 2). Re-record it with a current run and \`pupil baseline <runId>\`.`,
    );
  }
  if (!isRecord(raw.summary)) {
    warnings.push(`${source} has no summary; recomputed it from the scenario verdicts.`);
  }
  if (!isRecord(raw.metadata)) {
    warnings.push(`${source} has no metadata; defaulted to an empty object.`);
  }

  const run = {
    ...(raw as unknown as RunResult),
    results,
    summary: isRecord(raw.summary)
      ? (raw.summary as RunResult["summary"])
      : defaultSummary(results),
    metadata: isRecord(raw.metadata) ? raw.metadata : {},
  } satisfies RunResult;
  return { run, warnings };
}
