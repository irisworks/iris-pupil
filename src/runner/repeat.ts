import { formatInterval, wilsonInterval } from "../core/stats.js";
import {
  PupilError,
  Verdict,
  verdictSeverity,
  type RepeatPercentiles,
  type RepeatSummary,
  type ScenarioAttempt,
  type ScenarioResult,
} from "../core/types.js";

/** Default for a repeated scenario that names no `passRate`: every repetition must pass. */
export const DEFAULT_PASS_RATE = 1;

/** Nearest-rank percentile of a non-empty list; `p` in (0, 100]. */
export function percentile(values: readonly number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.max(1, Math.ceil((p / 100) * sorted.length));
  return sorted[Math.min(rank, sorted.length) - 1]!;
}

function percentiles(values: readonly number[]): RepeatPercentiles {
  return { p50: percentile(values, 50), p95: percentile(values, 95) };
}

/** Pass and skip carry the same severity, so both count as "the run did not fail". */
export function attemptPassed(verdict: Verdict): boolean {
  return verdictSeverity(verdict) <= verdictSeverity(Verdict.Pass);
}

export function resolveRepeat(
  cliRepeat: number | undefined,
  scenarioRepeat: number | undefined,
): number {
  const repeat = cliRepeat ?? scenarioRepeat ?? 1;
  if (!Number.isInteger(repeat) || repeat < 1) {
    throw new PupilError("repeat must be a positive integer");
  }
  return repeat;
}

export function resolvePassRate(passRate: number | undefined): number {
  const rate = passRate ?? DEFAULT_PASS_RATE;
  if (!Number.isFinite(rate) || rate <= 0 || rate > 1) {
    throw new PupilError("passRate must be greater than 0 and at most 1");
  }
  return rate;
}

function firstFailureReason(result: ScenarioResult): string | undefined {
  const failing = result.scores.find((score) => !attemptPassed(score.verdict));
  return failing ? (failing.reason ?? failing.name) : undefined;
}

export function toAttempt(result: ScenarioResult, attempt: number): ScenarioAttempt {
  const metrics = result.metrics;
  const sessionId = result.metadata?.sessionId;
  const reason = attemptPassed(result.verdict) ? undefined : firstFailureReason(result);
  return {
    attempt,
    verdict: result.verdict,
    startedAt: result.startedAt,
    completedAt: result.completedAt,
    latencyMs: metrics.latency_ms ?? Date.parse(result.completedAt) - Date.parse(result.startedAt),
    infraRetries: metrics.retries ?? 0,
    ...(metrics.cost_usd !== undefined && { costUsd: metrics.cost_usd }),
    ...(metrics.input_tokens !== undefined && { inputTokens: metrics.input_tokens }),
    ...(metrics.output_tokens !== undefined && { outputTokens: metrics.output_tokens }),
    ...(metrics.total_tokens !== undefined && { totalTokens: metrics.total_tokens }),
    ...(reason !== undefined && { reason }),
    ...(typeof sessionId === "string" && sessionId.length > 0 && { sessionId }),
  };
}

export function summarizeAttempts(
  attempts: readonly ScenarioAttempt[],
  requiredPassRate: number,
): RepeatSummary {
  const passed = attempts.filter((attempt) => attemptPassed(attempt.verdict)).length;
  const costs = attempts.flatMap((attempt) =>
    attempt.costUsd !== undefined ? [attempt.costUsd] : [],
  );
  return {
    runs: attempts.length,
    passed,
    passRate: passed / attempts.length,
    passRateCi: wilsonInterval(passed, attempts.length),
    requiredPassRate,
    latencyMs: percentiles(attempts.map((attempt) => attempt.latencyMs)),
    ...(costs.length > 0 && {
      costUsd: percentiles(costs),
      totalCostUsd: costs.reduce((sum, cost) => sum + cost, 0),
    }),
  };
}

/**
 * The gate. Compared as passed/runs >= required with a small epsilon so that
 * 4/5 clears `passRate: 0.8` despite floating-point representation.
 */
