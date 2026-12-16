import { deepMerge } from "../core/json.js";
import { PupilError } from "../core/types.js";
import type { RestDriverConfig, RestRequestTemplate } from "./index.js";

type EnvSource = Record<string, string | undefined>;

type RequestTemplateOverrides = Omit<Partial<RestRequestTemplate>, "body"> & {
  body?: unknown;
};

export type RestDriverConfigOverrides = Omit<
  Partial<RestDriverConfig>,
  "createConversation" | "send" | "close"
> & {
  createConversation?: RequestTemplateOverrides;
  send?: RequestTemplateOverrides;
  close?: RequestTemplateOverrides;
};

export interface IrisHttpPresetOptions {
  baseUrl: string;
  env?: EnvSource;
  bearerToken?: string;
  originChannel?: string;
  originThreadTs?: string;
  overrides?: RestDriverConfigOverrides;
}

export const IRIS_HTTP_PRESET = "iris-http";

function envToken(env: EnvSource): string | undefined {
  const token = env.IRIS_API_TOKEN;
  return token && token.length > 0 ? token : undefined;
}

export function createIrisHttpPreset(options: IrisHttpPresetOptions): RestDriverConfig {
  if (!options.baseUrl) {
    throw new PupilError("iris-http preset requires baseUrl");
  }

  const bearerToken = options.bearerToken ?? envToken(options.env ?? process.env);
  const defaults: RestDriverConfig = {
    baseUrl: options.baseUrl,
    ...(bearerToken ? { bearerToken } : {}),
    timeoutMs: 30_000,
    retries: 1,
    createConversation: {
      method: "POST",
      path: "/sessions",
      body: {
        originChannel: options.originChannel ?? "pupil",
        originThreadTs: options.originThreadTs ?? "{{originThreadTs}}",
      },
      extract: { conversationId: "$.sessionId" },
    },
    send: {
      method: "POST",
      path: "/sessions/{{conversationId}}/message",
      body: { text: "{{message}}" },
      extract: { reply: "$.text" },
    },
    close: {
      method: "POST",
      path: "/sessions/{{conversationId}}/reset",
    },
  };

  return deepMerge(defaults, options.overrides ?? {});
}

export interface OpenAiPresetOptions {
  /** API root including any version prefix, e.g. `https://api.openai.com/v1`. */
  baseUrl: string;
  /** Sent as `model`; endpoints that serve a single model usually ignore it. */
  model?: string;
  systemPrompt?: string;
  /** Name of the env var holding the key. Only the name is configured, never the key. */
  apiKeyEnv?: string;
  env?: EnvSource;
  bearerToken?: string;
  overrides?: RestDriverConfigOverrides;
}

export const OPENAI_CHAT_PRESET = "openai-chat";
export const OPENAI_RESPONSES_PRESET = "openai-responses";
export const OPENAI_API_KEY_ENV = "OPENAI_API_KEY";
export const OPENAI_DEFAULT_MODEL = "gpt-4o-mini";

const API_KEY_ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*(_API_KEY|_KEY|_TOKEN)$/;

function isSecureOrLoopback(baseUrl: string): boolean {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    return false;
  }
  if (url.protocol === "https:") return true;
  return (
    url.protocol === "http:" &&
    (url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]")
  );
}

function openAiBase(
  preset: string,
  options: OpenAiPresetOptions,
): Pick<RestDriverConfig, "baseUrl" | "bearerToken" | "timeoutMs" | "retries"> & {
  model: string;
} {
  if (!options.baseUrl) {
    throw new PupilError(`${preset} preset requires baseUrl`);
  }
  const keyEnv = options.apiKeyEnv ?? OPENAI_API_KEY_ENV;
  // A scenario picks both the env var name and the host, so only credential-shaped names may
  // be read, and the key never goes over cleartext HTTP except to a loopback host.
  if (!API_KEY_ENV_NAME.test(keyEnv)) {
    throw new PupilError(
      `${preset} apiKeyEnv "${keyEnv}" must be an env var name ending in _API_KEY, _KEY or _TOKEN`,
    );
  }
  const fromEnv = (options.env ?? process.env)[keyEnv];
  const bearerToken = options.bearerToken ?? (fromEnv && fromEnv.length > 0 ? fromEnv : undefined);
  if (bearerToken && !isSecureOrLoopback(options.baseUrl)) {
    throw new PupilError(
      `${preset} refuses to send an API key over plain http to a non-loopback host; use https`,
    );
  }
  return {
    baseUrl: options.baseUrl,
    ...(bearerToken ? { bearerToken } : {}),
    timeoutMs: 60_000,
    retries: 1,
    model: options.model ?? OPENAI_DEFAULT_MODEL,
  };
}

/**
 * `POST {baseUrl}/chat/completions`. The endpoint is stateless, so the driver keeps
 * the transcript (`conversationState: history`) and re-sends it every turn; a system
 * prompt, when given, is the first message of every conversation.
 */
export function createOpenAiChatPreset(options: OpenAiPresetOptions): RestDriverConfig {
  const { model, ...base } = openAiBase(OPENAI_CHAT_PRESET, options);
  const defaults: RestDriverConfig = {
    ...base,
    conversationState: {
      type: "history",
      ...(options.systemPrompt
        ? { initialMessages: [{ role: "system", content: options.systemPrompt }] }
        : {}),
    },
    send: {
      method: "POST",
      path: "/chat/completions",
      body: { model, messages: "{{messages}}" },
      extract: { reply: "$.choices[0].message.content" },
    },
  };
  return deepMerge(defaults, options.overrides ?? {});
}

/**
 * `POST {baseUrl}/responses`, sending the transcript as the `input` array rather than
 * chaining `previous_response_id`, so no server-side state is needed. The system prompt
 * goes in `instructions`. The reply is read from the first output item, which is the
 * message for non-reasoning models; override `send.extract.reply` for models that emit
 * a leading reasoning item.
 */
export function createOpenAiResponsesPreset(options: OpenAiPresetOptions): RestDriverConfig {
  const { model, ...base } = openAiBase(OPENAI_RESPONSES_PRESET, options);
  const defaults: RestDriverConfig = {
    ...base,
    conversationState: { type: "history" },
    send: {
      method: "POST",
      path: "/responses",
      body: {
        model,
        ...(options.systemPrompt ? { instructions: options.systemPrompt } : {}),
        input: "{{messages}}",
      },
      extract: { reply: "$.output[0].content[0].text" },
    },
  };
  return deepMerge(defaults, options.overrides ?? {});
}
