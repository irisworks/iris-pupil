import { randomUUID } from "node:crypto";
import { firstString, isRecord } from "../core/json.js";
import { SCHEMA_VERSION } from "../core/schemaVersion.js";
import {
  runVerdict,
  PupilError,
  type LoadedInvariant,
  type RunResult,
  type Scenario,
  type ScenarioResult,
  type SeedStrategy,
  type TargetIdentity,
  type ToolCall,
  type Trajectory,
  type TurnRecord,
  Verdict,
} from "../core/types.js";
import {
  createIrisHttpPreset,
  createOpenAiChatPreset,
  createOpenAiResponsesPreset,
  OPENAI_CHAT_PRESET,
  OPENAI_RESPONSES_PRESET,
  IRIS_HTTP_PRESET,
  RestDriver,
  RestDriverError,
  type RestConversation,
  type RestDriverConfig,
  type RestDriverConfigOverrides,
  type RestDriverResponse,
  type SeedHistoryEntry,
} from "../driver/index.js";
import {
  aggregateScores,
  evaluateAssertions,
  evaluateJudge,
  evaluateManualScoring,
  evaluateThresholds,
} from "../eval/index.js";
import { evaluateInvariants } from "../eval/invariants.js";
import { LangfuseTraceSource } from "../langfuse/index.js";
import { applyTraceRequirement } from "../eval/toolAssertions.js";
import { LlmJudge } from "../judge/llmJudge.js";
import { resolveJudgeConfig } from "../judge/config.js";
import type { JudgeProvider } from "../judge/types.js";
import { generateSpanId, generateTraceId, formatTraceparent } from "../trace/traceparent.js";
import { aggregateRepeats, describeSummary, resolvePassRate, resolveRepeat } from "./repeat.js";
import {
  assertSeedCapability,
  filterSeedPhaseToolCalls,
  runSeedPhase,
  SeedPhaseError,
} from "./seed.js";
import {
  applyTraceEnrichment,
  NO_CORRELATION_KEY_REASON,
  summarizeTraceRun,
  type TraceSource,
  type TraceLookupResult,
} from "../trace/index.js";

export interface RunnerDriver {
  createConversation(
    context?: Record<string, string | number | boolean | null | undefined>,
  ): Promise<RestConversation>;
  send(
    conversation: RestConversation,
    message: string,
    requestContext?: { traceparent?: string },
  ): Promise<RestDriverResponse>;
  closeConversation(conversation: RestConversation): Promise<void>;
  supportsSeedStrategy?(strategy: SeedStrategy): boolean;
  fork?(conversation: RestConversation): Promise<RestConversation>;
  inject?(
    history: readonly SeedHistoryEntry[],
    context?: Record<string, string | number | boolean | null | undefined>,
  ): Promise<RestConversation>;
  dispose?(): void;
}

export interface RunnerProgressEvent {
  type:
    | "scenario:start"
    | "scenario:retry"
    | "scenario:repeat"
    | "scenario:pass"
    | "scenario:skip"
    | "scenario:needs_review"
    | "scenario:fail"
    | "scenario:error";
  scenarioId: string;
  attempt: number;
  maxAttempts: number;
  message?: string;
}

