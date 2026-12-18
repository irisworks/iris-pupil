#!/usr/bin/env node

import { realpathSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { Command, CommanderError, InvalidArgumentError } from "commander";
import { formatVersion, readBuildInfo } from "../core/buildInfo.js";
import { loadPupilConfig, type PupilConfig } from "../core/config.js";
import {
  aggregateVerdicts,
  runVerdict,
  PupilError,
  type Scenario,
  type TargetIdentity,
  Verdict,
} from "../core/types.js";
import {
  compareRuns,
  computeFlakeReport,
  formatFlakeLine,
  type FlakeConfig,
  formatRunComparison,
  JsonRunHistoryStore,
  resolveCompareOptions,
} from "../history/index.js";
import { buildPinnedScenario, formatRedactionCounts } from "../pin/index.js";
import { resolvePinInput } from "../pin/resolve.js";
import { finishRun } from "./finishRun.js";
import { loadInvariantFile } from "../invariants/index.js";
import { LangfuseTraceSource, LangfuseTracePopulationSource } from "../langfuse/index.js";
import { resolveJudgeConfig } from "../judge/config.js";
import { LlmJudge } from "../judge/llmJudge.js";
import { INIT_PRESETS, scaffoldProject, type InitPreset } from "../init/scaffold.js";
import { createIrisMockAgent } from "../mock/irisMockAgent.js";
import { buildObserveResult, resolvePopulationQuery } from "../observe/index.js";
import { resolveTimeBound } from "../observe/time.js";
import { runScenarios, summarizeResults, type RunnerProgressEvent } from "../runner/index.js";
import {
  assertUniqueScenarioIds,
  loadScenarioFileAll,
  loadScenarios,
  sortScenarios,
} from "../scenario/index.js";

export const program = new Command();
program.enablePositionalOptions();
const buildInfo = readBuildInfo();

function parsePort(value: string): number {
  const port = Number(value);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new InvalidArgumentError("port must be an integer between 0 and 65535");
  }
  return port;
}

function parseNonNegativeInteger(value: string, name: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new InvalidArgumentError(`${name} must be a non-negative integer`);
  }
  return parsed;
}
function parseNonNegativeNumber(value: string, name: string): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new InvalidArgumentError(`${name} must be a non-negative number`);
  }
  return parsed;
}

function parsePositiveInteger(value: string, name: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new InvalidArgumentError(`${name} must be a positive integer`);
  }
  return parsed;
}

function parseManualVerdict(value: string): Verdict.Pass | Verdict.Fail {
  if (value === Verdict.Pass || value === Verdict.Fail) return value;
  throw new InvalidArgumentError("manual score must be pass or fail");
}

function definedConfig(options: {
  baseUrl?: string;
  bearerToken?: string;
  originThreadTs?: string;
  timeoutMs?: number;
}): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries({
      baseUrl: options.baseUrl,
      bearerToken: options.bearerToken,
      originThreadTs: options.originThreadTs,
      timeoutMs: options.timeoutMs,
    }).filter(([, value]) => value !== undefined),
  );
}

const DEFAULT_HISTORY_DIR = ".pupil";

interface ConfigOptions {
  config?: string;
  profile?: string;
}

function configLoadOptions(options: ConfigOptions): { configPath?: string; profile?: string } {
  return {
    ...(options.config !== undefined && { configPath: options.config }),
    ...(options.profile !== undefined && { profile: options.profile }),
  };
}

/**
 * History dir for the read-only commands. `--history-dir` wins; otherwise the
 * config file decides.
 *
 * These commands only need a directory name, so a config file that cannot be
 * loaded (an unset `${VAR}`, say) must not stop someone from reading run
 * history — unless they named the config or profile themselves, in which case
 * the failure is about their own request and is reported.
 */
