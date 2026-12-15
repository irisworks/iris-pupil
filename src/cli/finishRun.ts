import { appendFile, mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { PupilError, type RunResult } from "../core/types.js";
import {
  compareRuns,
  formatRunComparison,
  computeFlakeReport,
  DEFAULT_FLAKE_WINDOW,
  JsonRunHistoryStore,
  resolveCompareOptions,
  type CompareConfig,
  type FlakeConfig,
  type FlakeReport,
  type RunComparison,
} from "../history/index.js";
import {
  buildRunJson,
  buildStepSummaryMarkdown,
  countToolEvidenceSkips,
  formatJUnitXml,
  formatQuarantineAndFlakeReport,
  formatRepeatReport,
  isStrictFailure,
} from "./reporting.js";

export interface FinishRunOptions {
  historyDir: string;
  baseline: boolean;
  strict: boolean;
  json: boolean;
  junit?: string;
  latencyThresholdMs?: number;
  latencyThresholdPct?: number;
  compareConfig: CompareConfig | undefined;
  /** Flake-flagging thresholds from the `flake` config block. */
  flakeConfig?: FlakeConfig;
  /** First human-readable line printed when --json is not set (e.g. "Run <id>: pass (...)"). */
  summaryLine: (result: RunResult) => string;
  /** Noun used in the "N <noun>(s) skipped" warning, e.g. "tool assertion" or "invariant check". */
  skipNoun: string;
}

/**
 * Flake rates from the history just written (so the current run is included).
 * Best-effort like Langfuse enrichment: flagging flakes is advice, so a history
 * read problem warns and never changes the run's outcome.
 */
async function flakeReportFor(
  store: JsonRunHistoryStore,
  config: FlakeConfig | undefined,
): Promise<FlakeReport | undefined> {
  try {
    const entries = await store.listRuns();
    // Look back over a generous multiple of the window: the window applies to same-target runs.
    const recent = entries.slice(-Math.max(1, (config?.window ?? DEFAULT_FLAKE_WINDOW) * 3));
    const runs = [];
    for (const entry of recent) runs.push(await store.readRun(entry.runId));
    runs.sort((a, b) => a.startedAt.localeCompare(b.startedAt));
    return computeFlakeReport(runs, config);
  } catch (error) {
    console.error(
      `WARNING: could not compute flake rates from history: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return undefined;
  }
}

/**
 * Writes history, optionally compares against a baseline, optionally writes a
 * JUnit report and a GitHub step summary, prints JSON or human-readable output,
 * and sets process.exitCode — the full CI-gating tail shared by `pupil run`
 * and `pupil observe`.
 */
export async function finishRun(result: RunResult, options: FinishRunOptions): Promise<void> {
  const store = new JsonRunHistoryStore({ dir: options.historyDir });
  let stored;
  try {
    stored = await store.writeRun(result);
  } catch (error) {
    throw new PupilError(
      `Failed to save run history: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  const flake = await flakeReportFor(store, options.flakeConfig);

  let comparison: RunComparison | undefined;
  if (options.baseline) {
    const baselineRunId = await store.getBaselineRunId();
    if (!baselineRunId) {
      console.error(
        "WARNING: --baseline was requested but no baseline run is set, so no regression comparison ran. Set one with `pupil baseline <runId>`.",
      );
    } else {
      const baselineRun = await store.readRun(baselineRunId);
      comparison = compareRuns(
        baselineRun,
        result,
        resolveCompareOptions(options.compareConfig, {
          latencyThresholdMs: options.latencyThresholdMs,
          latencyThresholdPct: options.latencyThresholdPct,
        }),
      );
    }
  }

  if (options.junit) {
    try {
      await mkdir(dirname(options.junit), { recursive: true });
      await writeFile(options.junit, formatJUnitXml(result, { strict: options.strict }), "utf-8");
    } catch (error) {
      throw new PupilError(
        `Failed to write JUnit report to ${options.junit}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  const stepSummaryPath = process.env.GITHUB_STEP_SUMMARY;
  if (stepSummaryPath) {
    try {
      await appendFile(
        stepSummaryPath,
        buildStepSummaryMarkdown(result, { comparison, flake }),
        "utf-8",
      );
    } catch (error) {
      console.error(
        `WARNING: failed to write the GitHub step summary to ${stepSummaryPath}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  if (options.json) {
    console.log(
      JSON.stringify(
        buildRunJson(result, {
          strict: options.strict,
          historyPath: stored.runPath,
          comparison,
          flake,
          baselineRequested: options.baseline,
        }),
        null,
        2,
      ),
    );
  } else {
    console.log(`Saved run: ${stored.runPath}`);
    console.log(options.summaryLine(result));
    for (const line of formatRepeatReport(result)) console.log(line);
    for (const line of formatQuarantineAndFlakeReport(result, flake)) console.log(line);
    const toolSkips = countToolEvidenceSkips(result);
    if (toolSkips > 0) {
      console.log(
        `WARNING: ${toolSkips} ${options.skipNoun}${toolSkips === 1 ? "" : "s"} skipped — no trace evidence. ` +
          "Run with --require-trace to fail instead of skipping.",
      );
    }
    if (comparison) {
      process.stdout.write(formatRunComparison(comparison));
    }
  }

  if (isStrictFailure(result.verdict, options.strict)) {
    process.exitCode = 1;
  } else if (comparison !== undefined) {
    const hasHardTargetMismatch = comparison.targetMismatch.some(
      (mismatch) => mismatch.severity === "hard",
    );
    if (hasHardTargetMismatch) {
      // A hard mismatch (e.g. stubbed vs. live) means the comparison is not
      // meaningful. Use exit 2 so CI can distinguish "refused to compare"
      // from "compared and regressed" — mirrors the `pupil compare` behaviour.
      process.exitCode = 2;
    } else if (comparison.hasRegressions) {
      process.exitCode = 1;
    }
  }
}
