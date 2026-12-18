import { PupilError } from "../core/types.js";
import type { JsonRunHistoryStore } from "../history/index.js";
import type { TraceSource } from "../trace/index.js";
import { pinInputFromResult, selectRunScenario, type PinInput } from "./index.js";

export interface ResolvePinOptions {
  /** A run id from history, or a trace id from the trace backend. */
  id: string;
  /** Force one interpretation; by default a recorded run wins, then a trace. */
  from?: "run" | "trace";
  /** Scenario inside the run; needed when the run has several candidates. */
  scenario?: string;
  /** Scenario id to write into the pinned file. */
  pinnedId?: string;
  redact: boolean;
  store: Pick<JsonRunHistoryStore, "readRun">;
  /** Absent when no trace backend is configured. */
  traceSource?: TraceSource;
}

async function tryReadRun(store: ResolvePinOptions["store"], id: string) {
  try {
    return await store.readRun(id);
  } catch {
    return undefined;
  }
}

/**
 * Turn `<runId|traceId>` into the conversation to pin. Both sources feed the same
 * extraction used by `pupil replay` (`src/trace/turns.ts`).
 */
export async function resolvePinInput(options: ResolvePinOptions): Promise<PinInput> {
  const { id } = options;

  if (options.from !== "trace") {
    const run = await tryReadRun(options.store, id);
    if (run) {
      let result;
      try {
        result = selectRunScenario(run.results, options.scenario);
      } catch (error) {
        throw new PupilError(error instanceof Error ? error.message : String(error));
      }
      try {
        return pinInputFromResult(run.runId, result, {
          redact: options.redact,
          ...(options.pinnedId !== undefined && { id: options.pinnedId }),
        });
      } catch (error) {
        throw new PupilError(error instanceof Error ? error.message : String(error));
      }
    }
    if (options.from === "run") {
      throw new PupilError(`No run "${id}" in the history directory`);
    }
  }

  if (!options.traceSource) {
    throw new PupilError(
      `"${id}" is not a recorded run, and no trace backend is configured to look it up as a trace (set the langfuse block in pupil.config.yaml or LANGFUSE_* env vars)`,
    );
  }
  let record;
  try {
    record = await options.traceSource.resolve(id, { traceId: id });
  } catch (error) {
    throw new PupilError(
      `Trace lookup failed for "${id}": ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!record) {
    throw new PupilError(`No run or trace found for "${id}"`);
  }
  if (!record.conversation) {
    throw new PupilError(
      `Trace "${id}" was found but its input has no readable user text (supported: a string, {text|message|user|input|query|prompt|question|content}, or chat messages). Pin it from a run instead, or write the scenario by hand.`,
    );
  }
  const toolNames = record.toolCalls?.map((call) => call.name);
  return {
    source: {
      kind: "trace",
      id: record.traceId ?? id,
      ...(record.traceUrl !== undefined && { traceUrl: record.traceUrl }),
    },
    conversation: record.conversation,
    ...(options.pinnedId !== undefined && { id: options.pinnedId }),
    ...(toolNames !== undefined && toolNames.length > 0 && { toolNames }),
    redact: options.redact,
  };
}