async function resolveHistoryDir(
  options: ConfigOptions & { historyDir?: string },
): Promise<string> {
  if (options.historyDir) return options.historyDir;
  try {
    const config = await loadPupilConfig(configLoadOptions(options));
    return config.history.dir;
  } catch (error) {
    if (options.config !== undefined || options.profile !== undefined) throw error;
    console.error(
      `WARNING: ignoring unreadable Pupil config, falling back to --history-dir ${DEFAULT_HISTORY_DIR}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return DEFAULT_HISTORY_DIR;
  }
}

/**
 * Applies the config file's driver defaults that are *not* part of
 * `projectDriverConfig` (which the runner layers under each scenario's own
 * `driver.config`). Only `preset` needs handling here: a scenario that names no
 * preset would otherwise fall through to the raw REST driver and fail on the
 * missing request templates, even though the project declared `iris-http`.
 * `driver.type` is left alone — scenario loading already defaults it to `rest`,
 * the only type the runner supports, so there is no "unset" to fill in.
 */
function applyProjectDriverDefaults(scenarios: Scenario[], config: PupilConfig): Scenario[] {
  const preset = config.driver.preset;
  if (preset === undefined) return scenarios;
  return scenarios.map((scenario) =>
    scenario.driver.preset === undefined
      ? { ...scenario, driver: { ...scenario.driver, preset } }
      : scenario,
  );
}

async function loadConfiguredScenarios(
  path: string | undefined,
  config: PupilConfig,
): Promise<Scenario[]> {
  const paths = path
    ? [path]
    : Array.isArray(config.scenarios)
      ? config.scenarios
      : [config.scenarios];
  const groups = await Promise.all(paths.map((scenarioPath) => loadScenarios(scenarioPath)));
  const scenarios = groups.flat();
  assertUniqueScenarioIds(scenarios);
  return applyProjectDriverDefaults(sortScenarios(scenarios), config);
}

function formatProgressLine(event: RunnerProgressEvent): string {
  if (event.type === "scenario:start") return `START ${event.scenarioId}`;
  if (event.type === "scenario:retry") {
    return `RETRY ${event.scenarioId} attempt ${event.attempt}/${event.maxAttempts}`;
  }
  if (event.type === "scenario:repeat") {
    return `RUN ${event.scenarioId} ${event.attempt}/${event.maxAttempts}: ${event.message}`;
  }
  const detail = event.message && event.type !== "scenario:error" ? ` (${event.message})` : "";
  if (event.type === "scenario:pass") return `PASS ${event.scenarioId}${detail}`;
  if (event.type === "scenario:skip") return `SKIP ${event.scenarioId}${detail}`;
  if (event.type === "scenario:needs_review") return `REVIEW ${event.scenarioId}${detail}`;
  if (event.type === "scenario:fail") return `FAIL ${event.scenarioId}${detail}`;
  return `ERROR ${event.scenarioId}${event.message ? `: ${event.message}` : ""}`;
}

function logProgress(event: RunnerProgressEvent): void {
  console.log(formatProgressLine(event));
}

/** Used under `--json` so stdout stays a single parseable JSON payload. */
function logProgressToStderr(event: RunnerProgressEvent): void {
  console.error(formatProgressLine(event));
}

function formatSummary(summary: {
  total: number;
  passed: number;
  failed: number;
  needsReview: number;
  errors: number;
}): string {
  return `${summary.passed}/${summary.total} passed, ${summary.failed} failed, ${summary.needsReview} needs_review, ${summary.errors} errors`;
}

program
  .name("pupil")
  .description("Continuous quality engineering for AI agents.")
  .version(formatVersion(buildInfo));

program
  .command("init")
  .description(
    "Scaffold pupil.config.yaml, one runnable scenario and a CI workflow. Never overwrites without --force.",
  )
  .argument("[dir]", "Directory to scaffold into", ".")
  .option("--preset <preset>", `Driver preset: ${INIT_PRESETS.join(" | ")}`, "openai-chat")
  .option(
    "--base-url <url>",
    "Your agent's base URL (default: the local mock agent, so the first run is green)",
  )
  .option(
    "--api-key-env <name>",
    "Name of the env var holding your key (openai-chat only; the key is never written)",
  )
  .option("--no-ci", "Do not write the GitHub Actions workflow")
  .option("--force", "Overwrite files that already exist", false)
  .action(
    async (
      dir: string,
      options: {
        preset: string;
        baseUrl?: string;
        apiKeyEnv?: string;
        ci: boolean;
        force: boolean;
      },
    ) => {
      if (!(INIT_PRESETS as readonly string[]).includes(options.preset)) {
        throw new PupilError(`--preset must be one of: ${INIT_PRESETS.join(", ")}`);
      }
      const result = await scaffoldProject({
        dir,
        preset: options.preset as InitPreset,
        baseUrl: options.baseUrl,
        apiKeyEnv: options.apiKeyEnv,
        pupilVersion: buildInfo.version,
        ci: options.ci,
        force: options.force,
      });
      for (const file of result.written) {
        console.log(`${result.overwritten.includes(file) ? "Overwrote" : "Created"} ${file}`);
      }
      const usingMock = new URL(result.baseUrl).origin === "http://127.0.0.1:5050";
      console.log("");
      console.log("Next:");
      if (usingMock) {
        console.log("  pupil mock-agent --port 5050 &   # a local stand-in agent");
      }
      console.log("  pupil run");
      if (!usingMock) {
        console.log(`  (driving ${result.baseUrl}; set AGENT_BASE_URL to point elsewhere)`);
      }
    },
  );

program
  .command("validate")
  .description("Validate one YAML scenario file (a dataset file is validated row by row).")
  .argument("<file>", "Scenario YAML file")
  .action(async (file: string) => {
    const scenarios = await loadScenarioFileAll(file);
    assertUniqueScenarioIds(scenarios);
    if (scenarios.length === 1 && scenarios[0].metadata.dataset === undefined) {
      console.log(`Valid scenario: ${scenarios[0].id}`);
      return;
    }
    console.log(`Valid dataset scenario: ${scenarios.length} scenarios`);
    for (const scenario of scenarios) console.log(`- ${scenario.id}`);
  });

program
  .command("discover")
  .description("Recursively discover and validate YAML scenarios.")
  .argument("<path>", "Scenario file or directory")
  .action(async (path: string) => {
    const scenarios = await loadScenarios(path);
    console.log(`Discovered ${scenarios.length} scenario${scenarios.length === 1 ? "" : "s"}.`);
    for (const scenario of scenarios) {
      console.log(`- ${scenario.id} (${scenario.sourceFile ?? "<unknown>"})`);
    }
  });

program
  .command("run")
  .description("Run one scenario file or a directory of scenarios.")
  .argument("[path]", "Scenario YAML file or directory; defaults to config.scenarios")
  .option("--config <path>", "Path to a Pupil config file (default: pupil.config.yaml)")
  .option("--profile <name>", "Environment profile from pupil.config.yaml")
  .option("--base-url <url>", "Override driver.config.baseUrl")
  .option("--bearer-token <token>", "Override bearer auth token")
  .option("--origin-thread-ts <value>", "Override IRIS originThreadTs")
  .option("--timeout-ms <timeoutMs>", "Per-scenario timeout in milliseconds", (value) =>
    parsePositiveInteger(value, "timeout-ms"),
  )
  .option(
    "--retries <retries>",
    "Retries for infrastructure errors only (transport, timeout, 408/429/5xx); never for assertion failures",
    (value) => parseNonNegativeInteger(value, "retries"),
    0,
  )
  .option(
    "--repeat <n>",
    "Run each scenario N times in fresh conversations; the verdict comes from the scenario's passRate (default: all must pass). Overrides scenario repeat:",
    (value) => parsePositiveInteger(value, "repeat"),
  )
  .option(
    "--concurrency <concurrency>",
    "Number of scenarios to run concurrently",
    (value) => parsePositiveInteger(value, "concurrency"),
    1,
  )
  .option("--history-dir <dir>", "Directory for JSON run history")
  .option("--no-langfuse", "Skip Langfuse trace enrichment for this run")
  .option(
    "--require-trace",
    "Fail (instead of skip) tool assertions when no trace evidence is available",
    false,
  )
  .option("--system <name>", "Agent system name (e.g. support-agent)")
  .option("--environment <env>", "Deployment environment (e.g. staging, pr-123)")
  .option("--target-version <version>", "Deployed version or commit SHA")
  .option("--fixture-set <name>", "Active fixture/stub set name")
  .option(
    "--baseline",
    "Auto-compare against the stored baseline run and exit 1 on regression",
    false,
  )
  .option("--strict", "Also fail (exit 1) when the run verdict is needs_review", false)
  .option("--json", "Print machine-readable JSON run output instead of human-readable lines", false)
  .option("--junit <path>", "Write a JUnit XML report to this path")
  .option(
    "--latency-threshold-ms <latencyThresholdMs>",
    "Allowed latency increase in milliseconds before flagging a regression",
    (value) => parseNonNegativeNumber(value, "latency-threshold-ms"),
  )
  .option(
    "--latency-threshold-pct <latencyThresholdPct>",
    "Allowed latency increase as a percent before flagging a regression (default: 20)",
    (value) => parseNonNegativeNumber(value, "latency-threshold-pct"),
  )
  .action(
    async (
      path: string | undefined,
      options: {
        config?: string;
        profile?: string;
        baseUrl?: string;
        bearerToken?: string;
        originThreadTs?: string;
        timeoutMs?: number;
        retries: number;
        repeat?: number;
        concurrency: number;
        historyDir?: string;
        langfuse: boolean;
        requireTrace?: boolean;
        system?: string;
        environment?: string;
        targetVersion?: string;
        fixtureSet?: string;
        baseline: boolean;
        strict: boolean;
        json: boolean;
        junit?: string;
        latencyThresholdMs?: number;
        latencyThresholdPct?: number;
      },
    ) => {
      const config = await loadPupilConfig(configLoadOptions(options));
      const invariants = config.invariants?.file
        ? await loadInvariantFile(config.invariants.file)
        : [];
      const scenarios = await loadConfiguredScenarios(path, config);
      const mergedTarget: TargetIdentity = {
        ...config.target,
        mode: "driven",
        ...(options.system ? { system: options.system } : {}),
        ...(options.environment ? { environment: options.environment } : {}),
        ...(options.targetVersion ? { version: options.targetVersion } : {}),
        ...(options.fixtureSet ? { fixtureSet: options.fixtureSet } : {}),
      };
      const result = await runScenarios(scenarios, {
        timeoutMs: options.timeoutMs,
        retries: options.retries,
        repeat: options.repeat,
        concurrency: options.concurrency,
        projectDriverConfig: config.driver.config,
        driverConfig: definedConfig(options),
        progress: options.json ? logProgressToStderr : logProgress,
        // `?? false` matters: the CLI has already consulted config *and* env, so an
        // unresolved source means enrichment is off. Passing undefined would instead
        // let the runner re-resolve from env and override `langfuse.enabled: false`.
        traceSource:
          options.langfuse === false
            ? false
            : (LangfuseTraceSource.fromSettings(config.langfuse) ?? false),
        // Same reasoning as traceSource above: the CLI has already consulted config
        // and env via resolveJudgeConfig, so an unresolved result means "off", not
        // "let the runner re-resolve from env only."
        judgeProvider: (() => {
          const judgeConfig = resolveJudgeConfig({ settings: config.judge });
          return judgeConfig ? new LlmJudge(judgeConfig) : false;
        })(),
        target: mergedTarget,
        requireTrace: Boolean(options.requireTrace) || config.requireTrace,
        invariants,
        defaultMaxViolationRate: config.invariants?.defaultMaxViolationRate,
      });

      await finishRun(result, {
        historyDir: options.historyDir ?? config.history.dir,
        baseline: options.baseline,
        strict: options.strict,
        json: options.json,
        junit: options.junit,
        latencyThresholdMs: options.latencyThresholdMs,
        latencyThresholdPct: options.latencyThresholdPct,
        compareConfig: config.compare,
        flakeConfig: config.flake,
        summaryLine: (result) =>
          `Run ${result.runId}: ${result.verdict} (${result.summary.passed}/${result.summary.total} passed, ${result.summary.errors} errors)`,
        skipNoun: "tool assertion",
      });
    },
  );

program
  .command("observe")
  .description("Evaluate repo-level invariants against a population of production traces.")
  .argument("<population>", "Named population from config.observe.populations")
  .option("--config <path>", "Path to a Pupil config file (default: pupil.config.yaml)")
  .option("--profile <name>", "Environment profile from pupil.config.yaml")
  .option("--history-dir <dir>", "Directory for JSON run history")
  .option("--since <since>", "Population time window start (relative, e.g. 24h, or ISO)")
  .option("--until <until>", "Population time window end (relative or ISO; default now)")
  .option("--name <name>", "Override the population's Langfuse trace name filter")
  .option(
    "--tag <tag>",
    "Add a tag filter (repeatable)",
    (value: string, previous: string[]) => [...previous, value],
    [] as string[],
  )
  .option("--user-id <userId>", "Override the population's userId filter")
  .option("--limit <limit>", "Max observation rows to fetch", (value) =>
    parsePositiveInteger(value, "limit"),
  )
  .option(
    "--require-trace",
    "Fail (instead of skip) invariants when no trace evidence is available",
    false,
  )
  .option("--system <name>", "Agent system name (e.g. support-agent)")
  .option("--environment <env>", "Deployment environment (e.g. staging, pr-123)")
  .option("--target-version <version>", "Deployed version or commit SHA")
  .option("--fixture-set <name>", "Active fixture/stub set name")
  .option(
    "--baseline",
    "Auto-compare against the stored baseline run and exit 1 on regression",
    false,
  )
  .option("--strict", "Also fail (exit 1) when the run verdict is needs_review", false)
  .option("--json", "Print machine-readable JSON output instead of human-readable lines", false)
  .option("--junit <path>", "Write a JUnit XML report to this path")
  .option(
    "--latency-threshold-ms <latencyThresholdMs>",
    "Allowed latency increase in milliseconds before flagging a regression",
    (value) => parseNonNegativeNumber(value, "latency-threshold-ms"),
  )
  .option(
    "--latency-threshold-pct <latencyThresholdPct>",
    "Allowed latency increase as a percent before flagging a regression (default: 20)",
    (value) => parseNonNegativeNumber(value, "latency-threshold-pct"),
  )
  .action(
    async (
      population: string,
      options: {
        config?: string;
        profile?: string;
        historyDir?: string;
        since?: string;
        until?: string;
        name?: string;
        tag: string[];
        userId?: string;
        limit?: number;
        requireTrace?: boolean;
        system?: string;
        environment?: string;
        targetVersion?: string;
        fixtureSet?: string;
        baseline: boolean;
        strict: boolean;
        json: boolean;
        junit?: string;
        latencyThresholdMs?: number;
        latencyThresholdPct?: number;
      },
    ) => {
      const config = await loadPupilConfig(configLoadOptions(options));
      const invariants = config.invariants?.file
        ? await loadInvariantFile(config.invariants.file)
        : [];
      if (invariants.length === 0) {
        console.error(
          "WARNING: no repo-level invariants are configured (config.invariants.file is unset), so pupil observe checked nothing.",
        );
      }

      const query = resolvePopulationQuery(config.observe?.populations ?? {}, population, {
        ...(options.since !== undefined && { since: options.since }),
        ...(options.until !== undefined && { until: options.until }),
        ...(options.name !== undefined && { name: options.name }),
        ...(options.tag.length > 0 && { tags: options.tag }),
        ...(options.userId !== undefined && { userId: options.userId }),
        ...(options.limit !== undefined && { limit: options.limit }),
      });

      const now = new Date();
      const resolvedSince = resolveTimeBound(query.since, now);
      const resolvedUntil = resolveTimeBound(query.until ?? "now", now);
      if (!(resolvedSince < resolvedUntil)) {
        throw new PupilError(
          `Population "${population}" has an invalid time window: since (${resolvedSince}) is not before until (${resolvedUntil})`,
        );
      }

      const populationSource = LangfuseTracePopulationSource.fromSettings(config.langfuse);
      if (!populationSource) {
        throw new PupilError(
          "pupil observe requires Langfuse to be configured (langfuse.host/publicKey/secretKey via pupil.config.yaml or environment)",
        );
      }
      const trajectories = await populationSource.fetch(query);

      const mergedTarget: TargetIdentity = {
        ...config.target,
        mode: "observed",
        ...(options.system ? { system: options.system } : {}),
        ...(options.environment ? { environment: options.environment } : {}),
        ...(options.targetVersion ? { version: options.targetVersion } : {}),
        ...(options.fixtureSet ? { fixtureSet: options.fixtureSet } : {}),
      };

      const result = buildObserveResult({
        populationName: population,
        query,
        trajectories,
        invariants,
        defaultMaxViolationRate: config.invariants?.defaultMaxViolationRate,
        requireTrace: Boolean(options.requireTrace) || config.requireTrace,
        target: mergedTarget,
        sourceMetadataKey: populationSource.metadataKey,
      });

      await finishRun(result, {
        historyDir: options.historyDir ?? config.history.dir,
        baseline: options.baseline,
        strict: options.strict,
        json: options.json,
        junit: options.junit,
        latencyThresholdMs: options.latencyThresholdMs,
        latencyThresholdPct: options.latencyThresholdPct,
        compareConfig: config.compare,
        flakeConfig: config.flake,
        summaryLine: (result) =>
          `Observed population "${population}": ${result.verdict} (${trajectories.length} trace${
            trajectories.length === 1 ? "" : "s"
          } evaluated)`,
        skipNoun: "invariant check",
      });
    },
  );

program
  .command("list")
  .description("List saved Pupil runs from JSON history.")
  .option("--config <path>", "Path to a Pupil config file (default: pupil.config.yaml)")
  .option("--profile <name>", "Environment profile from pupil.config.yaml")
  .option("--history-dir <dir>", "Directory for JSON run history")
  .action(async (options: { config?: string; profile?: string; historyDir?: string }) => {
    const store = new JsonRunHistoryStore({ dir: await resolveHistoryDir(options) });
    const entries = await store.listRuns();
    if (entries.length === 0) {
      console.log("No saved runs found.");
      return;
    }

    for (const entry of entries) {
      console.log(
        `${entry.runId} ${entry.verdict} ${entry.startedAt} scenarios=${entry.scenarioCount} (${formatSummary(entry.summary)})`,
      );
    }
  });

program
  .command("flaky")
  .description(
    "Show per-scenario flake rates from run history and flag scenarios for quarantine review.",
  )
  .option("--config <path>", "Path to a Pupil config file (default: pupil.config.yaml)")
  .option("--profile <name>", "Environment profile from pupil.config.yaml")
  .option("--history-dir <dir>", "Directory for JSON run history")
  .option(
    "--window <runs>",
    "Most recent same-target runs to consider (config flake.window)",
    (v) => parsePositiveInteger(v, "window"),
  )
  .option(
    "--min-outcomes <n>",
    "Fewest pass/fail outcomes before a scenario can be flaky (config flake.minOutcomes)",
    (v) => parsePositiveInteger(v, "min-outcomes"),
  )
  .option(
    "--threshold <rate>",
    "Flip rate in [0, 1] at or above which a scenario is flagged (config flake.threshold)",
    (value) => {
      const parsed = Number(value);
      if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1) {
        throw new InvalidArgumentError("threshold must be a number between 0 and 1");
      }
      return parsed;
    },
  )
  .option("--all", "List every scenario, not just those with differing outcomes", false)
  .option("--json", "Emit the flake report as JSON on stdout", false)
  .action(
    async (options: {
      config?: string;
      profile?: string;
      historyDir?: string;
      window?: number;
      minOutcomes?: number;
      threshold?: number;
      all: boolean;
      json: boolean;
    }) => {
      let flakeConfig: FlakeConfig = {};
      let historyDir = options.historyDir;
      try {
        const config = await loadPupilConfig(configLoadOptions(options));
        flakeConfig = config.flake;
        historyDir ??= config.history.dir;
      } catch (error) {
        // Same rule as the other read-only commands: an unreadable ambient config degrades.
        if (options.config !== undefined || options.profile !== undefined) throw error;
        console.error(
          `WARNING: ignoring unreadable Pupil config: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      const store = new JsonRunHistoryStore({ dir: historyDir ?? DEFAULT_HISTORY_DIR });
      const runs = [];
      for (const entry of await store.listRuns()) runs.push(await store.readRun(entry.runId));
      runs.sort((a, b) => a.startedAt.localeCompare(b.startedAt));
      const report = computeFlakeReport(runs, {
        ...flakeConfig,
        ...(options.window !== undefined && { window: options.window }),
        ...(options.minOutcomes !== undefined && { minOutcomes: options.minOutcomes }),
        ...(options.threshold !== undefined && { threshold: options.threshold }),
      });
      const shown = report.scenarios.filter((stats) => options.all || stats.flips > 0);

      if (options.json) {
        console.log(JSON.stringify({ ...report, scenarios: shown }, null, 2));
        return;
      }
      if (report.runsConsidered === 0) {
        console.log("No saved runs found.");
        return;
      }
      console.log(
        `Flake rates over the last ${report.runsConsidered} run${report.runsConsidered === 1 ? "" : "s"} (flag at >= ${Math.round(report.threshold * 1000) / 10}% over >= ${report.minOutcomes} outcomes)`,
      );
      if (shown.length === 0) console.log("No scenarios with differing outcomes.");
      for (const stats of shown) {
        console.log(`${stats.flaky ? "FLAKY " : "      "}${formatFlakeLine(stats)}`);
      }
      const review = shown.filter((stats) => stats.quarantineReview);
      if (review.length > 0) {
        console.log(
          `${review.length} scenario${review.length === 1 ? "" : "s"} flagged for quarantine review: add \`quarantine: true\` to the scenario to keep it running without gating.`,
        );
      }
    },
  );

program
  .command("report")
  .description("Print a report for one saved Pupil run.")
  .argument("<runId>", "Run id to report")
  .option("--config <path>", "Path to a Pupil config file (default: pupil.config.yaml)")
  .option("--profile <name>", "Environment profile from pupil.config.yaml")
  .option("--history-dir <dir>", "Directory for JSON run history")
  .action(
    async (runId: string, options: { config?: string; profile?: string; historyDir?: string }) => {
      const run = await new JsonRunHistoryStore({
        dir: await resolveHistoryDir(options),
      }).readRun(runId);
      console.log(`Run ${run.runId}: ${run.verdict}`);
      console.log(`Started: ${run.startedAt}`);
      console.log(`Completed: ${run.completedAt}`);
      console.log(`Summary: ${formatSummary(run.summary)}`);
      if (run.target) {
        const parts = (
          [
            ["system", run.target.system],
            ["environment", run.target.environment],
            ["version", run.target.version],
            ["mode", run.target.mode],
            ["fixtureSet", run.target.fixtureSet],
          ] as [string, string | undefined][]
        )
          .filter(([, v]) => v !== undefined)
          .map(([k, v]) => `${k}=${v}`)
          .join(" ");
        if (parts) {
          console.log(`Target: ${parts}`);
        }
      }

      for (const result of [...run.results].sort((a, b) =>
        a.scenarioId.localeCompare(b.scenarioId),
      )) {
        console.log(
          `- ${result.scenarioId}: ${result.verdict} (${result.metrics.turns ?? 0} turns, ${result.metrics.latency_ms ?? 0}ms)`,
        );
        for (const score of result.scores) {
          console.log(
            `  score ${score.name}: ${score.verdict}${score.reason ? ` - ${score.reason}` : ""}`,
          );
        }
      }
    },
  );

program
  .command("pin")
  .description(
    "Turn a recorded run or a production trace into a scenario file with assertion stubs to review.",
  )
  .argument("<id>", "Run id (from history) or trace id (from the trace backend)")
  .option("--out <file>", "Write the scenario here (default: print to stdout)")
  .option("--id <scenarioId>", "Scenario id to write (default: pinned-<source>)")
  .option("--scenario <id>", "Scenario inside the run to pin (needed when several qualify)")
  .option("--from <kind>", "Treat <id> as a run or a trace (default: a recorded run wins)")
  .option("--no-redact", "Keep secrets and PII patterns as they appear (default: redact)")
  .option("--force", "Overwrite --out if it exists", false)
  .option("--config <path>", "Path to a Pupil config file (default: pupil.config.yaml)")
  .option("--profile <name>", "Environment profile from pupil.config.yaml")
  .option("--history-dir <dir>", "Directory for JSON run history")
  .action(
    async (
      id: string,
      options: {
        out?: string;
        id?: string;
        scenario?: string;
        from?: string;
        redact: boolean;
        force: boolean;
        config?: string;
        profile?: string;
        historyDir?: string;
      },
    ) => {
      if (options.from !== undefined && options.from !== "run" && options.from !== "trace") {
        throw new PupilError("--from must be run or trace");
      }
      // Config is only needed for the history dir and the Langfuse block; an
      // unreadable ambient config must not block pinning from a recorded run.
      let config: PupilConfig | undefined;
      try {
        config = await loadPupilConfig(configLoadOptions(options));
      } catch (error) {
        if (options.config !== undefined || options.profile !== undefined) throw error;
      }
      const store = new JsonRunHistoryStore({
        dir: options.historyDir ?? config?.history.dir ?? DEFAULT_HISTORY_DIR,
      });
      const input = await resolvePinInput({
        id,
        ...(options.from !== undefined && { from: options.from as "run" | "trace" }),
        ...(options.scenario !== undefined && { scenario: options.scenario }),
        ...(options.id !== undefined && { pinnedId: options.id }),
        redact: options.redact,
        store,
        traceSource: LangfuseTraceSource.fromSettings(config?.langfuse),
      });
      const output = buildPinnedScenario(input);
      if (options.out === undefined) {
        process.stdout.write(output.yaml);
      } else {
        await mkdir(dirname(options.out), { recursive: true });
        try {
          await writeFile(options.out, output.yaml, {
            encoding: "utf-8",
            flag: options.force ? "w" : "wx",
          });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "EEXIST") {
            throw new PupilError(`${options.out} already exists; pass --force to overwrite it`);
          }
          throw error;
        }
        console.error(`Pinned ${output.id} -> ${options.out}`);
      }
      console.error(
        options.redact
          ? `Redaction (best effort, not a PII guarantee): ${formatRedactionCounts(output.redactions)}`
          : "Redaction was off: review the file for secrets and PII before committing.",
      );
      console.error(
        "The scenario asserts nothing yet and stays at needs_review: replace the TODO stubs with assertions.",
      );
    },
  );