export function meetsPassRate(summary: RepeatSummary): boolean {
  return summary.passRate + 1e-9 >= summary.requiredPassRate;
}

/**
 * Verdict of a repeated scenario, taken from the rate rather than the worst
 * single run. When the gate holds it is Pass. When it does not: Error only if
 * every non-passing repetition errored (an infrastructure problem, not a verdict on
 * the agent), NeedsReview only if every non-passing repetition
 * was NeedsReview, otherwise Fail (a mix that misses the gate means the agent
 * did answer sometimes, but not reliably enough).
 */
export function repeatVerdict(
  attempts: readonly ScenarioAttempt[],
  summary: RepeatSummary,
): Verdict {
  if (meetsPassRate(summary)) {
    // Nothing ran to a verdict: an all-skip scenario stays skipped, not a green pass.
    return attempts.every((attempt) => attempt.verdict === Verdict.Skip)
      ? Verdict.Skip
      : Verdict.Pass;
  }
  const failing = attempts.filter((attempt) => !attemptPassed(attempt.verdict));
  if (failing.every((attempt) => attempt.verdict === Verdict.Error)) return Verdict.Error;
  if (failing.every((attempt) => attempt.verdict === Verdict.NeedsReview)) {
    return Verdict.NeedsReview;
  }
  return Verdict.Fail;
}

function formatRate(rate: number): string {
  return `${Math.round(rate * 1000) / 10}%`;
}

export function describeSummary(summary: RepeatSummary): string {
  const ci = summary.passRateCi ? `, ${formatInterval(summary.passRateCi)}` : "";
  return `${summary.passed}/${summary.runs} runs passed (${formatRate(summary.passRate)}${ci}), required ${formatRate(summary.requiredPassRate)}`;
}

/**
 * Fold per-repetition results into one ScenarioResult.
 *
 * - `attempts` / `repeat` carry the per-run detail and the aggregate.
 * - turns, scores and metadata come from a representative repetition: the first
 *   passing one when the gate holds (so a flaky pass is not painted red), the
 *   worst one when it does not (so the failure is what you see).
 * - numeric metrics are the median across repetitions, so latency/cost
 *   comparisons track the typical run, not one outlier.
 * - a `repeat:pass_rate` score records the gate decision.
 */
export function aggregateRepeats(
  results: readonly ScenarioResult[],
  requiredPassRate: number,
): ScenarioResult {
  const attempts = results.map((result, index) => toAttempt(result, index + 1));
  const summary = summarizeAttempts(attempts, requiredPassRate);
  const verdict = repeatVerdict(attempts, summary);
  const gateHolds = meetsPassRate(summary);

  const representative = gateHolds
    ? (results.find((result) => attemptPassed(result.verdict)) ?? results[0]!)
    : results.reduce((worst, next) =>
        verdictSeverity(next.verdict) > verdictSeverity(worst.verdict) ? next : worst,
      );

  const metricNames = new Set(results.flatMap((result) => Object.keys(result.metrics)));
  const metrics: Record<string, number> = {};
  for (const name of metricNames) {
    const values = results.flatMap((result) =>
      result.metrics[name] !== undefined ? [result.metrics[name]!] : [],
    );
    metrics[name] = percentile(values, 50);
  }
  metrics.turns = representative.metrics.turns ?? metrics.turns ?? 0;
  metrics.repeat_runs = summary.runs;
  metrics.pass_rate = summary.passRate;

  const first = results[0]!;
  const last = results[results.length - 1]!;
  return {
    ...representative,
    verdict,
    scores: [
      ...representative.scores,
      {
        name: "repeat:pass_rate",
        verdict: gateHolds ? Verdict.Pass : verdict,
        reason: describeSummary(summary),
        value: summary.passRate,
        metadata: {
          requiredPassRate: requiredPassRate,
          runs: summary.runs,
          passed: summary.passed,
        },
      },
    ],
    startedAt: first.startedAt,
    completedAt: last.completedAt,
    metrics,
    attempts,
    repeat: summary,
  };
}