export interface RunScenarioOptions {
  runId?: string;
  timeoutMs?: number;
  /**
   * Re-runs of a single repetition after an INFRASTRUCTURE error only (transport
   * failure, timeout, HTTP 408/429/5xx). An assertion or threshold failure is
   * never retried: it is a result, and `repeat`/`passRate` is how to tolerate
   * nondeterminism. A repetition whose retries run out is an error repetition.
   */
  retries?: number;
  /**
   * Repetitions per scenario, each a fresh conversation; overrides the scenario's
   * own `repeat:`. The scenario verdict then comes from its `passRate`.
   */
  repeat?: number;
  /** Project-wide defaults (e.g. from pupil.config.yaml); overridden by the scenario's own driver.config. */
  projectDriverConfig?: Record<string, unknown>;
  /** Most-specific overrides (e.g. CLI flags); win over both the scenario and project defaults. */
  driverConfig?: Record<string, unknown>;
  driverFactory?: (scenario: Scenario, context: RunnerDriverContext) => RunnerDriver;
  progress?: (event: RunnerProgressEvent) => void;
  /**
   * Trace backend used to enrich results with observability evidence.
   *
   * Omitted: falls back to Langfuse configured from the environment, matching the
   * behaviour callers had before enrichment moved behind `TraceSource`. The fallback
   * yields nothing when Langfuse is unconfigured, so it is inert by default.
   * `false`: no enrichment at all.
   * A `TraceSource`: that backend is used and no fallback is consulted.
   */
  traceSource?: TraceSource | false;
  /**
   * LLM-as-judge backend used to score `expect.judge` blocks.
   *
   * Omitted: falls back to an `LlmJudge` built from `judge.baseUrl`/env config, matching
   * the `traceSource` fallback pattern. Resolves to a skip when nothing is configured.
   * `false`: judge scoring is disabled outright (always skips).
   * A `JudgeProvider`: that provider is used and no fallback is consulted.
   */
  judgeProvider?: JudgeProvider | false;
  /**
   * When true, tool assertions that skipped for missing trace evidence are
   * escalated to failures. Default false, so a trace backend outage cannot
   * block a pipeline that did not ask for that.
   */
  requireTrace?: boolean;
  /**
   * Repo-level policy invariants, loaded once by the caller (loadInvariantFile
   * does file IO) and composed with the scenario's own `invariants:` block as
   * a pure union -- neither layer can suppress the other. See
   * docs/superpowers/specs/2026-08-21-invariants-design.md.
   */
  invariants?: LoadedInvariant[];
  /** From config.invariants.defaultMaxViolationRate; used only when a check sets no maxViolationRate of its own. */
  defaultMaxViolationRate?: number;
}

export interface RunScenariosOptions extends RunScenarioOptions {
  concurrency?: number;
  metadata?: Record<string, unknown>;
  target?: TargetIdentity;
}

export interface RunnerDriverContext {
  runId: string;
  scenarioId: string;
  /** 1-based infrastructure-retry attempt within the current repetition. */
  attempt: number;
  /** 1-based repetition number; present only when the scenario repeats (more than once). */
  repetition?: number;
  /** Total repetitions for this scenario; present only when it repeats. */
  repetitions?: number;
  config: Record<string, unknown>;
}

interface ScenarioAttemptResult {
  turns: TurnRecord[];
  sessionId?: string;
  seedCompletedAt?: string;
}

class ScenarioAttemptError extends Error {
  constructor(
    readonly cause: unknown,
    readonly turns: TurnRecord[],
    readonly sessionId?: string,
  ) {
    super(errorMessage(cause));
    this.name = "ScenarioAttemptError";
  }
}

const DEFAULT_SCENARIO_TIMEOUT_MS = 30_000;

function repetitionThreadTs(base: string, repetition: number | undefined): string {
  return repetition === undefined ? base : `${base}:rep${repetition}`;
}

function now(): string {
  return new Date().toISOString();
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function extractCorrelationKey(result: ScenarioResult): string | undefined {
  const fromMetadata = isRecord(result.metadata) ? result.metadata.sessionId : undefined;
  if (typeof fromMetadata === "string" && fromMetadata.length > 0) return fromMetadata;
  for (const turn of result.turns) {
    const raw = turn.response?.raw;
    if (!isRecord(raw)) continue;
    const id = firstString(raw.sessionId, raw.session_id, raw.id);
    if (id) return id;
  }
  return undefined;
}

/**
 * `false` disables enrichment; an explicit source is used as given. Omitting the
 * option falls back to environment-configured Langfuse, which is what callers got
 * before enrichment moved behind `TraceSource`. The fallback is the only place core
 * names a concrete backend, and it resolves to undefined when Langfuse is unset.
 */
function resolveTraceSource(option: TraceSource | false | undefined): TraceSource | undefined {
  if (option === false) return undefined;
  return option ?? LangfuseTraceSource.fromSettings();
}

/**
 * `false` disables the judge entirely; an explicit provider is used as given. Omitting
 * the option falls back to an `LlmJudge` built from `judge.baseUrl`/env, resolving to
 * undefined (and therefore a skip) when nothing is configured.
 */
function resolveJudgeProvider(
  option: JudgeProvider | false | undefined,
): JudgeProvider | undefined {
  if (option === false) return undefined;
  if (option) return option;
  const config = resolveJudgeConfig();
  return config ? new LlmJudge(config) : undefined;
}

/**
 * Best-effort: a lookup failure is recorded in metadata and never reaches the verdict.
 * `startedAt` lets a backend discount scenario runtime from any ingestion-delay wait.
 */
async function enrichWithTraceSource(
  result: ScenarioResult,
  source: TraceSource,
  startedAt: number,
  traceId?: string,
): Promise<readonly ToolCall[] | undefined> {
  const key = extractCorrelationKey(result);
  let lookup: TraceLookupResult;

  if (key === undefined) {
    lookup = { status: "missing", reason: NO_CORRELATION_KEY_REASON };
  } else {
    try {
      const record = await source.resolve(key, { startedAt, traceId });
      lookup = record ? { status: "found", record } : { status: "missing" };
    } catch (error) {
      lookup = { status: "error", reason: error instanceof Error ? error.message : String(error) };
    }
  }

  applyTraceEnrichment(result, key, lookup, source.metadataKey);
  // Returned directly rather than re-read from metadata: metadata keeps names
  // only for compact history, while evaluators need full args and ordering.
  return lookup.status === "found" ? lookup.record.toolCalls : undefined;
}

function stringOption(value: unknown, name: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value === "string" && value.length > 0) return value;
  throw new PupilError(`${name} must be a non-empty string`);
}