program
  .command("baseline")
  .description("Show or set the baseline run id.")
  .argument("[runId]", "Run id to set as baseline")
  .option("--config <path>", "Path to a Pupil config file (default: pupil.config.yaml)")
  .option("--profile <name>", "Environment profile from pupil.config.yaml")
  .option("--history-dir <dir>", "Directory for JSON run history")
  .action(
    async (
      runId: string | undefined,
      options: { config?: string; profile?: string; historyDir?: string },
    ) => {
      const store = new JsonRunHistoryStore({ dir: await resolveHistoryDir(options) });
      if (runId) {
        await store.readRun(runId);
        await store.setBaseline(runId);
        console.log(`Baseline set to ${runId}`);
        return;
      }

      const baselineRunId = await store.getBaselineRunId();
      if (!baselineRunId) {
        console.log("No baseline set.");
        process.exitCode = 1;
        return;
      }
      console.log(`Baseline: ${baselineRunId}`);
    },
  );

program
  .command("score")
  .description("Apply a manual score to a saved scenario result.")
  .argument("<runId>", "Run id to update")
  .argument("<scenario>", "Scenario id to score")
  .argument("<criterion>", "Manual criterion name")
  .argument("<verdict>", "Manual verdict: pass or fail", parseManualVerdict)
  .option("--config <path>", "Path to a Pupil config file (default: pupil.config.yaml)")
  .option("--profile <name>", "Environment profile from pupil.config.yaml")
  .option("--history-dir <dir>", "Directory for JSON run history")
  .option("--note <note>", "Reviewer note for the manual score")
  .action(
    async (
      runId: string,
      scenarioId: string,
      criterion: string,
      verdict: Verdict.Pass | Verdict.Fail,
      options: { config?: string; profile?: string; historyDir?: string; note?: string },
    ) => {
      const store = new JsonRunHistoryStore({ dir: await resolveHistoryDir(options) });
      const run = await store.readRun(runId);
      const scenario = run.results.find((result) => result.scenarioId === scenarioId);
      if (!scenario) {
        throw new PupilError(`Scenario ${scenarioId} was not found in run ${runId}`);
      }

      const scoreName = `manual:${criterion}`;
      const score = scenario.scores.find((candidate) => candidate.name === scoreName);
      if (!score) {
        throw new PupilError(
          `Manual criterion ${criterion} was not found for scenario ${scenarioId}`,
        );
      }

      score.verdict = verdict;
      score.reason = options.note
        ? `Manual score: ${verdict} - ${options.note}`
        : `Manual score: ${verdict}`;
      score.value = verdict;
      // Scores are parsed from stored JSON, so metadata may be absent in older
      // or hand-edited run files even though the type marks it as required.
      const existingMetadata = score.metadata ?? {};
      const existingManual =
        typeof existingMetadata.manual === "object" && existingMetadata.manual !== null
          ? existingMetadata.manual
          : {};
      score.metadata = {
        ...existingMetadata,
        manual: {
          ...existingManual,
          criterion,
          note: options.note,
          scoredAt: new Date().toISOString(),
        },
      };

      scenario.verdict = aggregateVerdicts(scenario.scores.map((current) => current.verdict));
      run.verdict = runVerdict(run.results);
      run.summary = summarizeResults(run.results);
      await store.updateRun(run);

      console.log(
        `Updated ${runId}/${scenarioId}/${criterion}: ${verdict}. Scenario verdict: ${scenario.verdict}. Run verdict: ${run.verdict}`,
      );
    },
  );
