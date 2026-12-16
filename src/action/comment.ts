import type { PublicSummary, PublicVerdict } from "./summary.js";

/** Prefix shared by every comment the Action owns. */
const MARKER_PREFIX = "<!-- pupil-action:comment";

/**
 * Hidden marker that identifies the Action's comment. `key` lets a repository
 * run Pupil in several jobs and keep one comment per job; it is reduced to a
 * safe charset so it can never close the HTML comment early.
 */
export function commentMarker(key?: string): string {
  const safe = (key ?? "")
    .replace(/[^A-Za-z0-9_-]/g, "")
    .replace(/-{2,}/g, "-")
    .slice(0, 40);
  return safe ? `${MARKER_PREFIX}:${safe} -->` : `${MARKER_PREFIX} -->`;
}

const VERDICT_LABEL: Record<PublicVerdict, string> = {
  pass: "✅ pass",
  skip: "⏭️ skip",
  needs_review: "⚠️ needs review",
  fail: "❌ fail",
  error: "🛑 error",
};

export interface RenderOptions {
  marker: string;
  /** Exit code of `pupil run`; the gate the check itself follows. */
  exitCode: number;
  /** Link to the workflow run (artifact lives there); omitted when unknown. */
  runUrl?: string;
  /** Pupil version string, shown in the footer for debugging. */
  pupilVersion?: string;
}

function table(summary: PublicSummary): string[] {
  const { counts } = summary;
  return [
    "| Total | Passed | Failed | Needs review | Errors |",
    "| ---: | ---: | ---: | ---: | ---: |",
    `| ${counts.total} | ${counts.passed} | ${counts.failed} | ${counts.needsReview} | ${counts.errors} |`,
  ];
}

function scenarioLines(summary: PublicSummary): string[] {
  const gating = summary.scenarios.filter((s) => !s.quarantined);
  const quarantined = summary.scenarios.filter((s) => s.quarantined);
  const lines: string[] = [];
  const row = (s: (typeof summary.scenarios)[number]): string => {
    const rate = s.repeat ? ` (${s.repeat.passed}/${s.repeat.runs} passed)` : "";
    return `| \`${s.id}\` | ${VERDICT_LABEL[s.verdict]}${rate} |`;
  };
  // Only list scenarios that need attention; a green suite stays short.
  const notable = gating.filter((s) => s.verdict !== "pass" && s.verdict !== "skip");
  if (notable.length > 0) {
    lines.push("", "| Scenario | Verdict |", "| --- | --- |", ...notable.map(row));
  }
  const repeated = gating.filter((s) => s.repeat && !notable.includes(s));
  if (repeated.length > 0) {
    lines.push(
      "",
      "<details><summary>Pass rates</summary>",
      "",
      "| Scenario | Verdict |",
      "| --- | --- |",
    );
    lines.push(...repeated.map(row), "", "</details>");
  }
  if (quarantined.length > 0) {
    lines.push(
      "",
      `**Quarantined (${quarantined.length}) — ran but did not gate this run:**`,
      "",
      "| Scenario | Verdict |",
      "| --- | --- |",
      ...quarantined.map(row),
    );
  }
  return lines;
}

function baselineLines(summary: PublicSummary): string[] {
  switch (summary.baseline.status) {
    case "none":
      return [];
    case "not_set":
      return ["", "> No baseline is set, so no regression comparison ran."];
    case "compared": {
      const { regressedScenarioIds, baseRunId } = summary.baseline;
      if (regressedScenarioIds.length === 0) {
        return ["", `No regressions against baseline \`${baseRunId}\`.`];
      }
      return [
        "",
        `**${regressedScenarioIds.length} regression${regressedScenarioIds.length === 1 ? "" : "s"} against baseline \`${baseRunId}\`:** ` +
          regressedScenarioIds.map((id) => `\`${id}\``).join(", "),
      ];
    }
  }
}

/**
 * Renders the comment body from an allow-listed summary. The marker is always
 * the first line so the update path can recognise the comment.
 */
export function renderComment(summary: PublicSummary, options: RenderOptions): string {
  const lines = [
    options.marker,
    `## Pupil — ${VERDICT_LABEL[summary.verdict]}`,
    "",
    ...table(summary),
    ...scenarioLines(summary),
    ...baselineLines(summary),
  ];
  if (summary.toolEvidenceSkips > 0) {
    lines.push(
      "",
      `> ⚠️ ${summary.toolEvidenceSkips} tool assertion${summary.toolEvidenceSkips === 1 ? "" : "s"} skipped — no trace evidence, so not checked.`,
    );
  }
  lines.push("", footer(summary.runId, options));
  return `${lines.join("\n")}\n`;
}

/** Body used when Pupil produced no readable result (config error, crash). */
export function renderNoResultComment(options: RenderOptions): string {
  const lines = [
    options.marker,
    "## Pupil — 🛑 no result",
    "",
    `\`pupil run\` exited with code ${options.exitCode} and produced no readable result. See the workflow logs.`,
    "",
    footer(undefined, options),
  ];
  return `${lines.join("\n")}\n`;
}

function footer(runId: string | undefined, options: RenderOptions): string {
  const parts = [
    runId ? `Run \`${runId}\`` : undefined,
    `exit code ${options.exitCode}`,
    options.pupilVersion ? `pupil ${options.pupilVersion}` : undefined,
    options.runUrl ? `[workflow run & artifact](${options.runUrl})` : undefined,
  ].filter((part): part is string => part !== undefined);
  return `<sub>${parts.join(" · ")}</sub>`;
}
