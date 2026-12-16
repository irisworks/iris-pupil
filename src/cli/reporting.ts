import type { RunComparison } from "../history/compare.js";
import { formatInterval, wilsonInterval } from "../core/stats.js";
import { formatFlakeLine, type FlakeReport, type ScenarioFlakeStats } from "../history/flake.js";
import { SCHEMA_VERSION } from "../core/schemaVersion.js";
import {
  Verdict,
  verdictSeverity,
  type RepeatSummary,
  type RunResult,
  type ScenarioAttempt,
  type ScenarioResult,
} from "../core/types.js";
import { NO_SAMPLES_MARKER, NO_TOOL_EVIDENCE_MARKER } from "../eval/toolAssertions.js";

/**
 * Stable, documented shape for `pupil run --json`. Deliberately narrower than
 * the raw RunResult (no turn transcripts or raw driver payloads) so CI
 * consumers get a shape they can parse without depending on internals that
 * change with the evaluator or driver.
 */
export interface RunJsonScore {
  name: string;
  verdict: Verdict;
  reason?: string;
}

export interface RunJsonScenario {
  scenarioId: string;
  scenarioName: string;
  verdict: Verdict;
  metrics: Record<string, number>;
  scores: RunJsonScore[];
  /** Pass-rate aggregate; present only for scenarios that ran more than once. */
  repeat?: RepeatSummary;
  /** Every repetition, in order; present exactly when `repeat` is. */
  attempts?: ScenarioAttempt[];
  /** True when the scenario is quarantined: reported here but excluded from the gate. */
  quarantined?: boolean;
}

/** A quarantined scenario, listed explicitly so quarantine is never silent. */
export interface RunJsonQuarantined {
  scenarioId: string;
  /** The real verdict, which did NOT affect the run verdict or exit code. */
  verdict: Verdict;
  /** First non-passing score's reason, when the scenario did not pass. */
  reason?: string;
}

export type RunJsonBaseline =
  | { status: "not_set" }
  | {
      status: "compared";
      baseRunId: string;
      hasRegressions: boolean;
      summary: RunComparison["summary"];
      regressions: Array<{ scenarioId: string; reasons: string[] }>;
    };

export interface RunJsonOutput {
  /** Version of this document shape; see SCHEMA_VERSION. */
  schemaVersion: string;
  runId: string;
  verdict: Verdict;
  strict: boolean;
  summary: RunResult["summary"];
  scenarios: RunJsonScenario[];
  historyPath: string;
  baseline?: RunJsonBaseline;
  toolEvidenceSkips: number;
  /** Scenarios that ran but did not gate; present only when there are any. */
  quarantined?: RunJsonQuarantined[];
  /** Scenarios flagged flaky from run history; present only when there are any. Never affects the exit code. */
  flaky?: ScenarioFlakeStats[];
}

/**
 * Number of tool assertions that could not be checked because no trace evidence
 * arrived. These do not fail the run by default, so they must be visible in the
 * report — otherwise green means both "verified" and "could not verify".
 */
export function countToolEvidenceSkips(run: RunResult): number {
  return run.results.reduce(
    (total, result) =>
      total +
      result.scores.filter(
        (score) =>
          score.metadata.skipped === NO_TOOL_EVIDENCE_MARKER ||
          score.metadata.skipped === NO_SAMPLES_MARKER,
      ).length,
    0,
  );
}

function quarantineReason(result: ScenarioResult): string | undefined {
  const failing = result.scores.find((score) => verdictSeverity(score.verdict) > 0);
  return failing ? (failing.reason ?? failing.name) : undefined;
}

export function quarantinedEntries(run: RunResult): RunJsonQuarantined[] {
  return run.results
    .filter((result) => result.quarantined)
    .sort((a, b) => a.scenarioId.localeCompare(b.scenarioId))
    .map((result) => {
      const reason = result.verdict === Verdict.Pass ? undefined : quarantineReason(result);
      return {
        scenarioId: result.scenarioId,
        verdict: result.verdict,
        ...(reason !== undefined && { reason }),
      };
    });
}

