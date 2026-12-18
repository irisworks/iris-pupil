import { isRecord } from "../core/json.js";

/**
 * What a trace says the user asked and the agent answered, in the shape both
 * `pupil pin` (author time) and, later, `pupil replay` need: the user turns in
 * order, plus the final reply for context.
 */
export interface TraceConversation {
  readonly userTurns: readonly string[];
  readonly finalResponse?: string;
}

const TEXT_KEYS = ["text", "message", "user", "input", "query", "prompt", "question", "content"];

function textOf(value: unknown): string | undefined {
  if (typeof value === "string") return value.trim() === "" ? undefined : value;
  if (Array.isArray(value)) {
    // OpenAI-style content parts: [{ type: "text", text: "..." }, ...]
    const parts = value
      .map((part) =>
        typeof part === "string"
          ? part
          : isRecord(part) && typeof part.text === "string"
            ? part.text
            : undefined,
      )
      .filter((part): part is string => part !== undefined && part.trim() !== "");
    return parts.length > 0 ? parts.join("\n") : undefined;
  }
  return undefined;
}

function isChatMessage(value: unknown): value is Record<string, unknown> {
  return isRecord(value) && typeof value.role === "string" && "content" in value;
}

/** Every user message of a chat-message array, in order. */
function userMessages(messages: readonly unknown[]): string[] {
  return messages
    .filter(isChatMessage)
    .filter((message) => message.role === "user")
    .map((message) => textOf(message.content))
    .filter((text): text is string => text !== undefined);
}

/**
 * User turns from a trace's `input`. Recognises a bare string, a
 * `{text|message|user|input|query|prompt|question|content}` object, a chat
 * message array and `{ messages: [...] }`. Anything else yields no turns: the
 * caller must say so rather than pin an empty scenario.
 */
export function userTurnsFromTraceInput(input: unknown): string[] {
  const direct = textOf(input);
  if (direct !== undefined) return [direct];
  if (Array.isArray(input)) return userMessages(input);
  if (!isRecord(input)) return [];
  if (Array.isArray(input.messages)) {
    const fromMessages = userMessages(input.messages);
    if (fromMessages.length > 0) return fromMessages;
  }
  for (const key of TEXT_KEYS) {
    const text = textOf(input[key]);
    if (text !== undefined) return [text];
  }
  return [];
}

/** Reply text from a trace's `output`, using the same shapes as the input. */
export function responseTextFromTraceOutput(output: unknown): string | undefined {
  const direct = textOf(output);
  if (direct !== undefined) return direct;
  if (Array.isArray(output)) {
    const assistant = output
      .filter(isChatMessage)
      .filter((message) => message.role === "assistant")
      .map((message) => textOf(message.content))
      .filter((text): text is string => text !== undefined);
    return assistant.at(-1);
  }
  if (!isRecord(output)) return undefined;
  for (const key of ["text", "output", "response", "answer", "message", "content"]) {
    const text = textOf(output[key]);
    if (text !== undefined) return text;
  }
  if (isChatMessage(output)) return textOf(output.content);
  return undefined;
}

/** The conversation a trace recorded, or undefined when its input has no readable user text. */
export function conversationFromTrace(trace: {
  input?: unknown;
  output?: unknown;
}): TraceConversation | undefined {
  const userTurns = userTurnsFromTraceInput(trace.input);
  if (userTurns.length === 0) return undefined;
  const finalResponse = responseTextFromTraceOutput(trace.output);
  return { userTurns, ...(finalResponse !== undefined && { finalResponse }) };
}

/** The conversation a recorded `ScenarioResult` held, with seed turns left out. */
export function conversationFromTurns(
  turns: readonly { user: string; response?: { text?: string }; isSeed?: boolean }[],
): TraceConversation | undefined {
  const asserted = turns.filter((turn) => !turn.isSeed);
  if (asserted.length === 0) return undefined;
  const finalResponse = asserted.at(-1)?.response?.text;
  return {
    userTurns: asserted.map((turn) => turn.user),
    ...(finalResponse !== undefined && { finalResponse }),
  };
}
