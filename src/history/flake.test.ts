import { describe, expect, it } from "vitest";
import { wilsonInterval } from "../core/stats.js";
import { Verdict, type RunResult, type ScenarioResult } from "../core/types.js";
import { computeFlakeReport, formatFlakeLine } from "./flake.js";

function result(
  verdict: Verdict,
  extra: Partial<ScenarioResult> = {},
  scenarioId = "s",
): ScenarioResult {
  return {
    scenarioId,
    scenarioName: scenarioId,
    verdict,
    scores: [],
    turns: [],
    startedAt: "2026-12-16T00:00:00.000Z",
    completedAt: "2026-12-16T00:00:01.000Z",
    metrics: {},
    ...extra,
  };
}

function runs(
  verdicts: Verdict[],
  options: { target?: RunResult["target"]; quarantinedLast?: boolean } = {},
): RunResult[] {
  return verdicts.map((verdict, index) => ({
    runId: `r${index}`,
    verdict,
    results: [
      result(
        verdict,
        options.quarantinedLast && index === verdicts.length - 1 ? { quarantined: true } : {},
      ),
    ],
    startedAt: new Date(Date.UTC(2026, 11, 1, 0, index)).toISOString(),
    completedAt: new Date(Date.UTC(2026, 11, 1, 0, index, 30)).toISOString(),
    summary: { total: 1, passed: 0, failed: 0, needsReview: 0, errors: 0 },
    metadata: {},
    target: options.target ?? { system: "iris", mode: "driven" },
  }));
}

const P = Verdict.Pass;
const F = Verdict.Fail;

describe("computeFlakeReport", () => {
  it("flags an alternating scenario and gives its confidence interval", () => {
    const report = computeFlakeReport(runs([P, F, P, F, P, P, F, P]));
    const stats = report.scenarios[0]!;
    expect(stats).toMatchObject({ outcomes: 8, passes: 5, failures: 3, flips: 6, flaky: true });
    expect(stats.flakeRate).toBeCloseTo(6 / 7, 2);
    expect(stats.quarantineReview).toBe(true);
    expect(stats.passRateCi.low).toBeLessThan(stats.passRate);
    expect(stats.passRateCi.high).toBeGreaterThan(stats.passRate);
    expect(formatFlakeLine(stats)).toContain("review for quarantine");
  });

  it("treats a one-way pass-to-fail change as a regression, not a flake", () => {
    const stats = computeFlakeReport(runs([P, P, P, P, P, F, F, F, F, F])).scenarios[0]!;
    expect(stats.flips).toBe(1);
    expect(stats.flaky).toBe(false);
  });

  it("never flags a consistently failing or consistently passing scenario", () => {
    expect(computeFlakeReport(runs([F, F, F, F, F, F])).scenarios[0]!.flaky).toBe(false);
    expect(computeFlakeReport(runs([P, P, P, P, P, P])).scenarios[0]!.flaky).toBe(false);
  });

  it("needs enough outcomes before it will call anything flaky", () => {
    expect(computeFlakeReport(runs([P, F, P])).scenarios[0]!.flaky).toBe(false);
    expect(computeFlakeReport(runs([P, F, P]), { minOutcomes: 3 }).scenarios[0]!.flaky).toBe(true);
  });

  it("counts each repetition of a repeated run as an outcome", () => {
    const attempt = (verdict: Verdict, n: number) => ({
      attempt: n,
      verdict,
      startedAt: "",
      completedAt: "",
      latencyMs: 1,
      infraRetries: 0,
    });
    const only = runs([P]);
    only[0]!.results[0] = result(P, {
      attempts: [P, F, P, F, P].map((v, i) => attempt(v, i + 1)),
    });
    const stats = computeFlakeReport(only).scenarios[0]!;
    expect(stats).toMatchObject({ outcomes: 5, runs: 1, flips: 4, flaky: true });
  });

  it("ignores infrastructure errors and skips: they say nothing about the agent", () => {
    const stats = computeFlakeReport(runs([P, Verdict.Error, P, Verdict.Skip, P, P, P]))
      .scenarios[0]!;
    expect(stats.outcomes).toBe(5);
    expect(stats.flaky).toBe(false);
  });

  it("only compares runs against the same target", () => {
    const other = runs([F, P, F, P, F, P], { target: { system: "other", mode: "driven" } });
    const mine = runs([P, P, P]).map((run, i) => ({
      ...run,
      runId: `m${i}`,
      startedAt: `2026-12-02T00:0${i}:00.000Z`,
    }));
    const report = computeFlakeReport([...other, ...mine]);
    expect(report.runsConsidered).toBe(3);
    expect(report.scenarios[0]!.outcomes).toBe(3);
  });

  it("limits history to the window", () => {
    const stats = computeFlakeReport(runs([F, P, F, P, P, P, P, P, P]), { window: 6 })
      .scenarios[0]!;
    expect(stats.outcomes).toBe(6);
    expect(stats.flips).toBe(0);
  });

  it("does not ask for review on a scenario that is already quarantined", () => {
    const stats = computeFlakeReport(runs([P, F, P, F, P, F], { quarantinedLast: true }))
      .scenarios[0]!;
    expect(stats).toMatchObject({ flaky: true, quarantined: true, quarantineReview: false });
    expect(formatFlakeLine(stats)).toContain("[quarantined]");
  });

  it("is empty for no history", () => {
    expect(computeFlakeReport([]).scenarios).toEqual([]);
  });
});

describe("wilsonInterval", () => {
  it("is wide at small n and stays inside [0, 1]", () => {
    expect(wilsonInterval(4, 5)).toEqual({ low: 0.376, high: 0.964, level: 0.95 });
    expect(wilsonInterval(0, 3).low).toBe(0);
    expect(wilsonInterval(3, 3).high).toBe(1);
    expect(wilsonInterval(50, 100).high - wilsonInterval(50, 100).low).toBeLessThan(0.2);
  });
});