/** Loud console lines for quarantined scenarios and flake flags; empty when there are none. */
export function formatQuarantineAndFlakeReport(run: RunResult, flake?: FlakeReport): string[] {
  const lines: string[] = [];
  const quarantined = quarantinedEntries(run);
  if (quarantined.length > 0) {
    lines.push(
      `QUARANTINED: ${quarantined.length} scenario${quarantined.length === 1 ? "" : "s"} ran but did not gate this run (exit code unaffected):`,
    );
    for (const entry of quarantined) {
      lines.push(
        `  ${entry.scenarioId}: ${entry.verdict}${entry.reason ? ` - ${entry.reason}` : ""}`,
      );
    }
  }
  const flaky = (flake?.scenarios ?? []).filter(
    (stats) => stats.flaky && run.results.some((r) => r.scenarioId === stats.scenarioId),
  );
  if (flaky.length > 0) {
    lines.push(
      `FLAKY: ${flaky.length} scenario${flaky.length === 1 ? "" : "s"} flagged from history (last ${flake!.runsConsidered} runs, flake rate >= ${formatRatePercent(flake!.threshold)}):`,
    );
    for (const stats of flaky) lines.push(`  ${formatFlakeLine(stats)}`);
  }
  return lines;
}

function formatRatePercent(rate: number): string {
  return `${Math.round(rate * 1000) / 10}%`;
}

/** "4/5 passed (80%, required 80%)" for a repeated scenario. */
export function formatRepeatSummary(repeat: RepeatSummary): string {
  const ci = formatInterval(repeat.passRateCi ?? wilsonInterval(repeat.passed, repeat.runs));
  return `${repeat.passed}/${repeat.runs} passed (${formatRatePercent(repeat.passRate)}, ${ci}, required ${formatRatePercent(repeat.requiredPassRate)})`;
}

function formatAttemptLine(attempt: ScenarioAttempt): string {
  const parts = [`#${attempt.attempt} ${attempt.verdict}`, `${attempt.latencyMs}ms`];
  if (attempt.costUsd !== undefined) parts.push(`$${attempt.costUsd}`);
  if (attempt.totalTokens !== undefined) parts.push(`${attempt.totalTokens} tokens`);
  if (attempt.infraRetries > 0) parts.push(`${attempt.infraRetries} infra retries`);
  const line = parts.join(", ");
  return attempt.reason ? `${line} - ${attempt.reason}` : line;
}

/** Console lines for repeated scenarios; empty when nothing repeated. */
export function formatRepeatReport(run: RunResult): string[] {
  const lines: string[] = [];
  for (const result of run.results) {
    if (!result.repeat || !result.attempts) continue;
    const { latencyMs } = result.repeat;
    lines.push(
      `${result.scenarioId}: ${formatRepeatSummary(result.repeat)}, latency p50=${latencyMs.p50}ms p95=${latencyMs.p95}ms`,
    );
    for (const attempt of result.attempts) lines.push(`  ${formatAttemptLine(attempt)}`);
  }
  return lines;
}

function repeatDetail(result: ScenarioResult): string | undefined {
  if (!result.repeat || !result.attempts) return undefined;
  return [formatRepeatSummary(result.repeat), ...result.attempts.map(formatAttemptLine)].join("\n");
}

export function isStrictFailure(verdict: Verdict, strict: boolean): boolean {
  if (verdict === Verdict.Error || verdict === Verdict.Fail) return true;
  return strict && verdictSeverity(verdict) >= verdictSeverity(Verdict.NeedsReview);
}

function toJsonBaseline(
  comparison: RunComparison | undefined,
  baselineRequested: boolean,
): RunJsonBaseline | undefined {
  if (comparison) {
    return {
      status: "compared",
      baseRunId: comparison.baseRunId,
      hasRegressions: comparison.hasRegressions,
      summary: comparison.summary,
      regressions: comparison.scenarios
        .filter((scenario) => scenario.regression)
        .map((scenario) => ({ scenarioId: scenario.scenarioId, reasons: scenario.reasons })),
    };
  }
  return baselineRequested ? { status: "not_set" } : undefined;
}

export function buildRunJson(
  run: RunResult,
  options: {
    strict: boolean;
    historyPath: string;
    comparison?: RunComparison;
    baselineRequested?: boolean;
    flake?: FlakeReport;
  },
): RunJsonOutput {
  const baseline = toJsonBaseline(options.comparison, options.baselineRequested ?? false);
  const quarantined = quarantinedEntries(run);
  const flaky = (options.flake?.scenarios ?? []).filter(
    (stats) => stats.flaky && run.results.some((r) => r.scenarioId === stats.scenarioId),
  );

  return {
    schemaVersion: SCHEMA_VERSION,
    runId: run.runId,
    verdict: run.verdict,
    strict: options.strict,
    summary: run.summary,
    historyPath: options.historyPath,
    toolEvidenceSkips: countToolEvidenceSkips(run),
    ...(quarantined.length > 0 && { quarantined }),
    ...(flaky.length > 0 && { flaky }),
    scenarios: [...run.results]
      .sort((a, b) => a.scenarioId.localeCompare(b.scenarioId))
      .map((result) => ({
        scenarioId: result.scenarioId,
        scenarioName: result.scenarioName,
        verdict: result.verdict,
        metrics: result.metrics,
        ...(result.quarantined && { quarantined: true }),
        ...(result.repeat !== undefined && { repeat: result.repeat }),
        ...(result.attempts !== undefined && { attempts: result.attempts }),
        scores: result.scores.map((score) => ({
          name: score.name,
          verdict: score.verdict,
          ...(score.reason !== undefined && { reason: score.reason }),
        })),
      })),
    ...(baseline !== undefined && { baseline }),
  };
}

