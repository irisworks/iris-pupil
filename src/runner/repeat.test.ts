import { describe, expect, it } from "vitest";
import { normalizeScenario } from "../scenario/index.js";
import {
  RestDriverError,
  type RestConversation,
  type RestDriverResponse,
} from "../driver/index.js";
import { Verdict, type Scenario } from "../core/types.js";
import {
  runScenario,
  runScenarios,
  type RunnerDriver,
  type RunnerDriverContext,
  type RunnerProgressEvent,
} from "./index.js";
import { percentile, repeatVerdict, summarizeAttempts } from "./repeat.js";
import { buildRunJson, formatJUnitXml, buildStepSummaryMarkdown } from "../cli/reporting.js";

function scenario(overrides: Partial<Scenario> = {}): Scenario {
  return {
    id: "repeat-basic",
    name: "Repeat basic",
    tags: [],
    metadata: {},
    driver: { type: "rest", preset: "iris-http", config: {} },
    turns: [
      {
        user: "hello",
        expect: [{ type: "contains", target: "response.text", value: "ok", caseSensitive: false }],
      },
    ],
    expect: { assertions: [], thresholds: [] },
    invariants: [],
    ...overrides,
  };
}

/** Driver whose reply (or error) for repetition N is `script[N - 1]`. */
function scripted(script: Array<string | Error>, contexts: RunnerDriverContext[] = []) {
  return (_scenario: Scenario, context: RunnerDriverContext): RunnerDriver => {
    contexts.push(context);
    const step = script[(context.repetition ?? 1) - 1]!;
    const created: string[] = [];
    return {
      async createConversation(createContext): Promise<RestConversation> {
        const id = `conv-${context.repetition ?? 1}-${context.attempt}`;
        created.push(String(createContext?.originThreadTs));
        return { id, raw: { originThreadTs: createContext?.originThreadTs } };
      },
      async send(): Promise<RestDriverResponse> {
        if (step instanceof Error) throw step;
        return { text: step, raw: {} };
      },
      async closeConversation() {},
    };
  };
}

const OK = "ok";
const BAD = "nope";

async function run(script: Array<string | Error>, sc: Partial<Scenario>, extra = {}) {
  return runScenario(scenario(sc), {
    driverFactory: scripted(script),
    traceSource: false,
    judgeProvider: false,
    ...extra,
  });
}