program
  .command("compare")
  .description("Compare two stored Pupil runs for regressions.")
  .argument("<baseRunId>", "Baseline or previous run id")
  .argument("<currentRunId>", "Current run id")
  .option("--history-dir <dir>", "Directory for JSON run history")
  .option("--config <path>", "Path to a Pupil config file (default: pupil.config.yaml)")
  .option("--profile <name>", "Environment profile from pupil.config.yaml")
  .option(
    "--latency-threshold-ms <latencyThresholdMs>",
    "Allowed latency increase in milliseconds before flagging a regression",
    (value) => parseNonNegativeNumber(value, "latency-threshold-ms"),
  )
  .option(
    "--latency-threshold-pct <latencyThresholdPct>",
    "Allowed latency increase as a percent before flagging a regression (default: 20)",
    (value) => parseNonNegativeNumber(value, "latency-threshold-pct"),
  )
  .action(
    async (
      baseRunId: string,
      currentRunId: string,
      options: {
        historyDir?: string;
        config?: string;
        profile?: string;
        latencyThresholdMs?: number;
        latencyThresholdPct?: number;
      },
    ) => {
      // `compare` needs the config for its threshold block anyway, so it loads
      // once and takes the history dir from the same config rather than going
      // through resolveHistoryDir() a second time.
      const config = await loadPupilConfig(configLoadOptions(options));
      const store = new JsonRunHistoryStore({ dir: options.historyDir ?? config.history.dir });
      const [base, current] = await Promise.all([
        store.readRun(baseRunId),
        store.readRun(currentRunId),
      ]);
      const comparison = compareRuns(
        base,
        current,
        resolveCompareOptions(config.compare, {
          latencyThresholdMs: options.latencyThresholdMs,
          latencyThresholdPct: options.latencyThresholdPct,
        }),
      );

      process.stdout.write(formatRunComparison(comparison));
      const hasHardTargetMismatch = comparison.targetMismatch.some(
        (mismatch) => mismatch.severity === "hard",
      );
      if (hasHardTargetMismatch) {
        // A hard mismatch (e.g. stubbed vs. live) means the comparison isn't
        // meaningful, so it must never surface as exit code 1 (a real
        // regression) — use a distinct code so CI can tell "refused" apart
        // from "regressed".
        process.exitCode = 2;
      } else if (comparison.hasRegressions) {
        process.exitCode = 1;
      }
    },
  );
