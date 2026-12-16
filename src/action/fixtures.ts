/** A `pupil run --json` document seeded with sensitive strings that must never reach a comment. */
export const SECRET_TEXT = "SECRET-REPLY-TEXT-do-not-leak";

export function sampleRunJson(): Record<string, unknown> {
  return {
    schemaVersion: "1.2",
    runId: "run-123",
    verdict: "fail",
    strict: false,
    summary: { total: 4, passed: 2, failed: 1, needsReview: 0, errors: 0 },
    historyPath: "/home/runner/.pupil/runs/run-123.json",
    toolEvidenceSkips: 2,
    quarantined: [{ scenarioId: "flaky-one", verdict: "fail", reason: SECRET_TEXT }],
    scenarios: [
      {
        scenarioId: "refund-flow",
        scenarioName: SECRET_TEXT,
        verdict: "fail",
        metrics: { cost_usd: 0.5 },
        scores: [{ name: "text", verdict: "fail", reason: SECRET_TEXT }],
      },
      {
        scenarioId: "greeting",
        scenarioName: "Greeting",
        verdict: "pass",
        metrics: {},
        scores: [],
        repeat: { runs: 5, passed: 4, passRate: 0.8, requiredPassRate: 0.8, latencyMs: {} },
        attempts: [{ reply: SECRET_TEXT }],
      },
      {
        scenarioId: "flaky-one",
        scenarioName: "Flaky",
        verdict: "fail",
        quarantined: true,
        metrics: {},
        scores: [{ name: "x", verdict: "fail", reason: SECRET_TEXT }],
      },
    ],
    baseline: {
      status: "compared",
      baseRunId: "run-100",
      hasRegressions: true,
      summary: {},
      regressions: [{ scenarioId: "refund-flow", reasons: [SECRET_TEXT] }],
    },
  };
}
