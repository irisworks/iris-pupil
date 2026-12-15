import { describe, expect, it } from "vitest";
import { commentMarker, renderComment, renderNoResultComment } from "./comment.js";
import { SECRET_TEXT, sampleRunJson } from "./fixtures.js";
import { sanitizeIdentifier, toPublicSummary } from "./summary.js";

const marker = commentMarker();

describe("commentMarker", () => {
  it("is a hidden HTML comment", () => {
    expect(marker).toBe("<!-- pupil-action:comment -->");
  });

  it("namespaces by key and strips anything that could close the comment", () => {
    expect(commentMarker("api")).toBe("<!-- pupil-action:comment:api -->");
    expect(commentMarker("a --> <script>")).toBe("<!-- pupil-action:comment:a-script -->");
    expect(commentMarker("")).toBe(marker);
  });
});

describe("toPublicSummary", () => {
  it("rejects documents that are not run output", () => {
    expect(toPublicSummary(null)).toBeUndefined();
    expect(toPublicSummary([])).toBeUndefined();
    expect(toPublicSummary({ runId: "x" })).toBeUndefined();
  });

  it("carries counts, verdicts, quarantine, pass rates and regressed ids only", () => {
    const summary = toPublicSummary(sampleRunJson());
    expect(summary).toMatchObject({
      runId: "run-123",
      verdict: "fail",
      counts: { total: 4, passed: 2, failed: 1, needsReview: 0, errors: 0 },
      toolEvidenceSkips: 2,
      baseline: { status: "compared", baseRunId: "run-100", regressedScenarioIds: ["refund-flow"] },
    });
    expect(summary?.scenarios.find((s) => s.id === "greeting")?.repeat).toEqual({
      passed: 4,
      runs: 5,
    });
    expect(summary?.scenarios.find((s) => s.id === "flaky-one")?.quarantined).toBe(true);
    expect(JSON.stringify(summary)).not.toContain(SECRET_TEXT);
  });

  it("maps unknown verdicts to error and tolerates unknown fields", () => {
    const summary = toPublicSummary({
      runId: "r",
      verdict: "weird",
      summary: {},
      scenarios: [{ scenarioId: "a", verdict: "nope", futureField: SECRET_TEXT }],
      futureTopLevel: SECRET_TEXT,
    });
    expect(summary?.verdict).toBe("error");
    expect(summary?.scenarios[0]?.verdict).toBe("error");
    expect(JSON.stringify(summary)).not.toContain(SECRET_TEXT);
  });

  it("sanitizes identifiers so they cannot inject markdown, HTML or mentions", () => {
    expect(sanitizeIdentifier("a`b|c <img> @team")).toBe("a_b_c__img___team");
    expect(sanitizeIdentifier(undefined)).toBe("unknown");
    expect(sanitizeIdentifier("x".repeat(500))).toHaveLength(80);
  });

  it("represents a requested-but-missing baseline", () => {
    const summary = toPublicSummary({
      runId: "r",
      verdict: "pass",
      summary: {},
      baseline: { status: "not_set" },
    });
    expect(summary?.baseline).toEqual({ status: "not_set" });
  });
});

describe("renderComment", () => {
  const summary = toPublicSummary(sampleRunJson())!;
  const body = renderComment(summary, {
    marker,
    exitCode: 1,
    runUrl: "https://example.test/run/1",
  });

  it("starts with the marker so updates can find it", () => {
    expect(body.startsWith(`${marker}\n`)).toBe(true);
  });

  it("shows counts, notable scenarios, quarantine, regressions and skips", () => {
    expect(body).toContain("| 4 | 2 | 1 | 0 | 0 |");
    expect(body).toContain("`refund-flow` | ❌ fail");
    expect(body).toContain("Quarantined (1)");
    expect(body).toContain("`flaky-one`");
    expect(body).toContain("4/5 passed");
    expect(body).toContain("1 regression against baseline `run-100`");
    expect(body).toContain("2 tool assertions skipped");
    expect(body).toContain("exit code 1");
    expect(body).toContain("https://example.test/run/1");
  });

  it("never contains reply text, reasons or scenario names", () => {
    expect(body).not.toContain(SECRET_TEXT);
  });

  it("stays short and quiet for a green run", () => {
    const green = toPublicSummary({
      runId: "r1",
      verdict: "pass",
      summary: { total: 1, passed: 1, failed: 0, needsReview: 0, errors: 0 },
      scenarios: [{ scenarioId: "a", verdict: "pass" }],
      baseline: { status: "compared", baseRunId: "b", regressions: [] },
    })!;
    const text = renderComment(green, { marker, exitCode: 0 });
    expect(text).toContain("✅ pass");
    expect(text).toContain("No regressions against baseline `b`");
    expect(text).not.toContain("| Scenario |");
  });

  it("notes a missing baseline", () => {
    const text = renderComment(
      { ...summary, baseline: { status: "not_set" }, scenarios: [] },
      { marker, exitCode: 0 },
    );
    expect(text).toContain("No baseline is set");
  });
});

describe("renderNoResultComment", () => {
  it("explains the missing result and keeps the marker", () => {
    const body = renderNoResultComment({ marker, exitCode: 2 });
    expect(body.startsWith(marker)).toBe(true);
    expect(body).toContain("exited with code 2");
  });
});