function numberOption(value: unknown, name: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  throw new PupilError(`${name} must be a number`);
}

function mergedDriverConfig(
  scenario: Scenario,
  projectConfig: Record<string, unknown> | undefined,
  overrides: Record<string, unknown> | undefined,
): Record<string, unknown> {
  return { ...(projectConfig ?? {}), ...scenario.driver.config, ...(overrides ?? {}) };
}

export function createDriverForScenario(
  scenario: Scenario,
  context: RunnerDriverContext,
): RunnerDriver {
  if (scenario.driver.type !== "rest") {
    throw new PupilError(`Unsupported driver type: ${scenario.driver.type}`);
  }

  const preset = scenario.driver.preset;
  if (
    preset === IRIS_HTTP_PRESET ||
    preset === OPENAI_CHAT_PRESET ||
    preset === OPENAI_RESPONSES_PRESET
  ) {
    const baseUrl = stringOption(context.config.baseUrl, "driver.config.baseUrl");
    if (!baseUrl) {
      throw new PupilError(`${preset} scenarios require driver.config.baseUrl`);
    }

    const directOverrides: RestDriverConfigOverrides = {};
    const timeoutMs = numberOption(context.config.timeoutMs, "driver.config.timeoutMs");
    const retries = numberOption(context.config.retries, "driver.config.retries");
    if (timeoutMs !== undefined) directOverrides.timeoutMs = timeoutMs;
    if (retries !== undefined) directOverrides.retries = retries;
    if (isRecord(context.config.headers))
      directOverrides.headers = context.config.headers as Record<string, string>;
    if (Array.isArray(context.config.retryStatusCodes)) {
      directOverrides.retryStatusCodes = context.config.retryStatusCodes as number[];
    }
    const overrides = {
      ...directOverrides,
      ...(isRecord(context.config.overrides) ? context.config.overrides : {}),
    };
    const bearerToken = stringOption(context.config.bearerToken, "driver.config.bearerToken");

    if (preset === IRIS_HTTP_PRESET) {
      return new RestDriver(
        createIrisHttpPreset({
          baseUrl,
          bearerToken,
          originChannel: stringOption(context.config.originChannel, "driver.config.originChannel"),
          originThreadTs: stringOption(
            context.config.originThreadTs,
            "driver.config.originThreadTs",
          ),
          overrides,
        }),
      );
    }

    const openAiOptions = {
      baseUrl,
      bearerToken,
      model: stringOption(context.config.model, "driver.config.model"),
      systemPrompt: stringOption(context.config.systemPrompt, "driver.config.systemPrompt"),
      apiKeyEnv: stringOption(context.config.apiKeyEnv, "driver.config.apiKeyEnv"),
      overrides,
    };
    return new RestDriver(
      preset === OPENAI_CHAT_PRESET
        ? createOpenAiChatPreset(openAiOptions)
        : createOpenAiResponsesPreset(openAiOptions),
    );
  }

  if (scenario.driver.preset !== undefined) {
    throw new PupilError(`Unsupported driver preset: ${scenario.driver.preset}`);
  }

  return new RestDriver(context.config as unknown as RestDriverConfig);
}

