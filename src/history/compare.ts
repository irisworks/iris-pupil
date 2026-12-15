import { SCHEMA_VERSION } from "../core/schemaVersion.js";
import { formatInterval, wilsonInterval } from "../core/stats.js";
import {
  Verdict,
  verdictSeverity,
  type ConfidenceInterval,
  type RunResult,
  type ScenarioResult,
} from "../core/types.js";
import type { TargetIdentity } from "../core/types.js";

export type ScenarioComparisonStatus =
  "unchanged" | "regressed" | "fixed" | "still_failing" | "new" | "removed";

export interface TargetMismatchEntry {
  field: keyof TargetIdentity;
  severity: "hard" | "soft";
  base: string | undefined;
  current: string | undefined;
}

export interface MetricDelta {
  metric: string;
  before?: number;
  after?: number;
  delta?: number;
  regression: boolean;
  threshold?: number;
}

/** One score whose pass/fail standing differs between the two runs: the behaviour that changed. */
export interface BehaviorChange {
  /** Score name, e.g. `tool_called:search` or `repeat:pass_rate`. */
  name: string;
  /** Absent when the score did not exist in the base run. */
  before?: Verdict;
  /** Absent when the score no longer exists. */
  after?: Verdict;
  /** Reason the current run gave for the score. */
  reason?: string;
}

export interface ScenarioComparison {
  scenarioId: string;
  scenarioName?: string;
  status: ScenarioComparisonStatus;
  beforeVerdict?: Verdict;
  afterVerdict?: Verdict;
  /** Pass rate of each side; a single-run result counts as 0 or 1 (n = 1). */
  beforePassRate?: number;
  afterPassRate?: number;
  beforeRuns?: number;
  afterRuns?: number;
  /** True when the pass-rate drop alone (verdicts notwithstanding) is a regression. */
  passRateRegression?: boolean;
  /** 95% intervals on the pass rates above, so a verdict reads as evidence rather than a bare number. */
  beforePassRateCi?: ConfidenceInterval;
  afterPassRateCi?: ConfidenceInterval;
  /** Scores that changed pass/fail standing, named. Absent when none did. */
  changedBehavior?: BehaviorChange[];
  /** The current result is quarantined: reported here, but never a regression. */
  quarantined?: boolean;
  metrics: MetricDelta[];
  regression: boolean;
  reasons: string[];
}

export interface RunComparison {
  /** Version of this document shape; see SCHEMA_VERSION. */
  schemaVersion: string;
  baseRunId: string;
  currentRunId: string;
  scenarios: ScenarioComparison[];
  hasRegressions: boolean;
  targetMismatch: TargetMismatchEntry[];
  targetIdentityUnknown: boolean;
  summary: Record<ScenarioComparisonStatus, number> & {
    metricRegressions: number;
    /** Scenarios flagged only because their pass rate dropped; absent in comparisons from before 1.1. */
    passRateRegressions?: number;
    /** Scenarios skipped from regression gating because the current result is quarantined. */
    quarantined?: number;
  };
}

export interface CompareRunsOptions {
  latencyRegressionThresholdMs?: number;
  latencyRegressionThresholdPct?: number;
  metricRegressionThresholds?: Record<string, number>;
  /**
   * Largest pass-rate drop (a fraction, 0.2 = 20 points) that is NOT a
   * regression. A drop must exceed it AND be more than one run's worth, so a
   * single flaky attempt never regresses a scenario. Default 0.2.
   */
  passRateDropThreshold?: number;
}

export const DEFAULT_PASS_RATE_DROP_THRESHOLD = 0.2;

interface PassRateSample {
  rate: number;
  runs: number;
  ci: ConfidenceInterval;
}

/** Legacy and single-run results have no `repeat`; they are n = 1 with a rate of 0 or 1. */
function passRateOf(result: ScenarioResult | undefined): PassRateSample | undefined {
  if (!result) return undefined;
  if (result.repeat && result.repeat.runs > 0) {
    return {
      rate: result.repeat.passRate,
      runs: result.repeat.runs,
      ci: result.repeat.passRateCi ?? wilsonInterval(result.repeat.passed, result.repeat.runs),
    };
  }
  const passed = isPassing(result.verdict) ? 1 : 0;
  return { rate: passed, runs: 1, ci: wilsonInterval(passed, 1) };
}