/** Characters that are illegal in XML 1.0 text. Tab, LF, and CR are legal and preserved. */
const XML_ILLEGAL_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g;

function xmlEscape(value: string): string {
  return value
    .replace(XML_ILLEGAL_CHARS, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * JUnit XML for `--junit`. One <testsuite> for the run, one <testcase> per
 * scenario. `fail`/`error` verdicts always render as failing; `needs_review`
 * only renders as failing when `strict` is set, matching the exit-code rule.
 */
export function formatJUnitXml(run: RunResult, options: { strict: boolean }): string {
  const testcases = [...run.results]
    .sort((a, b) => a.scenarioId.localeCompare(b.scenarioId))
    .map((result) => {
      const timeSeconds = (result.metrics.latency_ms ?? 0) / 1000;
      const attrs = `name="${xmlEscape(result.scenarioId)}" classname="${xmlEscape(
        result.scenarioName,
      )}" time="${timeSeconds}"`;

      // Per-attempt detail rides along as <system-out> so a passing 4/5 is still inspectable.
      const detail = repeatDetail(result);
      const systemOut = detail ? `<system-out>${xmlEscape(detail)}</system-out>` : "";

      if (result.quarantined) {
        // Visible, never silent: skipped (so CI does not fail) with the real verdict in the message and output.
        const reason = quarantineReason(result);
        const message = `quarantined (not gating): verdict ${result.verdict}${reason ? ` - ${reason}` : ""}`;
        const out = [message, detail].filter(Boolean).join("\n");
        return `    <testcase ${attrs}><skipped message="${xmlEscape(message)}"/><system-out>${xmlEscape(out)}</system-out></testcase>`;
      }
      if (result.verdict === Verdict.Skip) {
        return `    <testcase ${attrs}><skipped/>${systemOut}</testcase>`;
      }
      if (result.verdict === Verdict.Error) {
        const reason = result.scores.find((score) => score.verdict === Verdict.Error)?.reason;
        return `    <testcase ${attrs}><error message="${xmlEscape(
          reason ?? "error",
        )}">${xmlEscape(reason ?? "error")}</error>${systemOut}</testcase>`;
      }
      if (isStrictFailure(result.verdict, options.strict)) {
        const failing = result.scores.filter(
          (score) => verdictSeverity(score.verdict) >= verdictSeverity(Verdict.NeedsReview),
        );
        const message = failing.map((score) => score.reason ?? score.name).join("; ") || "failed";
        const body = failing
          .map((score) => `${score.name}: ${score.reason ?? score.verdict}`)
          .join("\n");
        return `    <testcase ${attrs}><failure message="${xmlEscape(message)}">${xmlEscape(
          body || message,
        )}</failure>${systemOut}</testcase>`;
      }
      return systemOut
        ? `    <testcase ${attrs}>${systemOut}</testcase>`
        : `    <testcase ${attrs}/>`;
    });

  const gating = run.results.filter((result) => !result.quarantined);
  const failures = gating.filter(
    (result) => result.verdict !== Verdict.Error && isStrictFailure(result.verdict, options.strict),
  ).length;
  const errors = gating.filter((result) => result.verdict === Verdict.Error).length;
  const skipped = run.results.filter(
    (result) => result.quarantined || result.verdict === Verdict.Skip,
  ).length;
  const timeSeconds = (Date.parse(run.completedAt) - Date.parse(run.startedAt)) / 1000 || 0;

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    "<testsuites>",
    `  <testsuite name="pupil" tests="${run.results.length}" failures="${failures}" errors="${errors}" skipped="${skipped}" time="${timeSeconds}">`,
    ...testcases,
    "  </testsuite>",
    "</testsuites>",
    "",
  ].join("\n");
}

/** Markdown for `$GITHUB_STEP_SUMMARY`. */
export function buildStepSummaryMarkdown(
  run: RunResult,
  options: { comparison?: RunComparison; flake?: FlakeReport },
): string {
  const lines = [
    `## Pupil run \`${run.runId}\``,
    "",
    `**Verdict:** ${run.verdict}`,
    "",
    `| Total | Passed | Failed | Needs review | Errors |`,
    `| --- | --- | --- | --- | --- |`,
    `| ${run.summary.total} | ${run.summary.passed} | ${run.summary.failed} | ${run.summary.needsReview} | ${run.summary.errors} |`,
  ];

  if (options.comparison) {
    const comparison = options.comparison;
    lines.push(
      "",
      `### Comparison vs \`${comparison.baseRunId}\``,
      "",
      comparison.hasRegressions ? "**Regressions detected.**" : "No regressions.",
      "",
    );
    const regressed = comparison.scenarios.filter((scenario) => scenario.regression);
    if (regressed.length > 0) {
      lines.push(`| Scenario | Before | After | Reasons |`, `| --- | --- | --- | --- |`);
      for (const scenario of regressed) {
        lines.push(
          `| ${scenario.scenarioId} | ${scenario.beforeVerdict ?? "-"} | ${
            scenario.afterVerdict ?? "-"
          } | ${scenario.reasons.join("; ")} |`,
        );
      }
    }
  }

  const repeated = run.results.filter((result) => result.repeat && result.attempts);
  if (repeated.length > 0) {
    lines.push(
      "",
      "### Repeat runs",
      "",
      "| Scenario | Verdict | Passed | Rate | Required | Latency p50 / p95 | Cost p50 / p95 | Attempts |",
      "| --- | --- | --- | --- | --- | --- | --- | --- |",
    );
    for (const result of [...repeated].sort((a, b) => a.scenarioId.localeCompare(b.scenarioId))) {
      const repeat = result.repeat!;
      const cost = repeat.costUsd ? `$${repeat.costUsd.p50} / $${repeat.costUsd.p95}` : "-";
      lines.push(
        `| ${result.scenarioId} | ${result.verdict} | ${repeat.passed}/${repeat.runs} | ${formatRatePercent(
          repeat.passRate,
        )} | ${formatRatePercent(repeat.requiredPassRate)} | ${repeat.latencyMs.p50}ms / ${
          repeat.latencyMs.p95
        }ms | ${cost} | ${result.attempts!.map((attempt) => attempt.verdict).join(" ")} |`,
      );
    }
  }

  const quarantined = quarantinedEntries(run);
  if (quarantined.length > 0) {
    lines.push(
      "",
      "### Quarantined scenarios",
      "",
      `> ⚠️ ${quarantined.length} scenario${quarantined.length === 1 ? "" : "s"} ran but did not gate this run. Their verdicts below are real; they do not affect the run verdict or exit code.`,
      "",
      "| Scenario | Verdict | Reason |",
      "| --- | --- | --- |",
      ...quarantined.map(
        (entry) => `| ${entry.scenarioId} | ${entry.verdict} | ${entry.reason ?? "-"} |`,
      ),
    );
  }

  const flaky = (options.flake?.scenarios ?? []).filter(
    (stats) => stats.flaky && run.results.some((r) => r.scenarioId === stats.scenarioId),
  );
  if (flaky.length > 0) {
    lines.push(
      "",
      "### Flaky scenarios",
      "",
      `Flagged from the last ${options.flake!.runsConsidered} runs (flake rate >= ${formatRatePercent(options.flake!.threshold)}). Consider quarantining the ones not marked quarantined.`,
      "",
      "| Scenario | Flake rate | Flips / outcomes | Pass rate (95% CI) | Status |",
      "| --- | --- | --- | --- | --- |",
      ...flaky.map(
        (stats) =>
          `| ${stats.scenarioId} | ${formatRatePercent(stats.flakeRate)} | ${stats.flips}/${stats.outcomes} | ${formatRatePercent(stats.passRate)} (${formatRatePercent(stats.passRateCi.low)}-${formatRatePercent(stats.passRateCi.high)}) | ${stats.quarantined ? "quarantined" : "review for quarantine"} |`,
      ),
    );
  }

  const toolSkips = countToolEvidenceSkips(run);
  if (toolSkips > 0) {
    lines.push(
      "",
      `> ⚠️ ${toolSkips} tool assertion${toolSkips === 1 ? "" : "s"} skipped — no trace evidence. ` +
        "Run with `--require-trace` to fail instead of skipping.",
    );
  }

  lines.push("");
  return lines.join("\n");
}
