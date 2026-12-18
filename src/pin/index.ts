import { stringify } from "yaml";
import type { ScenarioResult } from "../core/types.js";
import { Verdict } from "../core/types.js";
import type { TraceConversation } from "../trace/turns.js";
import { conversationFromTurns } from "../trace/turns.js";
import { formatRedactionCounts, mergeCounts, redactText } from "./redact.js";

export { formatRedactionCounts, redactText } from "./redact.js";

export interface PinSource {
  kind: "run" | "trace";
  /** Run id or trace id. */
  id: string;
  /** Scenario id inside the run (run source only). */
  scenarioId?: string;
  traceUrl?: string;
}

export interface PinInput {
  source: PinSource;
  conversation: TraceConversation;
  /** Scenario id to write; defaults to `pinned-<source>`. */
  id?: string;
  /** Names of tools the agent called, in order, when known. */
  toolNames?: readonly string[];
  /** One line per failing score of the original run, when pinning a run. */
  failures?: readonly string[];
  redact: boolean;
}

export interface PinOutput {
  yaml: string;
  id: string;
  /** Redactions made, by kind. Empty when redaction was off. */
  redactions: Record<string, number>;
}

export function sanitizeId(value: string): string {
  const cleaned = value.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  return cleaned === "" ? "scenario" : cleaned;
}

export function defaultPinnedId(source: PinSource): string {
  if (source.kind === "run") return `pinned-${sanitizeId(source.scenarioId ?? source.id)}`;
  return `pinned-${sanitizeId(source.id).slice(0, 16)}`;
}