function formatPercent(rate: number): string {
  return `${Math.round(rate * 1000) / 10}%`;
}

/**
 * A drop beyond the threshold and larger than one run's worth. Only judged when
 * at least one side repeated: two single runs are already covered by the
 * verdict comparison, and n = 1 against n = 1 has no rate to speak of.
 */
function detectPassRateRegression(
  before: PassRateSample | undefined,
  after: PassRateSample | undefined,
  threshold: number,
): { regression: boolean; reason?: string } {
  if (!before || !after || (before.runs === 1 && after.runs === 1)) return { regression: false };
  const drop = before.rate - after.rate;
  const oneRun = 1 / after.runs;
  if (drop > threshold + 1e-9 && drop > oneRun + 1e-9) {
    return {
      regression: true,
      reason: `Pass rate dropped from ${formatPercent(before.rate)} (n=${before.runs}) to ${formatPercent(
        after.rate,
      )} (n=${after.runs}, ${formatInterval(after.ci)}), beyond threshold ${formatPercent(threshold)}`,
    };
  }
  return { regression: false };
}

function isPassing(verdict: Verdict | undefined): boolean {
  return verdict !== undefined && verdictSeverity(verdict) <= verdictSeverity(Verdict.Pass);
}

function scoreMap(
  result: ScenarioResult | undefined,
): Map<string, ScenarioResult["scores"][number]> {
  return new Map((result?.scores ?? []).map((score) => [score.name, score]));
}

/**
 * Scores that crossed the pass/fail line between the runs. Skips count as
 * passing (same severity), so a score that merely skipped is not "changed".
 */
function detectBehaviorChanges(
  before: ScenarioResult | undefined,
  after: ScenarioResult | undefined,
): BehaviorChange[] {
  if (!before || !after) return [];
  const beforeScores = scoreMap(before);
  const afterScores = scoreMap(after);
  const names = [...new Set([...beforeScores.keys(), ...afterScores.keys()])].sort();
  const changes: BehaviorChange[] = [];
  for (const name of names) {
    const b = beforeScores.get(name);
    const a = afterScores.get(name);
    // A score present on only one side counts as passing on the missing side.
    if (isPassing(b?.verdict ?? Verdict.Pass) === isPassing(a?.verdict ?? Verdict.Pass)) continue;
    changes.push({
      name,
      ...(b && { before: b.verdict }),
      ...(a && { after: a.verdict }),
      ...((a?.reason ?? b?.reason) !== undefined && { reason: a?.reason ?? b?.reason }),
    });
  }
  return changes;
}

function describeBehaviorChange(change: BehaviorChange): string {
  const detail = change.reason ? ` (${change.reason})` : "";
  return `${change.name}: ${change.before ?? "absent"} -> ${change.after ?? "absent"}${detail}`;
}

function scenarioStatus(
  before: ScenarioResult | undefined,
  after: ScenarioResult | undefined,
): ScenarioComparisonStatus {
  if (!before) return "new";
  if (!after) return "removed";
  if (isPassing(before.verdict) && !isPassing(after.verdict)) return "regressed";
  if (!isPassing(before.verdict) && isPassing(after.verdict)) return "fixed";
  if (!isPassing(before.verdict) && !isPassing(after.verdict)) return "still_failing";
  return "unchanged";
}

const DEFAULT_LATENCY_REGRESSION_PERCENT = 0.2;