function isRetryableRunnerError(error: unknown): boolean {
  const actual = error instanceof ScenarioAttemptError ? error.cause : error;
  if (actual instanceof RestDriverError) {
    return actual.status === 408 || actual.status === 429 || actual.status >= 500;
  }
  if (actual instanceof PupilError && /timed out/i.test(actual.message)) {
    return true;
  }
  return actual instanceof TypeError;
}

export function createDrivenTrajectory({
  turns,
  metrics = {},
  metadata = {},
  currentStepIndex,
  snapshot,
  toolCalls,
}: {
  turns: readonly TurnRecord[];
  metrics?: Record<string, number>;
  metadata?: Record<string, unknown>;
  currentStepIndex?: number;
  snapshot?: ScenarioResult;
  toolCalls?: readonly ToolCall[];
}): Trajectory {
  const finalResponse = turns.at(-1)?.response;
  return {
    source: "driven",
    steps: turns.map((turn) => ({
      index: turn.index,
      input: { role: "user", content: turn.user },
      ...(turn.response !== undefined && {
        output: { role: "assistant" as const, content: turn.response.text, raw: turn.response.raw },
      }),
      startedAt: turn.startedAt,
      completedAt: turn.completedAt,
      latencyMs: turn.latencyMs,
      error: turn.error,
      // Live reference: per-turn scores are assigned after this trajectory is
      // built, and `turn.assertions` targets read them through here.
      metadata: { assertions: turn.assertions, ...(turn.isSeed && { isSeed: true }) },
    })),
    ...(currentStepIndex !== undefined && { currentStepIndex }),
    ...(finalResponse !== undefined && { finalResponse }),
    metrics,
    metadata,
    ...(toolCalls !== undefined && { toolCalls }),
    ...(snapshot !== undefined && { snapshot }),
  };
}

export function progressEventTypeForVerdict(verdict: Verdict): RunnerProgressEvent["type"] {
  switch (verdict) {
    case Verdict.Pass:
      return "scenario:pass";
    case Verdict.Skip:
      return "scenario:skip";
    case Verdict.NeedsReview:
      return "scenario:needs_review";
    case Verdict.Error:
      return "scenario:error";
    default:
      return "scenario:fail";
  }
}

function createErrorResult(
  scenario: Scenario,
  startedAt: string,
  turns: TurnRecord[],
  error: unknown,
  retries: number,
  sessionId?: string,
): ScenarioResult {
  const completedAt = now();
  return {
    scenarioId: scenario.id,
    scenarioName: scenario.name,
    verdict: Verdict.Error,
    scores: [
      {
        name: "execution",
        verdict: Verdict.Error,
        reason: errorMessage(error),
        metadata: {},
      },
    ],
    turns,
    startedAt,
    completedAt,
    metrics: {
      turns: turns.filter((turn) => !turn.isSeed).length,
      latency_ms: Date.parse(completedAt) - Date.parse(startedAt),
      retries,
    },
    ...(sessionId !== undefined && sessionId.length > 0 && { metadata: { sessionId } }),
    ...(scenario.sourceFile !== undefined && { sourceFile: scenario.sourceFile }),
  };
}