describe("repeat and pass-rate gating", () => {
  it("passes a 4-of-5 scenario at passRate 0.8", async () => {
    const result = await run([OK, OK, BAD, OK, OK], { repeat: 5, passRate: 0.8 });
    expect(result.verdict).toBe(Verdict.Pass);
    expect(result.repeat).toMatchObject({
      runs: 5,
      passed: 4,
      passRate: 0.8,
      requiredPassRate: 0.8,
    });
    expect(result.attempts?.map((attempt) => attempt.verdict)).toEqual([
      Verdict.Pass,
      Verdict.Pass,
      Verdict.Fail,
      Verdict.Pass,
      Verdict.Pass,
    ]);
    expect(result.attempts?.[2]?.reason).toBeDefined();
    // The flaky pass is not painted red: scores come from a passing run.
    expect(result.scores.find((score) => score.name === "repeat:pass_rate")?.verdict).toBe(
      Verdict.Pass,
    );
  });

  it("fails a 3-of-5 scenario at passRate 0.8", async () => {
    const result = await run([OK, BAD, BAD, OK, OK], { repeat: 5, passRate: 0.8 });
    expect(result.verdict).toBe(Verdict.Fail);
    expect(result.repeat).toMatchObject({ runs: 5, passed: 3, passRate: 0.6 });
    expect(result.scores.at(-1)).toMatchObject({ name: "repeat:pass_rate", verdict: Verdict.Fail });
  });

  it("defaults passRate to 1: every repetition must pass", async () => {
    const result = await run([OK, OK, BAD], { repeat: 3 });
    expect(result.verdict).toBe(Verdict.Fail);
    expect(result.repeat?.requiredPassRate).toBe(1);
  });

  it("lets the CLI repeat override the scenario's repeat", async () => {
    const result = await run([OK, OK], { repeat: 5 }, { repeat: 2 });
    expect(result.repeat?.runs).toBe(2);
  });

  it("leaves a single run exactly as before: no attempts, no repeat summary", async () => {
    const result = await run([OK], {});
    expect(result.verdict).toBe(Verdict.Pass);
    expect(result.attempts).toBeUndefined();
    expect(result.repeat).toBeUndefined();
  });

  it("runs every repetition in a fresh conversation with its own thread", async () => {
    const contexts: RunnerDriverContext[] = [];
    const threads: string[] = [];
    const factory = scripted([OK, OK, OK], contexts);
    await runScenario(scenario({ repeat: 3 }), {
      runId: "run-1",
      traceSource: false,
      judgeProvider: false,
      driverFactory: (sc, context) => {
        const driver = factory(sc, context);
        const create = driver.createConversation.bind(driver);
        driver.createConversation = async (createContext) => {
          threads.push(String(createContext?.originThreadTs));
          return create(createContext);
        };
        return driver;
      },
    });
    expect(contexts.map((context) => context.repetition)).toEqual([1, 2, 3]);
    expect(new Set(threads).size).toBe(3);
  });

  it("records per-attempt cost and tokens and aggregates percentiles", async () => {
    const costs = [0.1, 0.2, 0.3, 0.4, 0.5];
    let call = 0;
    const result = await runScenario(scenario({ repeat: 5 }), {
      driverFactory: scripted([OK, OK, OK, OK, OK]),
      judgeProvider: false,
      traceSource: {
        metadataKey: "langfuse",
        async resolve() {
          const costUsd = costs[call]!;
          call += 1;
          return { costUsd, totalTokens: call * 10, toolCalls: [] };
        },
      } as never,
    });
    expect(result.attempts?.map((attempt) => attempt.costUsd)).toEqual(costs);
    expect(result.attempts?.map((attempt) => attempt.totalTokens)).toEqual([10, 20, 30, 40, 50]);
    expect(result.repeat?.costUsd).toEqual({ p50: 0.3, p95: 0.5 });
    expect(result.repeat?.totalCostUsd).toBeCloseTo(1.5);
    expect(result.metrics.cost_usd).toBe(0.3);
  });

  it("keeps retries for infrastructure errors: assertion failures are never retried", async () => {
    const result = await run([BAD, BAD], { repeat: 2, passRate: 0.5 }, { retries: 3 });
    expect(result.attempts?.map((attempt) => attempt.infraRetries)).toEqual([0, 0]);
  });

  it("retries an infrastructure error inside one repetition without costing a repetition", async () => {
    const events: RunnerProgressEvent[] = [];
    let sends = 0;
    const result = await runScenario(scenario({ repeat: 2 }), {
      retries: 1,
      traceSource: false,
      judgeProvider: false,
      progress: (event) => events.push(event),
      driverFactory: (_scenario, context) => ({
        async createConversation() {
          return { id: `c-${context.repetition}-${context.attempt}`, raw: {} };
        },
        async send() {
          sends += 1;
          // First send of repetition 1 hits a 503, then everything succeeds.
          if (sends === 1) throw new RestDriverError(503, "down");
          return { text: OK, raw: {} };
        },
        async closeConversation() {},
      }),
    });
    expect(result.verdict).toBe(Verdict.Pass);
    expect(result.repeat?.runs).toBe(2);
    expect(result.attempts?.map((attempt) => attempt.infraRetries)).toEqual([1, 0]);
    expect(events.filter((event) => event.type === "scenario:retry")).toHaveLength(1);
    expect(events.filter((event) => event.type === "scenario:repeat")).toHaveLength(2);
    expect(events.filter((event) => event.type === "scenario:start")).toHaveLength(1);
    expect(events.at(-1)?.type).toBe("scenario:pass");
  });

  it("counts a repetition whose infra retries ran out as not passed", async () => {
    const result = await run([OK, new RestDriverError(503, "down"), OK, OK, OK], {
      repeat: 5,
      passRate: 0.8,
    });
    expect(result.attempts?.[1]?.verdict).toBe(Verdict.Error);
    expect(result.verdict).toBe(Verdict.Pass);
  });

  it("is an error verdict only when every non-passing repetition errored", async () => {
    const allErrors = await run([new RestDriverError(503, "x"), new RestDriverError(503, "x")], {
      repeat: 2,
    });
    expect(allErrors.verdict).toBe(Verdict.Error);
    const mixed = await run([OK, new RestDriverError(503, "x")], { repeat: 2 });
    expect(mixed.verdict).toBe(Verdict.Error);
    const errorAndFail = await run([BAD, new RestDriverError(503, "x")], { repeat: 2 });
    expect(errorAndFail.verdict).toBe(Verdict.Fail);
  });

  it("flows through runScenarios, JSON, JUnit and the step summary", async () => {
    const result = await runScenarios([scenario({ repeat: 5, passRate: 0.8 })], {
      driverFactory: scripted([OK, OK, BAD, OK, OK]),
      traceSource: false,
      judgeProvider: false,
    });
    const json = buildRunJson(result, { strict: false, historyPath: "x" });
    expect(json.scenarios[0]?.repeat).toMatchObject({ passed: 4, runs: 5 });
    expect(json.scenarios[0]?.attempts).toHaveLength(5);
    const junit = formatJUnitXml(result, { strict: false });
    expect(junit).toContain("<system-out>4/5 passed (80%, 95% CI 37.6%-96.4%, required 80%)");
    expect(buildStepSummaryMarkdown(result, {})).toContain(
      "| repeat-basic | pass | 4/5 | 80% | 80% |",
    );
    expect(result.summary.passed).toBe(1);
  });

  it("rejects an invalid repeat", async () => {
    await expect(run([OK], {}, { repeat: 0 })).rejects.toThrow(/repeat/);
  });
});