function roundThreshold(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function metricThreshold(
  metric: string,
  beforeValue: number | undefined,
  options: CompareRunsOptions,
): number | undefined {
  const explicit = options.metricRegressionThresholds?.[metric];
  if (explicit !== undefined) return explicit;
  if (metric === "latency_ms") {
    if (options.latencyRegressionThresholdMs !== undefined) {
      return options.latencyRegressionThresholdMs;
    }
    return beforeValue !== undefined
      ? roundThreshold(
          beforeValue *
            (options.latencyRegressionThresholdPct ?? DEFAULT_LATENCY_REGRESSION_PERCENT),
        )
      : undefined;
  }
  return undefined;
}

function compareMetrics(
  before: ScenarioResult | undefined,
  after: ScenarioResult | undefined,
  options: CompareRunsOptions,
): MetricDelta[] {
  const metricNames = new Set([
    ...Object.keys(before?.metrics ?? {}),
    ...Object.keys(after?.metrics ?? {}),
  ]);

  return [...metricNames].sort().map((metric): MetricDelta => {
    const beforeValue = before?.metrics[metric];
    const afterValue = after?.metrics[metric];
    const delta =
      beforeValue !== undefined && afterValue !== undefined ? afterValue - beforeValue : undefined;
    const threshold = metricThreshold(metric, beforeValue, options);
    const regression = delta !== undefined && threshold !== undefined && delta > threshold;

    return {
      metric,
      before: beforeValue,
      after: afterValue,
      delta,
      regression,
      threshold,
    };
  });
}

function indexByScenarioId(run: RunResult): Map<string, ScenarioResult> {
  return new Map(run.results.map((result) => [result.scenarioId, result]));
}

// A `Record` over every `TargetIdentity` key (rather than a plain array)
// forces this literal to stay exhaustive: adding a field to `TargetIdentity`
// without adding it here is a TypeScript compile error, so new fields can't
// silently escape contamination detection.
const TARGET_FIELDS: Record<keyof TargetIdentity, "hard" | "soft"> = {
  system: "hard",
  mode: "hard",
  fixtureSet: "hard",
  environment: "soft",
  version: "soft",
};

function detectTargetMismatches(base: RunResult, current: RunResult): TargetMismatchEntry[] {
  const bt: Partial<TargetIdentity> = base.target ?? {};
  const ct: Partial<TargetIdentity> = current.target ?? {};

  const mismatches: TargetMismatchEntry[] = [];

  for (const [field, severity] of Object.entries(TARGET_FIELDS) as [
    keyof TargetIdentity,
    "hard" | "soft",
  ][]) {
    const bv = bt[field] as string | undefined;
    const cv = ct[field] as string | undefined;
    if (bv === cv) continue;
    // Hard fields (system/mode/fixtureSet) treat one side being unset as a
    // mismatch too: a stubbed run vs. an undeclared one — including a run
    // that predates target-identity tracking entirely — is exactly the
    // contamination this check exists to catch. Soft fields (environment/
    // version) stay lenient so a merely-incomplete target doesn't warn.
    const bothPresent = bv !== undefined && cv !== undefined;
    if (severity === "hard" || bothPresent) {
      mismatches.push({ field, severity, base: bv, current: cv });
    }
  }

  return mismatches;
}

export function compareRuns(
  base: RunResult,
  current: RunResult,
  options: CompareRunsOptions = {},
): RunComparison {
  const beforeById = indexByScenarioId(base);
  const afterById = indexByScenarioId(current);
  const scenarioIds = [...new Set([...beforeById.keys(), ...afterById.keys()])].sort();

  const scenarios = scenarioIds.map((scenarioId): ScenarioComparison => {
    const before = beforeById.get(scenarioId);
    const after = afterById.get(scenarioId);
    const status = scenarioStatus(before, after);
    const metrics = compareMetrics(before, after, options);
    const metricRegressions = metrics.filter((metric) => metric.regression);
    const beforeRate = passRateOf(before);
    const afterRate = passRateOf(after);
    const rate = detectPassRateRegression(
      beforeRate,
      afterRate,
      options.passRateDropThreshold ?? DEFAULT_PASS_RATE_DROP_THRESHOLD,
    );
    // A verdict regression already says the gate flipped; the rate reason is only
    // added when the rate dropped under an unchanged (or still-failing) verdict.
    const passRateRegression = rate.regression && status !== "regressed";
    const changedBehavior = detectBehaviorChanges(before, after);
    const degraded = changedBehavior.filter((change) => !isPassing(change.after));
    const reasons = [
      ...(status === "regressed"
        ? [`Verdict regressed from ${before?.verdict} to ${after?.verdict}`]
        : []),
      ...(passRateRegression && rate.reason ? [rate.reason] : []),
      // Name what changed, not just that a number moved.
      ...(status === "regressed" || passRateRegression
        ? degraded.map((change) => `Behavior changed: ${describeBehaviorChange(change)}`)
        : []),
      ...metricRegressions.map(
        (metric) =>
          `${metric.metric} increased by ${metric.delta} beyond threshold ${metric.threshold}`,
      ),
    ];
    const quarantined = after?.quarantined === true;
    const wouldRegress =
      status === "regressed" || passRateRegression || metricRegressions.length > 0;

    return {
      scenarioId,
      scenarioName: after?.scenarioName ?? before?.scenarioName,
      status,
      beforeVerdict: before?.verdict,
      afterVerdict: after?.verdict,
      ...(((beforeRate?.runs ?? 1) > 1 || (afterRate?.runs ?? 1) > 1) && {
        beforePassRate: beforeRate?.rate,
        afterPassRate: afterRate?.rate,
        beforeRuns: beforeRate?.runs,
        afterRuns: afterRate?.runs,
        ...(beforeRate && { beforePassRateCi: beforeRate.ci }),
        ...(afterRate && { afterPassRateCi: afterRate.ci }),
      }),
      ...(passRateRegression && { passRateRegression }),
      ...(changedBehavior.length > 0 && { changedBehavior }),
      ...(quarantined && { quarantined }),
      metrics,
      // A quarantined scenario is reported in full but never gates.
      regression: wouldRegress && !quarantined,
      reasons:
        quarantined && wouldRegress ? [`Quarantined (not gating): ${reasons.join("; ")}`] : reasons,
    };
  });

  const summary = {
    unchanged: 0,
    regressed: 0,
    fixed: 0,
    still_failing: 0,
    new: 0,
    removed: 0,
    metricRegressions: 0,
    passRateRegressions: 0,
    quarantined: 0,
  };
  for (const scenario of scenarios) {
    summary[scenario.status] += 1;
    if (scenario.quarantined) summary.quarantined += 1;
    summary.metricRegressions += scenario.metrics.filter((metric) => metric.regression).length;
    if (scenario.passRateRegression) summary.passRateRegressions += 1;
  }

  return {
    schemaVersion: SCHEMA_VERSION,
    baseRunId: base.runId,
    currentRunId: current.runId,
    scenarios,
    hasRegressions: scenarios.some((scenario) => scenario.regression),
    targetMismatch: detectTargetMismatches(base, current),
    targetIdentityUnknown: !base.target || !current.target,
    summary,
  };
}

function formatValue(value: number | undefined): string {
  return value === undefined ? "<missing>" : String(value);
}

function formatRateSample(rate: number | undefined, runs: number | undefined): string {
  return rate === undefined ? "<missing>" : `${formatPercent(rate)} (n=${runs ?? 1})`;
}

function formatDelta(delta: number | undefined): string {
  if (delta === undefined) return "n/a";
  return delta > 0 ? `+${delta}` : String(delta);
}

function formatTargetTable(
  entries: TargetMismatchEntry[],
  baseRunId: string,
  currentRunId: string,
): string {
  const gap = 2;
  const leftHeader = `  Base (${baseRunId})`;
  const rightHeader = `Current (${currentRunId})`;
  const leftCells = entries.map((m) => `  ${m.field}: ${m.base ?? "<not recorded>"}`);
  const rightCells = entries.map((m) => `${m.field}: ${m.current ?? "<not recorded>"}`);
  const col = Math.max(leftHeader.length, ...leftCells.map((cell) => cell.length)) + gap;

  const header = leftHeader.padEnd(col) + rightHeader;
  const divider = "─".repeat(leftHeader.length).padEnd(col) + "─".repeat(rightHeader.length);
  const rows = entries.map((_, i) => leftCells[i]!.padEnd(col) + rightCells[i]);
  return [header, divider, ...rows].join("\n");
}

function formatTargetMismatches(
  mismatches: TargetMismatchEntry[],
  baseRunId: string,
  currentRunId: string,
): string {
  const hard = mismatches.filter((m) => m.severity === "hard");
  const soft = mismatches.filter((m) => m.severity === "soft");
  const parts: string[] = [];

  if (hard.length > 0) {
    const table = formatTargetTable(hard, baseRunId, currentRunId);
    parts.push(
      [
        "⚠ Comparison may be invalid",
        "",
        table,
        "",
        "  Regression metrics may not be meaningful.",
      ].join("\n"),
    );
  }

  if (soft.length > 0) {
    const table = formatTargetTable(soft, baseRunId, currentRunId);
    parts.push(
      [
        "⚠ Cross-target comparison",
        "",
        table,
        "",
        "  Metrics may not be comparable across environments or versions.",
      ].join("\n"),
    );
  }

  return parts.join("\n\n");
}

function formatTargetIdentityUnknown(): string {
  return [
    "ℹ Target identity unknown",
    "",
    "  One or both runs predate target identity tracking.",
    "  Comparison provenance cannot be verified.",
    "  Re-baseline with `pupil baseline <runId>` once both runs carry target identity.",
  ].join("\n");
}

export function formatRunComparison(comparison: RunComparison): string {
  const blocks: string[] = [];

  const mismatchBlock = formatTargetMismatches(
    comparison.targetMismatch,
    comparison.baseRunId,
    comparison.currentRunId,
  );
  if (mismatchBlock) blocks.push(mismatchBlock);
  if (comparison.targetIdentityUnknown) blocks.push(formatTargetIdentityUnknown());

  const lines = [
    `Comparison ${comparison.baseRunId} -> ${comparison.currentRunId}`,
    `Summary: regressed=${comparison.summary.regressed} fixed=${comparison.summary.fixed} still_failing=${comparison.summary.still_failing} new=${comparison.summary.new} removed=${comparison.summary.removed} unchanged=${comparison.summary.unchanged} metric_regressions=${comparison.summary.metricRegressions}${comparison.summary.passRateRegressions ? ` pass_rate_regressions=${comparison.summary.passRateRegressions}` : ""}`,
  ];

  for (const scenario of comparison.scenarios) {
    const marker = scenario.regression
      ? "REGRESSION"
      : scenario.quarantined
        ? `QUARANTINED ${scenario.status.toUpperCase()}`
        : scenario.status.toUpperCase();
    lines.push(
      `${marker} ${scenario.scenarioId}: ${scenario.beforeVerdict ?? "<missing>"} -> ${
        scenario.afterVerdict ?? "<missing>"
      }`,
    );
    if (scenario.beforePassRate !== undefined || scenario.afterPassRate !== undefined) {
      lines.push(
        `  pass rate: ${formatRateSample(scenario.beforePassRate, scenario.beforeRuns)} -> ${formatRateSample(
          scenario.afterPassRate,
          scenario.afterRuns,
        )}`,
      );
    }
    if (scenario.afterPassRateCi) {
      lines.push(`  ${formatInterval(scenario.afterPassRateCi)} on the current pass rate`);
    }
    if (scenario.quarantined) lines.push("  QUARANTINED: reported but not gating");
    for (const reason of scenario.reasons) {
      lines.push(`  reason: ${reason}`);
    }
    for (const change of scenario.changedBehavior ?? []) {
      lines.push(`  behavior: ${describeBehaviorChange(change)}`);
    }
    for (const metric of scenario.metrics) {
      const suffix = metric.regression ? " regression" : "";
      lines.push(
        `  metric ${metric.metric}: ${formatValue(metric.before)} -> ${formatValue(
          metric.after,
        )} (delta ${formatDelta(metric.delta)})${suffix}`,
      );
    }
  }

  const body = `${lines.join("\n")}\n`;
  return blocks.length > 0 ? `${blocks.join("\n\n")}\n\n${body}` : body;
}