function commentBlock(lines: readonly string[], indent = ""): string {
  // Split embedded line breaks first: untrusted text (tool names, ids) must
  // never be able to start an un-commented YAML line.
  return lines
    .flatMap((line) => line.split(/\r\n|[\n\r\u2028\u2029\u0085]/))
    .map((line) => `${indent}# ${line}`.trimEnd())
    .join("\n");
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

/**
 * Render a reviewable scenario file for a pinned conversation.
 *
 * The file carries the user turns and NO asserting checks: `expect.manual`
 * keeps the scenario at `needs_review` until its author turns the commented
 * stubs into real assertions, so a pin can never pass on its own.
 */
export function buildPinnedScenario(input: PinInput): PinOutput {
  const redactions: Record<string, number> = {};
  const clean = (text: string): string => {
    if (!input.redact) return text;
    const report = redactText(text);
    mergeCounts(redactions, report.counts);
    return report.text;
  };

  const id = input.id ?? defaultPinnedId(input.source);
  const turns = input.conversation.userTurns.map((user) => ({ user: clean(user) }));
  const finalResponse =
    input.conversation.finalResponse === undefined
      ? undefined
      : clean(input.conversation.finalResponse);

  // Free text from the source passes through `clean`, not just the turns. Run,
  // trace and scenario ids are Pupil's own handles and stay verbatim so the pin
  // remains traceable (a timestamp-like id would otherwise match the phone rule).
  const sourceId = input.source.id;
  const sourceScenarioId = input.source.scenarioId;
  const pinnedFrom: Record<string, unknown> = {
    [input.source.kind === "run" ? "runId" : "traceId"]: sourceId,
    ...(sourceScenarioId !== undefined && { scenarioId: sourceScenarioId }),
    ...(input.source.traceUrl !== undefined && { traceUrl: clean(input.source.traceUrl) }),
  };
  const tools = (input.toolNames ?? []).map((name) => oneLine(clean(name)));

  const front = {
    id,
    name: `Pinned ${input.source.kind}: ${sourceScenarioId ?? sourceId}`,
    description:
      "Regression case pinned from a real conversation. Review the turns, then replace the TODO stubs under expect with real assertions.",
    tags: ["pinned"],
    metadata: { pinnedFrom },
    turns,
  };

  const stubs: string[] = [
    "TODO(pin): this scenario asserts nothing yet. `manual` keeps it at needs_review",
    "until you replace it with checks you have read and agree with. Uncomment and edit:",
    "",
  ];
  if (input.failures && input.failures.length > 0) {
    stubs.push("Failed in the pinned run:");
    for (const failure of input.failures)
      stubs.push(`  - ${truncate(oneLine(clean(failure)), 160)}`);
    stubs.push("");
  }
  if (finalResponse !== undefined) {
    stubs.push(`Observed reply (not a spec): ${truncate(oneLine(finalResponse), 160)}`);
    stubs.push("");
  }
  stubs.push(
    "assertions:",
    "  - type: contains",
    '    value: "<a fact the correct reply must state>"',
  );
  if (tools.length > 0) {
    stubs.push(`  # Tools the agent called: ${tools.join(", ")}`);
    stubs.push("  - type: tool_called");
    stubs.push(`    tool: ${JSON.stringify(tools[0])}`);
    if (tools.length > 1) {
      stubs.push("  - type: tool_order");
      stubs.push(`    tools: ${JSON.stringify(tools)}`);
    }
  } else {
    stubs.push(
      "  # No tool calls were available from the source; add tool_called / tool_not_called",
    );
    stubs.push("  # if the behavior you are pinning is about tools.");
  }

  const header = commentBlock([
    `Pinned by \`pupil pin\` from ${input.source.kind} ${oneLine(sourceId)}.`,
    input.redact
      ? "Obvious secrets and PII were redacted (best effort): read every turn before committing."
      : "Redaction was OFF (--no-redact): read every turn for secrets and PII before committing.",
  ]);

  const yaml = [
    header,
    stringify(front, { lineWidth: 100 }).trimEnd(),
    "expect:",
    "  manual:",
    "    required: true",
    commentBlock(stubs, "  "),
    "",
  ].join("\n");

  return { yaml, id, redactions };
}

/** Pick the scenario of a run to pin: `--scenario`, else the only failing one, else the only one. */
export function selectRunScenario(
  results: readonly ScenarioResult[],
  scenarioId: string | undefined,
): ScenarioResult {
  if (scenarioId !== undefined) {
    const match = results.find((result) => result.scenarioId === scenarioId);
    if (!match) {
      throw new Error(
        `Run has no scenario "${scenarioId}". Scenarios: ${results.map((r) => r.scenarioId).join(", ")}`,
      );
    }
    return match;
  }
  if (results.length === 1) return results[0];
  const notPassing = results.filter(
    (result) => result.verdict !== Verdict.Pass && result.verdict !== Verdict.Skip,
  );
  if (notPassing.length === 1) return notPassing[0];
  const candidates = (notPassing.length > 0 ? notPassing : results).map((r) => r.scenarioId);
  throw new Error(
    `Run has ${candidates.length} candidate scenarios; choose one with --scenario <id>: ${candidates.join(", ")}`,
  );
}

/** Pin input for one scenario result of a recorded run. */
export function pinInputFromResult(
  runId: string,
  result: ScenarioResult,
  options: { id?: string; redact: boolean },
): PinInput {
  const conversation = conversationFromTurns(result.turns);
  if (!conversation) {
    throw new Error(`Scenario "${result.scenarioId}" in run ${runId} recorded no user turns`);
  }
  const langfuse =
    result.metadata && typeof result.metadata.langfuse === "object" && result.metadata.langfuse
      ? (result.metadata.langfuse as Record<string, unknown>)
      : undefined;
  const toolNames = Array.isArray(langfuse?.toolCalls)
    ? (langfuse.toolCalls as unknown[]).filter((name): name is string => typeof name === "string")
    : undefined;
  const traceUrl = typeof langfuse?.traceUrl === "string" ? langfuse.traceUrl : undefined;
  const failures = result.scores
    .filter((score) => score.verdict === Verdict.Fail)
    .map((score) => `${score.name}${score.reason ? `: ${score.reason}` : ""}`);
  const turnErrors = result.turns.flatMap((turn) =>
    turn.error ? [`turn ${turn.index}: ${turn.error}`] : [],
  );
  return {
    source: {
      kind: "run",
      id: runId,
      scenarioId: result.scenarioId,
      ...(traceUrl !== undefined && { traceUrl }),
    },
    conversation,
    ...(options.id !== undefined && { id: options.id }),
    ...(toolNames !== undefined && { toolNames }),
    failures: [...failures, ...turnErrors],
    redact: options.redact,
  };
}
