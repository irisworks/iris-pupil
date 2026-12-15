/**
 * Public-safe run summary for the GitHub Action's PR comment.
 *
 * A PR comment is readable by everyone who can see the pull request, so this
 * module is an ALLOW-LIST: it copies a fixed set of fields out of the
 * `pupil run --json` document and drops everything else. Reply text,
 * conversation content, tool arguments, score reasons and metrics never enter
 * a `PublicSummary`, whatever the input contains.
 *
 * IRIS-274 (the full public-safe summary) is meant to replace
 * `toPublicSummary` and keep the `PublicSummary` contract that `renderComment`
 * consumes; nothing else in the Action needs to change.
 */

export const PUBLIC_VERDICTS = ["pass", "skip", "needs_review", "fail", "error"] as const;
export type PublicVerdict = (typeof PUBLIC_VERDICTS)[number];

export interface PublicScenario {
  id: string;
  verdict: PublicVerdict;
  quarantined: boolean;
  /** Pass-rate counts; present only for repeated scenarios. */
  repeat?: { passed: number; runs: number };
}

export interface PublicSummary {
  runId: string;
  verdict: PublicVerdict;
  counts: { total: number; passed: number; failed: number; needsReview: number; errors: number };
  scenarios: PublicScenario[];
  /** Scenario ids that regressed against the baseline. Reasons are deliberately not carried. */
  baseline:
    | { status: "none" }
    | { status: "not_set" }
    | { status: "compared"; baseRunId: string; regressedScenarioIds: string[] };
  toolEvidenceSkips: number;
}

const MAX_ID_LENGTH = 80;
const MAX_SCENARIOS = 50;

/**
 * Identifiers are author-chosen strings. Restrict them to a conservative
 * charset so they cannot smuggle markdown, HTML or mentions into a comment.
 */
export function sanitizeIdentifier(value: unknown): string {
  const text = typeof value === "string" ? value : "";
  const cleaned = text.replace(/[^A-Za-z0-9._:/-]/g, "_").slice(0, MAX_ID_LENGTH);
  return cleaned.length > 0 ? cleaned : "unknown";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function verdictOf(value: unknown): PublicVerdict {
  return (PUBLIC_VERDICTS as readonly unknown[]).includes(value)
    ? (value as PublicVerdict)
    : "error";
}

function countOf(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0;
}

/** Returns undefined when `input` is not a Pupil run document at all. */
export function toPublicSummary(input: unknown): PublicSummary | undefined {
  if (!isRecord(input) || typeof input.runId !== "string" || !isRecord(input.summary)) {
    return undefined;
  }
  const counts = input.summary;
  const scenarios: PublicScenario[] = (Array.isArray(input.scenarios) ? input.scenarios : [])
    .filter(isRecord)
    .map((scenario) => {
      const repeat = isRecord(scenario.repeat) ? scenario.repeat : undefined;
      const runs = repeat ? countOf(repeat.runs) : 0;
      return {
        id: sanitizeIdentifier(scenario.scenarioId),
        verdict: verdictOf(scenario.verdict),
        quarantined: scenario.quarantined === true,
        ...(repeat && runs > 1 && { repeat: { passed: countOf(repeat.passed), runs } }),
      };
    });

  let baseline: PublicSummary["baseline"] = { status: "none" };
  if (isRecord(input.baseline)) {
    if (input.baseline.status === "compared") {
      const regressions = Array.isArray(input.baseline.regressions)
        ? input.baseline.regressions.filter(isRecord)
        : [];
      baseline = {
        status: "compared",
        baseRunId: sanitizeIdentifier(input.baseline.baseRunId),
        regressedScenarioIds: regressions.map((entry) => sanitizeIdentifier(entry.scenarioId)),
      };
    } else if (input.baseline.status === "not_set") {
      baseline = { status: "not_set" };
    }
  }

  return {
    runId: sanitizeIdentifier(input.runId),
    verdict: verdictOf(input.verdict),
    counts: {
      total: countOf(counts.total),
      passed: countOf(counts.passed),
      failed: countOf(counts.failed),
      needsReview: countOf(counts.needsReview),
      errors: countOf(counts.errors),
    },
    scenarios: scenarios.slice(0, MAX_SCENARIOS),
    baseline,
    toolEvidenceSkips: countOf(input.toolEvidenceSkips),
  };
}

export { MAX_SCENARIOS };