async function executeAttempt(
  scenario: Scenario,
  driver: RunnerDriver,
  context: RunnerDriverContext,
  timeoutMs: number,
  traceId: string,
): Promise<ScenarioAttemptResult> {
  assertSeedCapability(scenario, driver);

  const turns: TurnRecord[] = [];
  let conversation: RestConversation | undefined;
  let sourceConversation: RestConversation | undefined;
  const timeout = setTimeout(() => driver.dispose?.(), timeoutMs);

  try {
    const createContext = {
      runId: context.runId,
      scenarioId: scenario.id,
      attempt: context.attempt,
      // Repetitions must not share a thread, or "fresh conversation" would be a lie
      // against agents (IRIS) that key conversation state on originThreadTs.
      originThreadTs: repetitionThreadTs(
        stringOption(context.config.originThreadTs, "driver.config.originThreadTs") ??
          `${context.runId}:${scenario.id}`,
        context.repetition,
      ),
    };

    let seedResult;
    try {
      seedResult = await runSeedPhase(scenario, driver, createContext);
    } catch (error) {
      if (error instanceof SeedPhaseError) {
        conversation = error.conversation;
        turns.push(...error.turns);
        throw new ScenarioAttemptError(error.cause, turns, conversation?.id);
      }
      throw error;
    }

    conversation = seedResult.conversation;
    sourceConversation = seedResult.sourceConversation;
    turns.push(...seedResult.turns);

    for (const [offset, turn] of scenario.turns.entries()) {
      const index = seedResult.turns.length + offset;
      const startedAt = now();
      const record: TurnRecord = {
        index,
        user: turn.user,
        startedAt,
        assertions: [],
      };
      turns.push(record);

      try {
        const response = await driver.send(conversation, turn.user, {
          traceparent: formatTraceparent(traceId, generateSpanId()),
        });
        const completedAt = now();
        record.completedAt = completedAt;
        record.latencyMs = Date.parse(completedAt) - Date.parse(startedAt);
        record.response = { text: response.text, raw: response.raw };
        record.assertions = evaluateAssertions(
          turn.expect,
          // No metrics here: they are only complete once every turn has run, and
          // a partial `turns` count would read as the scenario total.
          createDrivenTrajectory({ turns, currentStepIndex: index }),
        );
      } catch (error) {
        record.error = errorMessage(error);
        record.completedAt = now();
        record.latencyMs = Date.parse(record.completedAt) - Date.parse(startedAt);
        throw new ScenarioAttemptError(error, turns, conversation?.id);
      }
    }

    return { turns, sessionId: conversation.id, seedCompletedAt: seedResult.seedCompletedAt };
  } catch (error) {
    if (error instanceof ScenarioAttemptError) throw error;
    throw new ScenarioAttemptError(error, turns, conversation?.id);
  } finally {
    clearTimeout(timeout);
    if (sourceConversation && sourceConversation.id !== conversation?.id) {
      try {
        await driver.closeConversation(sourceConversation);
      } catch {
        // Best-effort cleanup of the pre-fork session; failures here are not the scenario's failure.
      }
    }
    if (conversation) {
      try {
        await driver.closeConversation(conversation);
      } catch {
        // Preserve the original scenario failure; close failures are cleanup-only here.
      }
    }
    driver.dispose?.();
  }
}

interface RepetitionInfo {
  index: number;
  total: number;
}

/**
 * One repetition: a fresh conversation, infrastructure retries, scoring. When
 * `repetition` is set the start/final progress events are left to the caller.
 */