describe("repeat helpers", () => {
  it("uses nearest-rank percentiles", () => {
    expect(percentile([5, 1, 3, 2, 4], 50)).toBe(3);
    expect(percentile([5, 1, 3, 2, 4], 95)).toBe(5);
    expect(percentile([7], 95)).toBe(7);
  });

  it("distinguishes all-needs-review from a mixed miss", () => {
    const attempt = (verdict: Verdict, n: number) => ({
      attempt: n,
      verdict,
      startedAt: "",
      completedAt: "",
      latencyMs: 1,
      infraRetries: 0,
    });
    const reviews = [attempt(Verdict.NeedsReview, 1), attempt(Verdict.NeedsReview, 2)];
    expect(repeatVerdict(reviews, summarizeAttempts(reviews, 1))).toBe(Verdict.NeedsReview);
    const mixed = [attempt(Verdict.NeedsReview, 1), attempt(Verdict.Fail, 2)];
    expect(repeatVerdict(mixed, summarizeAttempts(mixed, 1))).toBe(Verdict.Fail);
  });
});

describe("scenario schema", () => {
  const base = { id: "s", input: "hi" };
  it("accepts repeat and passRate", () => {
    const parsed = normalizeScenario({ ...base, repeat: 5, passRate: 0.8 });
    expect(parsed).toMatchObject({ repeat: 5, passRate: 0.8 });
  });
  it("omits them when unset", () => {
    const parsed = normalizeScenario(base);
    expect("repeat" in parsed).toBe(false);
    expect("passRate" in parsed).toBe(false);
  });
  it("rejects out-of-range values", () => {
    expect(() => normalizeScenario({ ...base, repeat: 0 })).toThrow();
    expect(() => normalizeScenario({ ...base, repeat: 1.5 })).toThrow();
    expect(() => normalizeScenario({ ...base, passRate: 0 })).toThrow();
    expect(() => normalizeScenario({ ...base, passRate: 1.1 })).toThrow();
  });
});

describe("quarantine", () => {
  it("a quarantined failure does not fail the run, and is counted separately", async () => {
    const run1 = await runScenarios(
      [scenario({ id: "q", quarantine: true }), scenario({ id: "h" })],
      {
        driverFactory: (sc, ctx) => scripted(sc.id === "q" ? [BAD] : [OK])(sc, ctx),
        traceSource: false,
        judgeProvider: false,
      },
    );
    expect(run1.verdict).toBe(Verdict.Pass);
    expect(run1.summary).toMatchObject({ total: 2, passed: 1, failed: 0, quarantined: 1 });
    expect(run1.results.find((r) => r.scenarioId === "q")?.verdict).toBe(Verdict.Fail);

    const json = buildRunJson(run1, { strict: true, historyPath: "x" });
    expect(json.quarantined).toEqual([
      { scenarioId: "q", verdict: Verdict.Fail, reason: expect.any(String) },
    ]);
    expect(json.scenarios.find((s) => s.scenarioId === "q")?.quarantined).toBe(true);

    const xml = formatJUnitXml(run1, { strict: true });
    expect(xml).toContain('failures="0"');
    expect(xml).toContain('skipped="1"');
    expect(xml).toContain("quarantined (not gating): verdict fail");

    const md = buildStepSummaryMarkdown(run1, {});
    expect(md).toContain("### Quarantined scenarios");
    expect(md).toContain("| q | fail |");
  });

  it("a run where every scenario is quarantined is a skip, not a pass", async () => {
    const run1 = await runScenarios([scenario({ id: "q", quarantine: true })], {
      driverFactory: scripted([BAD]),
      traceSource: false,
      judgeProvider: false,
    });
    expect(run1.verdict).toBe(Verdict.Skip);
    expect(run1.summary).toMatchObject({ total: 1, passed: 0, failed: 0, quarantined: 1 });
  });

  it("a runs without quarantine keeps its old summary shape", async () => {
    const run1 = await runScenarios([scenario({ id: "h" })], {
      driverFactory: scripted([OK]),
      traceSource: false,
      judgeProvider: false,
    });
    expect(run1.summary.quarantined).toBeUndefined();
    expect(buildRunJson(run1, { strict: false, historyPath: "x" }).quarantined).toBeUndefined();
  });

  it("records the pass-rate confidence interval on a repeated scenario", async () => {
    const result = await run([OK, BAD, OK, BAD, OK], { repeat: 5, passRate: 0.6 });
    expect(result.repeat?.passRateCi).toEqual({ low: 0.231, high: 0.882, level: 0.95 });
    expect(result.scores.find((s) => s.name === "repeat:pass_rate")?.reason).toContain("95% CI");
  });
});