program
  .command("mock-agent")
  .description("Start an IRIS-compatible mock HTTP agent.")
  .option("-p, --port <port>", "Port to listen on", parsePort, 5050)
  .option("--host <host>", "Host to bind", "127.0.0.1")
  .option(
    "--delay-ms <delayMs>",
    "Default response delay in milliseconds",
    (value) => parseNonNegativeInteger(value, "delay-ms"),
    0,
  )
  .action(async (options: { port: number; host: string; delayMs: number }) => {
    const mock = createIrisMockAgent({
      port: options.port,
      host: options.host,
      defaultDelayMs: options.delayMs,
    });
    const address = await mock.listen();
    console.log(`IRIS mock agent listening on http://${address.host}:${address.port}`);
  });

program.exitOverride();

async function main(): Promise<void> {
  try {
    await program.parseAsync(process.argv);
  } catch (error) {
    if (error instanceof CommanderError) {
      process.exit(error.exitCode);
    }
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}

// process.argv[1] keeps whatever path invoked this script (e.g. a symlinked
// global bin), while import.meta.url is Node's fully resolved real path.
// Comparing raw strings breaks for any symlinked/linked install; resolving
// both through the filesystem first makes the comparison symlink-proof while
// still skipping this when the module is merely imported (e.g. by tests).
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void main();
}