async function runScenarioOnce(
  scenario: Scenario,
  options: RunScenarioOptions,
  repetition?: RepetitionInfo,
): Promise<ScenarioResult> {
  const runId = options.runId ?? randomUUID();
  const startedAtMs = Date.now();
  const startedAt = new Date(startedAtMs).toISOString();
  const traceSource = resolveTraceSource(options.traceSource);
  const judgeProvider = resolveJudgeProvider(options.judgeProvider);
  const maxAttempts = (options.retries ?? 0) + 1;
  const timeoutMs =
    options.timeoutMs ??
    numberOption(scenario.driver.config.timeoutMs, "driver.config.timeoutMs") ??
    DEFAULT_SCENARIO_TIMEOUT_MS;
  let lastError: unknown;
  let lastTurns: TurnRecord[] = [];
  let lastSessionId: string | undefined;
  let lastTraceId: string | undefined;
  let attemptsUsed = 0;
  let lastAttemptStartedAtMs = startedAtMs;

  if (!repetition) {
    options.progress?.({
      type: "scenario:start",
      scenarioId: scenario.id,
      attempt: 1,
      maxAttempts,
    });
  }

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    attemptsUsed = attempt;
    const attemptStartedAtMs = Date.now();
    lastAttemptStartedAtMs = attemptStartedAtMs;
    const traceId = generateTraceId();
    lastTraceId = traceId;
    const config = mergedDriverConfig(scenario, options.projectDriverConfig, options.driverConfig);
    const context: RunnerDriverContext = {
      runId,
      scenarioId: scenario.id,
      attempt,
      ...(repetition && { repetition: repetition.index, repetitions: repetition.total }),
      config,
    };
    const driver =
      options.driverFactory?.(scenario, context) ?? createDriverForScenario(scenario, context);

    try {
      const attemptResult = await executeAttempt(scenario, driver, context, timeoutMs, traceId);
      const turns = attemptResult.turns;
      const completedAt = now();
      const baseResult: ScenarioResult = {
        scenarioId: scenario.id,
        scenarioName: scenario.name,
        verdict: Verdict.Pass,
        scores: [],
        turns,
        startedAt,
        completedAt,
        metrics: {
          turns: turns.filter((turn) => !turn.isSeed).length,
          latency_ms: Date.parse(completedAt) - Date.parse(startedAt),
          retries: attempt - 1,
        },
        ...(attemptResult.sessionId !== undefined &&
          attemptResult.sessionId.length > 0 && {
            metadata: { sessionId: attemptResult.sessionId },
          }),
        ...(scenario.sourceFile !== undefined && { sourceFile: scenario.sourceFile }),
      };
      // Enrich before scoring so cost/token thresholds see the trace metrics.
      let toolCalls: readonly ToolCall[] | undefined;
      if (traceSource) {
        toolCalls = await enrichWithTraceSource(
          baseResult,
          traceSource,
          attemptStartedAtMs,
          traceId,
        );
        toolCalls = filterSeedPhaseToolCalls(toolCalls, attemptResult.seedCompletedAt);
        if (toolCalls !== undefined) {
          baseResult.metrics.tool_calls = new Set(toolCalls.map((call) => call.name)).size;
          baseResult.metrics.tool_invocations = toolCalls.length;
        }
      }
      const trajectory = createDrivenTrajectory({
        turns,
        metrics: baseResult.metrics,
        metadata: baseResult.metadata ?? {},
        snapshot: baseResult,
        toolCalls,
      });
      const scenarioScores = evaluateAssertions(scenario.expect.assertions, trajectory);
      const thresholdScores = evaluateThresholds(scenario.expect.thresholds, trajectory);
      const manualScores = evaluateManualScoring(scenario.expect.manual);
      const judgeScores = await evaluateJudge(scenario.expect.judge, trajectory, judgeProvider);
      const composedInvariants: LoadedInvariant[] = [
        ...(options.invariants ?? []),
        ...(scenario.invariants ?? []).map((check) => ({ check, source: "scenario" as const })),
      ];
      const invariantScores = evaluateInvariants(composedInvariants, [trajectory], {
        defaultMaxViolationRate: options.defaultMaxViolationRate,
      });
      const turnScores = turns.flatMap((turn) => turn.assertions);
      const scores = applyTraceRequirement(
        [
          ...turnScores,
          ...scenarioScores,
          ...thresholdScores,
          ...manualScores,
          ...judgeScores,
          ...invariantScores,
        ],
        options.requireTrace ?? false,
      );
      const verdict = aggregateScores(scores);
      const result: ScenarioResult = { ...baseResult, verdict, scores };
      if (!repetition) {
        options.progress?.({
          type: progressEventTypeForVerdict(verdict),
          scenarioId: scenario.id,
          attempt,
          maxAttempts,
        });
      }
      return result;
    } catch (error) {
      lastError = error instanceof ScenarioAttemptError ? error.cause : error;
      lastTurns = error instanceof ScenarioAttemptError ? error.turns : [];
      lastSessionId = error instanceof ScenarioAttemptError ? error.sessionId : undefined;
      if (attempt < maxAttempts && isRetryableRunnerError(error)) {
        options.progress?.({
          type: "scenario:retry",
          scenarioId: scenario.id,
          attempt: attempt + 1,
          maxAttempts,
          message: errorMessage(lastError),
        });
        continue;
      }
      break;
    }
  }

  const result = createErrorResult(
    scenario,
    startedAt,
    lastTurns,
    lastError,
    attemptsUsed - 1,
    lastSessionId,
  );
  // Failed scenarios are exactly where a trace URL is most useful.
  if (traceSource) {
    await enrichWithTraceSource(result, traceSource, lastAttemptStartedAtMs, lastTraceId);
  }
  if (!repetition) {
    options.progress?.({
      type: "scenario:error",
      scenarioId: scenario.id,
      attempt: attemptsUsed,
      maxAttempts,
      message: errorMessage(lastError),
    });
  }
  return result;
}

