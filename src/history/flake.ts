import { wilsonInterval } from "../core/stats.js";
import {
  Verdict,
  type ConfidenceInterval,
  type RunResult,
  type ScenarioResult,
} from "../core/types.js";

export const DEFAULT_FLAKE_WINDOW = 20;
export const DEFAULT_FLAKE_MIN_OUTCOMES = 5;
export const DEFAULT_FLAKE_THRESHOLD = 0.2;

/** The `flake` block of `pupil.config.yaml`; every field falls back to a default. */
export interface FlakeConfig {
  /** Most recent runs (same target) to look back over. */
  window?: number;
  /** Fewest pass/fail outcomes a scenario needs before it can be called flaky. */
  minOutcomes?: number;
  /** Flip rate (a fraction) at or above which a scenario is flagged for quarantine review. */
  threshold?: number;
}

export interface ScenarioFlakeStats {
  scenarioId: string;
  scenarioName?: string;
  /** Pass/fail outcomes considered. Repetitions count individually; errors and skips are excluded. */
  outcomes: number;
  passes: number;
  failures: number;
  passRate: number;
  passRateCi: ConfidenceInterval;
  /** Pass<->fail transitions between consecutive outcomes. */
  flips: number;
  /** flips / (outcomes - 1): 0 for a stable scenario, 1 when every outcome differs from the last. */
  flakeRate: number;
  /** Runs (not repetitions) the scenario appeared in. */
  runs: number;
  /** Outcomes differ, enough of them were seen, and the flake rate reached the threshold. */
  flaky: boolean;
  /** Flaky and not yet quarantined: a human should decide whether to quarantine it. */
  quarantineReview: boolean;
  /** Whether the most recent result carried the quarantine flag. */
  quarantined: boolean;
}

export interface FlakeReport {
  /** Runs examined (same target as the newest one). */
  runsConsidered: number;
  window: number;
  minOutcomes: number;
  threshold: number;
  scenarios: ScenarioFlakeStats[];
}

/** Pass and fail only: infra errors and skips say nothing about the agent's behaviour. */
function outcomesOf(result: ScenarioResult): boolean[] {
  const verdicts =
    result.attempts && result.attempts.length > 0
      ? result.attempts.map((attempt) => attempt.verdict)
      : [result.verdict];
  return verdicts.flatMap((verdict) =>
    verdict === Verdict.Pass
      ? [true]
      : verdict === Verdict.Fail || verdict === Verdict.NeedsReview
        ? [false]
        : [],
  );
}

/** Hard target fields; the same rule `pupil compare` uses to refuse a comparison. */
function sameTarget(a: RunResult, b: RunResult): boolean {
  return (
    a.target?.system === b.target?.system &&
    a.target?.mode === b.target?.mode &&
    a.target?.fixtureSet === b.target?.fixtureSet
  );
}

/**
 * Per-scenario flake rate over run history: the same scenario, against the same
 * target, producing differing verdicts. `runs` is oldest first.
 *
 * The rate is the flip rate over the chronological pass/fail sequence, not the
 * minority share. A scenario that was green for ten runs and red for ten is a
 * regression (one flip), not a flake; one that alternates is a flake (many).
 */
export function computeFlakeReport(
  runs: readonly RunResult[],
  config: FlakeConfig = {},
): FlakeReport {
  const window = config.window ?? DEFAULT_FLAKE_WINDOW;
  const minOutcomes = config.minOutcomes ?? DEFAULT_FLAKE_MIN_OUTCOMES;
  const threshold = config.threshold ?? DEFAULT_FLAKE_THRESHOLD;

  const newest = runs[runs.length - 1];
  const considered = newest
    ? runs.filter((run) => sameTarget(run, newest)).slice(-Math.max(1, window))
    : [];

  const sequences = new Map<string, { name?: string; sequence: boolean[]; runs: number }>();
  const latest = new Map<string, ScenarioResult>();
  for (const run of considered) {
    for (const result of run.results) {
      const entry = sequences.get(result.scenarioId) ?? { sequence: [], runs: 0 };
      entry.name = result.scenarioName;
      entry.sequence.push(...outcomesOf(result));
      entry.runs += 1;
      sequences.set(result.scenarioId, entry);
      latest.set(result.scenarioId, result);
    }
  }

  const scenarios = [...sequences.entries()]
    .map(([scenarioId, { name, sequence, runs: seen }]): ScenarioFlakeStats => {
      const passes = sequence.filter(Boolean).length;
      const failures = sequence.length - passes;
      let flips = 0;
      for (let i = 1; i < sequence.length; i += 1) if (sequence[i] !== sequence[i - 1]) flips += 1;
      const flakeRate = sequence.length > 1 ? flips / (sequence.length - 1) : 0;
      const flaky =
        passes > 0 && failures > 0 && sequence.length >= minOutcomes && flakeRate >= threshold;
      const quarantined = latest.get(scenarioId)?.quarantined === true;
      return {
        scenarioId,
        ...(name !== undefined && { scenarioName: name }),
        outcomes: sequence.length,
        passes,
        failures,
        passRate: sequence.length > 0 ? passes / sequence.length : 0,
        passRateCi: wilsonInterval(passes, sequence.length),
        flips,
        flakeRate: Math.round(flakeRate * 1000) / 1000,
        runs: seen,
        flaky,
        quarantineReview: flaky && !quarantined,
        quarantined,
      };
    })
    .sort((a, b) => b.flakeRate - a.flakeRate || a.scenarioId.localeCompare(b.scenarioId));

  return { runsConsidered: considered.length, window, minOutcomes, threshold, scenarios };
}

function pct(value: number): string {
  return `${Math.round(value * 1000) / 10}%`;
}

export function formatFlakeLine(stats: ScenarioFlakeStats): string {
  const note = stats.quarantined
    ? " [quarantined]"
    : stats.quarantineReview
      ? " - review for quarantine"
      : "";
  return `${stats.scenarioId}: flake rate ${pct(stats.flakeRate)} (${stats.flips} flips over ${stats.outcomes} outcomes, ${stats.passes} pass / ${stats.failures} fail, pass rate ${pct(stats.passRate)}, 95% CI ${pct(stats.passRateCi.low)}-${pct(stats.passRateCi.high)})${note}`;
}