/**
 * Run a scenario once, or `repeat` times (CLI `--repeat` over the scenario's
 * `repeat:`) each in a fresh conversation. A single run returns exactly what it
 * always did. With repeats, the verdict comes from the pass rate against the
 * scenario's `passRate` (default 1: every run must pass), and every repetition
 * is recorded in `attempts`.
 */
export async function runScenario(
  scenario: Scenario,
  options: RunScenarioOptions = {},
): Promise<ScenarioResult> {
  const result = await runScenarioRepeated(scenario, options);
  // The real verdict is kept so a quarantined scenario still reports honestly;
  // the flag is what keeps it out of the gate (see gatingVerdicts).
  return scenario.quarantine === true ? { ...result, quarantined: true } : result;
}

async function runScenarioRepeated(
  scenario: Scenario,
  options: RunScenarioOptions,
): Promise<ScenarioResult> {
  const repeat = resolveRepeat(options.repeat, scenario.repeat);
  if (repeat === 1) {
    if (scenario.passRate !== undefined) {
      process.stderr.write(
        `warning: scenario ${scenario.id} sets passRate but runs once (repeat is 1); passRate is ignored. Set repeat: N or pass --repeat N.\n`,
      );
    }
    return runScenarioOnce(scenario, options);
  }

  const requiredPassRate = resolvePassRate(scenario.passRate);
  const runId = options.runId ?? randomUUID();
  const repeatOptions = { ...options, runId };
  options.progress?.({
    type: "scenario:start",
    scenarioId: scenario.id,
    attempt: 1,
    maxAttempts: repeat,
  });

  const results: ScenarioResult[] = [];
  for (let index = 1; index <= repeat; index += 1) {
    const result = await runScenarioOnce(scenario, repeatOptions, { index, total: repeat });
    results.push(result);
    options.progress?.({
      type: "scenario:repeat",
      scenarioId: scenario.id,
      attempt: index,
      maxAttempts: repeat,
      message: result.verdict,
    });
  }

  const aggregate = aggregateRepeats(results, requiredPassRate);
  options.progress?.({
    type: progressEventTypeForVerdict(aggregate.verdict),
    scenarioId: scenario.id,
    attempt: repeat,
    maxAttempts: repeat,
    message: describeSummary(aggregate.repeat!),
  });
  return aggregate;
}

export function summarizeResults(results: ScenarioResult[]): RunResult["summary"] {
  const gating = results.filter((result) => !result.quarantined);
  const quarantined = results.length - gating.length;
  return {
    total: results.length,
    passed: gating.filter((result) => result.verdict === Verdict.Pass).length,
    failed: gating.filter((result) => result.verdict === Verdict.Fail).length,
    needsReview: gating.filter((result) => result.verdict === Verdict.NeedsReview).length,
    errors: gating.filter((result) => result.verdict === Verdict.Error).length,
    ...(quarantined > 0 && { quarantined }),
  };
}

export async function runScenarios(
  scenarios: Scenario[],
  options: RunScenariosOptions = {},
): Promise<RunResult> {
  const runId = options.runId ?? randomUUID();
  const startedAt = now();
  const concurrency = options.concurrency ?? 1;
  if (!Number.isInteger(concurrency) || concurrency < 1) {
    throw new PupilError("runner concurrency must be a positive integer");
  }

  // Resolved once so every scenario shares one instance and the roll-up below
  // uses the same metadataKey the scenarios were written with.
  const traceSource = resolveTraceSource(options.traceSource);

  const results = new Array<ScenarioResult>(scenarios.length);
  let cursor = 0;

  async function worker(): Promise<void> {
    while (cursor < scenarios.length) {
      const index = cursor;
      cursor += 1;
      results[index] = await runScenario(scenarios[index], {
        ...options,
        runId,
        traceSource: traceSource ?? false,
      });
    }
  }

  await Promise.all(
    Array.from({ length: Math.min(concurrency, scenarios.length) }, () => worker()),
  );

  const completedAt = now();
  const run: RunResult = {
    schemaVersion: SCHEMA_VERSION,
    runId,
    verdict: runVerdict(results),
    results,
    startedAt,
    completedAt,
    summary: summarizeResults(results),
    metadata: options.metadata ?? {},
    ...(options.target !== undefined && { target: options.target }),
  };

  // Scenarios are enriched as they finish; this only rolls the statuses up.
  if (traceSource) return summarizeTraceRun(run, traceSource.metadataKey);
  return run;
}
