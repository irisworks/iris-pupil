import { createServer, type Server } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildV2ObservationsUrl,
  extractLangfuseEnrichment,
  extractLangfuseEnrichmentsPerTrace,
  langfuseConfigFromEnv,
  LangfuseTracePopulationSource,
  LangfuseTraceSource,
  resolveLangfuseConfig,
} from "./index.js";

let server: Server | undefined;

/**
 * Fetch stub for the polling tests: records the timestamp of each session-listing
 * request and reports a trace only once `ready()` says ingestion has caught up.
 */
function pollingFetch(calls: number[], ready: () => boolean): typeof fetch {
  return (async (url: string | URL) => {
    if (String(url).includes("/api/public/traces/trace-1")) {
      return { ok: true, status: 200, json: async () => ({ id: "trace-1", totalCost: 0.004 }) };
    }
    calls.push(Date.now());
    const found = ready();
    return {
      ok: true,
      status: 200,
      json: async () => (found ? { data: [{ id: "trace-1" }] } : { data: [] }),
    };
  }) as unknown as typeof fetch;
}

interface StubbedServer {
  baseUrl: string;
  requests: { url?: string; authorization?: string }[];
}

/** Serves `payloads` in order, repeating the last one for any further request. */
async function stubSession(...payloads: unknown[]): Promise<StubbedServer> {
  const requests: StubbedServer["requests"] = [];

  server = createServer((req, res) => {
    requests.push({ url: req.url, authorization: req.headers.authorization });
    const payload = payloads[Math.min(requests.length - 1, payloads.length - 1)];
    const status =
      typeof payload === "object" && payload !== null && "status" in payload
        ? (payload as { status: number }).status
        : 200;
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(status === 200 ? payload : { error: "offline" }));
  });

  const baseUrl = await new Promise<string>((resolve, reject) => {
    server?.once("error", reject);
    server?.listen(0, "127.0.0.1", () => {
      server?.off("error", reject);
      const address = server?.address();
      if (!address || typeof address !== "object") {
        reject(new Error("server did not expose a port"));
        return;
      }
      resolve(`http://127.0.0.1:${address.port}`);
    });
  });

  return { baseUrl, requests };
}

function config(baseUrl: string) {
  return { baseUrl, publicKey: "pk-test", secretKey: "sk-test" };
}

afterEach(async () => {
  vi.useRealTimers();
  if (!server) return;
  await new Promise<void>((resolve, reject) => {
    server?.close((error) => (error ? reject(error) : resolve()));
  });
  server = undefined;
});

describe("Langfuse config resolution", () => {
  it("requires a host and both keys", () => {
    expect(langfuseConfigFromEnv({})).toBeUndefined();
    expect(
      langfuseConfigFromEnv({ LANGFUSE_HOST: "http://langfuse.local", LANGFUSE_PUBLIC_KEY: "pk" }),
    ).toBeUndefined();
  });

  it("accepts LANGFUSE_HOST and trims a trailing slash", () => {
    expect(
      langfuseConfigFromEnv({
        LANGFUSE_HOST: "http://langfuse.local/",
        LANGFUSE_PUBLIC_KEY: "pk",
        LANGFUSE_SECRET_KEY: "sk",
      }),
    ).toEqual({ baseUrl: "http://langfuse.local", publicKey: "pk", secretKey: "sk" });
  });

  it("accepts wait and timeout settings from the environment", () => {
    expect(
      langfuseConfigFromEnv({
        LANGFUSE_HOST: "http://langfuse.local",
        LANGFUSE_PUBLIC_KEY: "pk",
        LANGFUSE_SECRET_KEY: "sk",
        LANGFUSE_WAIT_MS: "60000",
        LANGFUSE_TIMEOUT_MS: "15000",
        LANGFUSE_INITIAL_DELAY_MS: "8000",
      }),
    ).toEqual({
      baseUrl: "http://langfuse.local",
      publicKey: "pk",
      secretKey: "sk",
      waitMs: 60000,
      timeoutMs: 15000,
      initialDelayMs: 8000,
    });
  });

  it("falls back to LANGFUSE_BASE_URL", () => {
    expect(
      langfuseConfigFromEnv({
        LANGFUSE_BASE_URL: "http://langfuse.local",
        LANGFUSE_PUBLIC_KEY: "pk",
        LANGFUSE_SECRET_KEY: "sk",
      })?.baseUrl,
    ).toBe("http://langfuse.local");
  });

  it("lets config override env for runtime polling while env supplies missing settings", () => {
    expect(
      resolveLangfuseConfig({
        settings: {
          host: "http://configured.local",
          publicKey: "pk-cfg",
          waitMs: 0,
          timeoutMs: 2000,
        },
        env: {
          LANGFUSE_HOST: "http://env.local",
          LANGFUSE_PUBLIC_KEY: "pk-env",
          LANGFUSE_SECRET_KEY: "sk-env",
          LANGFUSE_WAIT_MS: "90000",
          LANGFUSE_TIMEOUT_MS: "10000",
          LANGFUSE_INITIAL_DELAY_MS: "12000",
        },
      }),
    ).toEqual({
      baseUrl: "http://configured.local",
      publicKey: "pk-cfg",
      secretKey: "sk-env",
      waitMs: 0,
      timeoutMs: 2000,
      initialDelayMs: 12000,
    });
  });

  it("honors enabled: false even when the environment is fully configured", () => {
    expect(
      resolveLangfuseConfig({
        settings: { enabled: false },
        env: {
          LANGFUSE_HOST: "http://langfuse.local",
          LANGFUSE_PUBLIC_KEY: "pk",
          LANGFUSE_SECRET_KEY: "sk",
        },
      }),
    ).toBeUndefined();
  });
});

describe("Langfuse payload extraction", () => {
  it("carries the trace's user input and reply as a conversation for pupil pin", () => {
    const enrichment = extractLangfuseEnrichment({
      traces: [
        {
          id: "trace-1",
          input: { messages: [{ role: "user", content: "Where is my order?" }] },
          output: { text: "Shipped." },
        },
      ],
    });
    expect(enrichment?.conversation).toEqual({
      userTurns: ["Where is my order?"],
      finalResponse: "Shipped.",
    });
    expect(extractLangfuseEnrichment({ traces: [{ id: "t" }] })?.conversation).toBeUndefined();
  });

  it("uses trace totals without adding their observations again", () => {
    const enrichment = extractLangfuseEnrichment({
      traces: [
        {
          id: "trace-1",
          totalCost: 0.012,
          usage: { input: 10, output: 5, total: 15 },
          observations: [
            { id: "obs-1", type: "generation", totalCost: 0.009, usage: { input: 8, output: 4 } },
            { id: "obs-2", type: "generation", totalCost: 0.003, usage: { input: 2, output: 1 } },
          ],
        },
      ],
    });

    expect(enrichment).toMatchObject({
      costUsd: 0.012,
      inputTokens: 10,
      outputTokens: 5,
      totalTokens: 15,
      traceCount: 1,
    });
  });

  it("prefers the first populated alias instead of summing duplicates", () => {
    const enrichment = extractLangfuseEnrichment({
      traces: [
        {
          id: "trace-1",
          usage: { input: 10, promptTokens: 10, output: 4, completionTokens: 4 },
          usageDetails: { input: 10, output: 4 },
        },
      ],
    });

    expect(enrichment).toMatchObject({ inputTokens: 10, outputTokens: 4, totalTokens: 14 });
  });

  it("falls back to observation sums when the trace omits totals", () => {
    const enrichment = extractLangfuseEnrichment({
      traces: [
        {
          id: "trace-1",
          observations: [
            { id: "obs-1", type: "generation", cost: 0.004, usage: { input: 6, output: 2 } },
            { id: "obs-2", type: "generation", cost: 0.002, usage: { input: 3, output: 1 } },
          ],
        },
      ],
    });

    expect(enrichment).toMatchObject({
      costUsd: 0.006,
      inputTokens: 9,
      outputTokens: 3,
      totalTokens: 12,
    });
  });

  it("aggregates every trace of a multi-turn session", () => {
    const enrichment = extractLangfuseEnrichment({
      traces: [
        {
          id: "trace-1",
          url: "http://langfuse.local/project/traces/trace-1",
          totalCost: 0.01,
          usage: { input: 10, output: 5 },
          observations: [{ id: "obs-1", type: "tool", name: "calendar.create" }],
        },
        {
          id: "trace-2",
          totalCost: 0.02,
          usage: { input: 20, output: 6 },
          observations: [{ id: "obs-2", type: "TOOL", name: "calendar.read" }],
        },
      ],
    });

    expect(enrichment).toMatchObject({
      traceId: "trace-1",
      traceUrl: "http://langfuse.local/project/traces/trace-1",
      traceCount: 2,
      costUsd: 0.03,
      inputTokens: 30,
      outputTokens: 11,
      totalTokens: 41,
      toolCalls: [
        { name: "calendar.create", index: 0 },
        { name: "calendar.read", index: 1 },
      ],
    });
  });

  it("extracts enrichment from Langfuse v4 observation rows", () => {
    const enrichment = extractLangfuseEnrichment(
      {
        data: [
          {
            id: "obs-1",
            traceId: "trace-1",
            type: "GENERATION",
            name: "llm-call",
            inputUsage: 12,
            outputUsage: 4,
            totalUsage: 16,
            totalCost: 0.007,
          },
          {
            id: "obs-2",
            traceId: "trace-1",
            type: "SPAN",
            name: "iris-turn",
          },
          {
            id: "obs-3",
            traceId: "trace-2",
            type: "TOOL",
            name: "calendar.create",
            inputUsage: 3,
            outputUsage: 1,
            totalCost: 0.002,
          },
        ],
      },
      { baseUrl: "https://cloud.langfuse.com" },
    );

    expect(enrichment).toMatchObject({
      traceId: "trace-1",
      traceUrl: "https://cloud.langfuse.com/trace/trace-1",
      traceCount: 2,
      costUsd: 0.009,
      inputTokens: 15,
      outputTokens: 5,
      totalTokens: 16,
      toolCalls: [{ name: "calendar.create", index: 0 }],
    });
  });
  it("collects tool calls from toolCalls arrays in payload order, without deduplicating", () => {
    expect(
      extractLangfuseEnrichment({
        traces: [
          {
            id: "trace-1",
            observations: [
              {
                id: "obs-1",
                type: "generation",
                tool_calls: [{ function: { name: "search" } }, { name: "search" }],
                toolCalls: [{ toolName: "notify" }],
              },
            ],
          },
        ],
      })?.toolCalls,
    ).toEqual([
      { name: "notify", index: 0 },
      { name: "search", index: 1 },
      { name: "search", index: 2 },
    ]);
  });

  it("returns undefined when the session has no traces", () => {
    expect(extractLangfuseEnrichment({ id: "session-1", traces: [] })).toBeUndefined();
    expect(extractLangfuseEnrichment(undefined)).toBeUndefined();
  });
});

describe("extractToolCalls via extractLangfuseEnrichment", () => {
  it("orders tool calls by startTime rather than alphabetically", () => {
    const payload = {
      id: "trace-1",
      observations: [
        { id: "o1", type: "TOOL", name: "search", startTime: "2026-08-19T10:00:02.000Z" },
        { id: "o2", type: "TOOL", name: "calendar.create", startTime: "2026-08-19T10:00:01.000Z" },
      ],
    };

    const enrichment = extractLangfuseEnrichment(payload);

    expect(enrichment?.toolCalls.map((c) => c.name)).toEqual(["calendar.create", "search"]);
    expect(enrichment?.toolCalls.map((c) => c.index)).toEqual([0, 1]);
  });

  it("preserves duplicate tool calls instead of collapsing them", () => {
    const payload = {
      id: "trace-1",
      observations: [
        { id: "o1", type: "TOOL", name: "search", startTime: "2026-08-19T10:00:01.000Z" },
        { id: "o2", type: "TOOL", name: "search", startTime: "2026-08-19T10:00:02.000Z" },
        { id: "o3", type: "TOOL", name: "search", startTime: "2026-08-19T10:00:03.000Z" },
      ],
    };

    const enrichment = extractLangfuseEnrichment(payload);

    expect(enrichment?.toolCalls).toHaveLength(3);
  });

  it("keeps payload order when startTime is absent", () => {
    const payload = {
      id: "trace-1",
      observations: [
        { id: "o1", type: "TOOL", name: "zebra" },
        { id: "o2", type: "TOOL", name: "apple" },
      ],
    };

    const enrichment = extractLangfuseEnrichment(payload);

    expect(enrichment?.toolCalls.map((c) => c.name)).toEqual(["zebra", "apple"]);
  });

  it("reads args from an observation input object", () => {
    const payload = {
      id: "trace-1",
      observations: [
        {
          id: "o1",
          type: "TOOL",
          name: "calendar.create",
          input: { title: "Standup", tz: "UTC" },
        },
      ],
    };

    const enrichment = extractLangfuseEnrichment(payload);

    expect(enrichment?.toolCalls[0]?.args).toEqual({ title: "Standup", tz: "UTC" });
  });

  it("parses args from a JSON string in function.arguments", () => {
    const payload = {
      id: "trace-1",
      observations: [
        {
          id: "o1",
          type: "GENERATION",
          name: "llm",
          toolCalls: [{ function: { name: "calendar.create", arguments: '{"title":"Standup"}' } }],
        },
      ],
    };

    const enrichment = extractLangfuseEnrichment(payload);

    expect(enrichment?.toolCalls[0]?.name).toBe("calendar.create");
    expect(enrichment?.toolCalls[0]?.args).toEqual({ title: "Standup" });
  });

  it("returns an empty array, not undefined, when a trace has no tool calls", () => {
    const payload = {
      id: "trace-1",
      observations: [{ id: "o1", type: "GENERATION", name: "llm" }],
    };

    const enrichment = extractLangfuseEnrichment(payload);

    expect(enrichment).toBeDefined();
    expect(enrichment?.toolCalls).toEqual([]);
  });

  it("captures a tool error when the observation reports one", () => {
    const payload = {
      id: "trace-1",
      observations: [
        { id: "o1", type: "TOOL", name: "email.send", level: "ERROR", statusMessage: "smtp down" },
      ],
    };

    const enrichment = extractLangfuseEnrichment(payload);

    expect(enrichment?.toolCalls[0]?.error).toBe("smtp down");
  });

  it("detects a tool observation from the OTel attribute when the type says SPAN", () => {
    const payload = {
      id: "trace-1",
      observations: [
        {
          id: "o1",
          type: "SPAN",
          name: "bash",
          metadata: { attributes: { "langfuse.observation.type": "tool" } },
          input: { command: "ls" },
          startTime: "2026-08-19T10:00:01.000Z",
        },
      ],
    };

    const enrichment = extractLangfuseEnrichment(payload);

    expect(enrichment?.toolCalls.map((c) => c.name)).toEqual(["bash"]);
    expect(enrichment?.toolCalls[0]?.args).toEqual({ command: "ls" });
  });

  it("matches the OTel attribute case-insensitively", () => {
    const payload = {
      id: "trace-1",
      observations: [
        {
          id: "o1",
          type: "SPAN",
          name: "write",
          metadata: { attributes: { "langfuse.observation.type": "TOOL" } },
        },
      ],
    };

    expect(extractLangfuseEnrichment(payload)?.toolCalls.map((c) => c.name)).toEqual(["write"]);
  });

  it("ignores a SPAN whose OTel attribute is not a tool", () => {
    const payload = {
      id: "trace-1",
      observations: [
        {
          id: "o1",
          type: "SPAN",
          name: "internal-step",
          metadata: { attributes: { "langfuse.observation.type": "span" } },
        },
      ],
    };

    expect(extractLangfuseEnrichment(payload)?.toolCalls).toEqual([]);
  });

  it("ignores a tool-typed observation that has no name", () => {
    const payload = {
      id: "trace-1",
      observations: [
        {
          id: "o1",
          type: "SPAN",
          metadata: { attributes: { "langfuse.observation.type": "tool" } },
        },
      ],
    };

    expect(extractLangfuseEnrichment(payload)?.toolCalls).toEqual([]);
  });
});

describe("LangfuseTraceSource lookup", () => {
  it("is undefined when Langfuse is not configured", () => {
    expect(LangfuseTraceSource.fromSettings(undefined, {})).toBeUndefined();
  });

  it("is undefined when settings disable it, even with a fully configured environment", () => {
    expect(
      LangfuseTraceSource.fromSettings(
        { enabled: false },
        {
          LANGFUSE_HOST: "http://langfuse.local",
          LANGFUSE_PUBLIC_KEY: "pk",
          LANGFUSE_SECRET_KEY: "sk",
        },
      ),
    ).toBeUndefined();
  });

  it("authenticates and queries the session traces endpoint", async () => {
    const stub = await stubSession(
      { data: [{ id: "trace-1", sessionId: "session-1" }] },
      {
        id: "trace-1",
        url: "http://langfuse.local/project/traces/trace-1",
        totalCost: 0.012,
        usage: { input: 10, output: 5, total: 15 },
        observations: [{ id: "obs-1", type: "tool", name: "calendar.create" }],
      },
    );

    const record = await new LangfuseTraceSource(config(stub.baseUrl), undefined, {
      waitMs: 0,
    }).resolve("session-1");

    expect(stub.requests).toHaveLength(2);
    expect(stub.requests[0]?.url).toContain("/api/public/traces");
    expect(stub.requests[0]?.url).toContain("sessionId=session-1");
    expect(stub.requests[1]?.url).toContain("/api/public/traces/trace-1");
    expect(stub.requests[0]?.authorization).toBe(
      `Basic ${Buffer.from("pk-test:sk-test").toString("base64")}`,
    );
    expect(record).toEqual({
      traceId: "trace-1",
      traceUrl: "http://langfuse.local/project/traces/trace-1",
      traceCount: 1,
      costUsd: 0.012,
      inputTokens: 10,
      outputTokens: 5,
      totalTokens: 15,
      toolCalls: [{ name: "calendar.create", index: 0 }],
      resolvedVia: "session",
    });
  });

  it("reads figures from trace detail observations", async () => {
    const stub = await stubSession(
      { data: [{ id: "trace-1", sessionId: "session-1" }] },
      {
        id: "trace-1",
        sessionId: "session-1",
        observations: [
          {
            id: "obs-1",
            traceId: "trace-1",
            type: "GENERATION",
            name: "llm-call",
            inputUsage: 12,
            outputUsage: 4,
            totalUsage: 16,
            totalCost: 0.007,
          },
          { id: "obs-2", traceId: "trace-1", type: "TOOL", name: "calendar.create" },
        ],
      },
    );

    const record = await new LangfuseTraceSource(config(stub.baseUrl), undefined, {
      waitMs: 0,
    }).resolve("session-1");

    expect(stub.requests).toHaveLength(2);
    expect(record).toMatchObject({
      traceId: "trace-1",
      traceUrl: `${stub.baseUrl}/trace/trace-1`,
      costUsd: 0.007,
      inputTokens: 12,
      outputTokens: 4,
      totalTokens: 16,
      toolCalls: [{ name: "calendar.create", index: 0 }],
    });
  });

  it("polls until an asynchronously ingested trace appears", async () => {
    const stub = await stubSession(
      { id: "session-1", traces: [] },
      { data: [{ id: "trace-1", sessionId: "session-1" }] },
      { id: "trace-1", totalCost: 0.004 },
    );

    const record = await new LangfuseTraceSource(config(stub.baseUrl), undefined, {
      waitMs: 2000,
      initialBackoffMs: 1,
    }).resolve("session-1");

    expect(stub.requests.length).toBeGreaterThanOrEqual(2);
    expect(record?.costUsd).toBe(0.004);
  });

  it("tries once immediately before waiting for the remaining initial delay", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-30T00:00:10.000Z"));
    const calls: number[] = [];
    const startedAt = Date.now() - 5000;

    const source = new LangfuseTraceSource(
      config("http://langfuse.local"),
      pollingFetch(calls, () => calls.length > 1),
      { initialDelayMs: 8000, waitMs: 10000, initialBackoffMs: 1000 },
    );
    const promise = source.resolve("session-1", { startedAt });

    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toEqual([Date.parse("2026-07-30T00:00:10.000Z")]);
    await vi.advanceTimersByTimeAsync(2999);
    expect(calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    await expect(promise).resolves.toMatchObject({ costUsd: 0.004 });
    // 5s of the 8s ingestion delay was spent running the scenario, so only 3s remained.
    expect(calls[1]).toBe(startedAt + 8000);
  });

  it("does not add initial delay when scenario runtime already consumed it", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-30T00:00:10.000Z"));
    const calls: number[] = [];

    const source = new LangfuseTraceSource(
      config("http://langfuse.local"),
      pollingFetch(calls, () => true),
      { initialDelayMs: 8000, waitMs: 15000, initialBackoffMs: 1000 },
    );
    const promise = source.resolve("session-1", { startedAt: Date.now() - 9000 });

    await vi.advanceTimersByTimeAsync(0);
    await expect(promise).resolves.toMatchObject({ costUsd: 0.004 });
    expect(calls).toEqual([Date.parse("2026-07-30T00:00:10.000Z")]);
  });

  it("carries initialDelayMs from settings through fromSettings", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-30T00:00:10.000Z"));
    const calls: number[] = [];
    const startedAt = Date.now();
    vi.stubGlobal(
      "fetch",
      pollingFetch(calls, () => calls.length > 1),
    );

    const source = LangfuseTraceSource.fromSettings({
      host: "http://langfuse.local",
      publicKey: "pk-test",
      secretKey: "sk-test",
      initialDelayMs: 6000,
      waitMs: 20000,
    });
    const promise = source?.resolve("session-1", { startedAt });

    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(6000);
    await expect(promise).resolves.toMatchObject({ costUsd: 0.004 });
    expect(calls[1]).toBe(startedAt + 6000);
    vi.unstubAllGlobals();
  });

  it("uses exponential backoff between lookup attempts", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-30T00:00:00.000Z"));
    const calls: number[] = [];

    const source = new LangfuseTraceSource(
      config("http://langfuse.local"),
      pollingFetch(calls, () => calls.length >= 4),
      { waitMs: 20000, initialBackoffMs: 1000 },
    );
    const promise = source.resolve("session-1");

    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(1000);
    await vi.advanceTimersByTimeAsync(2000);
    await vi.advanceTimersByTimeAsync(4000);
    await expect(promise).resolves.toMatchObject({ costUsd: 0.004 });

    expect(calls).toEqual([
      Date.parse("2026-07-30T00:00:00.000Z"),
      Date.parse("2026-07-30T00:00:01.000Z"),
      Date.parse("2026-07-30T00:00:03.000Z"),
      Date.parse("2026-07-30T00:00:07.000Z"),
    ]);
  });

  it("keeps polling after a slow scenario already exceeded waitMs from scenario start", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-30T00:01:00.000Z"));
    const calls: number[] = [];

    const source = new LangfuseTraceSource(
      config("http://langfuse.local"),
      pollingFetch(calls, () => calls.length > 1),
      { waitMs: 1000, initialDelayMs: 8000, initialBackoffMs: 100 },
    );
    const promise = source.resolve("session-1", { startedAt: Date.now() - 30000 });

    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(100);
    await expect(promise).resolves.toMatchObject({ costUsd: 0.004 });
  });

  it("uses a fresh timeout signal for each trace lookup request", async () => {
    const signals = new Set<AbortSignal | null | undefined>();

    const source = new LangfuseTraceSource(
      config("http://langfuse.local"),
      (async (url: string, init?: RequestInit) => {
        signals.add(init?.signal);
        if (String(url).includes("/api/public/traces/trace-1")) {
          return { ok: true, status: 200, json: async () => ({ id: "trace-1", totalCost: 0.002 }) };
        }
        if (String(url).includes("/api/public/traces/trace-2")) {
          return { ok: true, status: 200, json: async () => ({ id: "trace-2", totalCost: 0.003 }) };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({ data: [{ id: "trace-1" }, { id: "trace-2" }] }),
        };
      }) as unknown as typeof fetch,
      { waitMs: 0 },
    );

    await expect(source.resolve("session-1")).resolves.toMatchObject({
      traceCount: 2,
      costUsd: 0.005,
    });
    expect(signals.size).toBe(3);
  });

  it("keeps polling when a trace detail is listed before it is readable", async () => {
    const stub = await stubSession(
      { data: [{ id: "trace-1" }] },
      { status: 404 },
      { data: [{ id: "trace-1" }] },
      { id: "trace-1", totalCost: 0.004 },
    );

    const record = await new LangfuseTraceSource(config(stub.baseUrl), undefined, {
      waitMs: 2000,
      initialBackoffMs: 1,
    }).resolve("session-1");

    expect(record?.costUsd).toBe(0.004);
  });

  it("resolves to undefined when no trace is ingested within waitMs", async () => {
    const stub = await stubSession({ data: [] });

    const record = await new LangfuseTraceSource(config(stub.baseUrl), undefined, {
      waitMs: 0,
    }).resolve("session-1");

    expect(record).toBeUndefined();
    expect(stub.requests).toHaveLength(1);
    expect(stub.requests[0]?.url).toContain("/api/public/traces");
    expect(stub.requests[0]?.url).toContain("sessionId=session-1");
  });

  it("throws on a non-404 lookup failure so the runner can record it", async () => {
    const stub = await stubSession({ status: 503 });

    await expect(
      new LangfuseTraceSource(config(stub.baseUrl), undefined, { waitMs: 0 }).resolve("session-1"),
    ).rejects.toThrow("Langfuse lookup failed with status 503");
  });

  it("propagates an aborted lookup as a rejection", async () => {
    const source = new LangfuseTraceSource(
      config("http://127.0.0.1:9"),
      ((_url: string, init?: { signal?: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
        })) as unknown as typeof fetch,
      { timeoutMs: 10, waitMs: 0 },
    );

    await expect(source.resolve("session-1")).rejects.toThrow("aborted");
  });

  it("resolves to undefined when the session listing 404s before the traces exist", async () => {
    const stub = await stubSession({ status: 404 }, { traces: [] });

    await expect(
      new LangfuseTraceSource(config(stub.baseUrl), undefined, { waitMs: 0 }).resolve("session-1"),
    ).resolves.toBeUndefined();
  });

  it("resolves to undefined when a listed trace detail 404s", async () => {
    const stub = await stubSession({ data: [] }, { status: 404 });

    await expect(
      new LangfuseTraceSource(config(stub.baseUrl), undefined, { waitMs: 0 }).resolve("session-1"),
    ).resolves.toBeUndefined();
  });

  it("resolves directly by trace id with a single fetch call, no session polling", async () => {
    const calls: string[] = [];
    const fetchImpl = (async (url: string | URL) => {
      calls.push(String(url));
      return {
        ok: true,
        status: 200,
        json: async () => ({ id: "trace-9", totalCost: 0.01 }),
      };
    }) as unknown as typeof fetch;

    const source = new LangfuseTraceSource(config("http://langfuse.local"), fetchImpl, {
      waitMs: 0,
    });

    const record = await source.resolve("session-1", { traceId: "trace-9" });

    expect(record).toMatchObject({ traceId: "trace-9", resolvedVia: "traceparent" });
    expect(calls).toEqual(["http://langfuse.local/api/public/traces/trace-9"]);
  });

  it("falls back to the session lookup when the direct trace-id lookup 404s", async () => {
    const fetchImpl = (async (url: string | URL) => {
      const target = String(url);
      if (target.includes("/api/public/traces/trace-missing")) {
        return { ok: false, status: 404, json: async () => ({}) };
      }
      if (target.includes("/api/public/traces?")) {
        return { ok: true, status: 200, json: async () => ({ data: [{ id: "trace-found" }] }) };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ id: "trace-found", totalCost: 0.02 }),
      };
    }) as unknown as typeof fetch;

    const source = new LangfuseTraceSource(config("http://langfuse.local"), fetchImpl, {
      waitMs: 0,
    });

    const record = await source.resolve("session-1", { traceId: "trace-missing" });

    expect(record).toMatchObject({ traceId: "trace-found", resolvedVia: "session" });
  });

  it("falls back to the session lookup when the direct trace-id lookup fails with a non-404 error", async () => {
    const fetchImpl = (async (url: string | URL) => {
      const target = String(url);
      if (target.includes("/api/public/traces/trace-broken")) {
        return { ok: false, status: 500, json: async () => ({}) };
      }
      if (target.includes("/api/public/traces?")) {
        return { ok: true, status: 200, json: async () => ({ data: [{ id: "trace-found" }] }) };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ id: "trace-found", totalCost: 0.02 }),
      };
    }) as unknown as typeof fetch;

    const source = new LangfuseTraceSource(config("http://langfuse.local"), fetchImpl, {
      waitMs: 0,
    });

    const record = await source.resolve("session-1", { traceId: "trace-broken" });

    expect(record).toMatchObject({ traceId: "trace-found", resolvedVia: "session" });
  });

  it("marks resolvedVia as session when no traceId is given at all", async () => {
    const fetchImpl = (async (url: string | URL) => {
      const target = String(url);
      if (target.includes("/api/public/traces?")) {
        return { ok: true, status: 200, json: async () => ({ data: [{ id: "trace-found" }] }) };
      }
      return { ok: true, status: 200, json: async () => ({ id: "trace-found", totalCost: 0.02 }) };
    }) as unknown as typeof fetch;

    const source = new LangfuseTraceSource(config("http://langfuse.local"), fetchImpl, {
      waitMs: 0,
    });

    const record = await source.resolve("session-1");

    expect(record).toMatchObject({ resolvedVia: "session" });
  });
});

describe("extractLangfuseEnrichmentsPerTrace", () => {
  it("returns one enrichment per distinct traceId in a v2 observations payload", () => {
    const payload = {
      data: [
        {
          traceId: "trace-a",
          type: "TOOL",
          name: "search",
          input: { query: "x" },
          startTime: "2026-08-21T00:00:00.000Z",
          usage: { input: 10, output: 5 },
        },
        {
          traceId: "trace-b",
          type: "TOOL",
          name: "book",
          startTime: "2026-08-21T00:00:01.000Z",
          usage: { input: 20, output: 8 },
        },
      ],
    };

    const enrichments = extractLangfuseEnrichmentsPerTrace(payload);
    expect(enrichments).toHaveLength(2);

    const byTrace = new Map(enrichments.map((e) => [e.traceId, e]));
    expect(byTrace.get("trace-a")?.toolCalls.map((c) => c.name)).toEqual(["search"]);
    expect(byTrace.get("trace-a")?.inputTokens).toBe(10);
    expect(byTrace.get("trace-b")?.toolCalls.map((c) => c.name)).toEqual(["book"]);
    expect(byTrace.get("trace-b")?.inputTokens).toBe(20);
    expect(byTrace.get("trace-a")?.traceCount).toBe(1);
  });

  it("returns an empty array for a payload with no traces", () => {
    expect(extractLangfuseEnrichmentsPerTrace({ data: [] })).toEqual([]);
  });
});

async function stubObservations(payload: unknown): Promise<StubbedServer> {
  const requests: StubbedServer["requests"] = [];
  server = createServer((req, res) => {
    requests.push({ url: req.url, authorization: req.headers.authorization });
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(payload));
  });
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  const address = server!.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return { baseUrl: `http://127.0.0.1:${port}`, requests };
}

describe("LangfuseTracePopulationSource", () => {
  it("fetches and converts each trace into a Trajectory", async () => {
    const { baseUrl, requests } = await stubObservations({
      data: [
        {
          traceId: "trace-a",
          type: "TOOL",
          name: "search",
          startTime: "2026-08-21T00:00:00.000Z",
        },
        {
          traceId: "trace-b",
          type: "TOOL",
          name: "book",
          startTime: "2026-08-21T00:00:01.000Z",
        },
      ],
    });

    const source = new LangfuseTracePopulationSource({
      baseUrl,
      publicKey: "pk",
      secretKey: "sk",
    });
    const trajectories = await source.fetch({ since: "24h" });

    expect(trajectories).toHaveLength(2);
    expect(trajectories.every((t) => t.source === "trace")).toBe(true);
    expect(trajectories.map((t) => t.toolCalls?.[0]?.name).sort()).toEqual(["book", "search"]);
    expect(requests[0]?.url).toContain("/api/public/v2/observations");
    expect(requests[0]?.authorization).toMatch(/^Basic /);
  });

  it("throws when the response is not ok", async () => {
    server = createServer((_req, res) => {
      res.writeHead(500);
      res.end("boom");
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const address = server!.address();
    const port = typeof address === "object" && address ? address.port : 0;

    const source = new LangfuseTracePopulationSource({
      baseUrl: `http://127.0.0.1:${port}`,
      publicKey: "pk",
      secretKey: "sk",
    });
    await expect(source.fetch({ since: "24h" })).rejects.toThrow(
      new RegExp(`status 500 \\(127\\.0\\.0\\.1:${port}\\)`),
    );
  });

  it("follows meta.cursor across pages until the cursor is exhausted", async () => {
    const { baseUrl, requests } = await stubSession(
      {
        data: [
          { traceId: "trace-1", type: "TOOL", name: "a", startTime: "2026-08-21T00:00:03.000Z" },
          { traceId: "trace-1", type: "TOOL", name: "b", startTime: "2026-08-21T00:00:02.000Z" },
        ],
        meta: { cursor: "cursor-1" },
      },
      {
        data: [
          { traceId: "trace-2", type: "TOOL", name: "c", startTime: "2026-08-21T00:00:01.000Z" },
        ],
        // No meta.cursor at all: the cursor is genuinely exhausted here.
      },
    );

    const source = new LangfuseTracePopulationSource({
      baseUrl,
      publicKey: "pk",
      secretKey: "sk",
    });
    const trajectories = await source.fetch({ since: "24h" });

    expect(requests).toHaveLength(2);
    expect(requests[0]?.url).toContain("limit=100");
    // Page 1 already returned 2 rows toward the default limit of 100, so
    // page 2 should only ask for the remaining 98.
    expect(requests[1]?.url).toContain("limit=98");
    expect(requests[1]?.url).toContain("cursor=cursor-1");
    expect(trajectories).toHaveLength(2);
    const byTraceToolCount = trajectories.map((t) => t.toolCalls?.length ?? 0).sort();
    expect(byTraceToolCount).toEqual([1, 2]);
  });

  it("merges a single trace's observations when they straddle a page boundary, dropping nothing once the cursor exhausts naturally", async () => {
    const { baseUrl, requests } = await stubSession(
      {
        data: [
          {
            traceId: "trace-1",
            type: "TOOL",
            name: "search",
            startTime: "2026-08-21T00:00:02.000Z",
          },
        ],
        meta: { cursor: "cursor-1" },
      },
      {
        data: [
          {
            traceId: "trace-1",
            type: "TOOL",
            name: "book",
            startTime: "2026-08-21T00:00:01.000Z",
          },
        ],
        // No meta.cursor: the cursor genuinely exhausts on page 2, so nothing
        // should be dropped even though every row belongs to trace-1.
      },
    );

    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const source = new LangfuseTracePopulationSource({
      baseUrl,
      publicKey: "pk",
      secretKey: "sk",
    });
    const trajectories = await source.fetch({ since: "24h" });

    expect(requests).toHaveLength(2);
    expect(trajectories).toHaveLength(1);
    expect(trajectories[0]?.toolCalls?.map((c) => c.name).sort()).toEqual(["book", "search"]);
    expect(errorSpy).not.toHaveBeenCalled();
    errorSpy.mockRestore();
  });

  it("drops the last, potentially-partial trace when the requested limit is reached before the cursor is exhausted", async () => {
    const { baseUrl, requests } = await stubSession({
      data: [
        { traceId: "trace-a", type: "TOOL", name: "a1", startTime: "2026-08-21T00:00:03.000Z" },
        { traceId: "trace-a", type: "TOOL", name: "a2", startTime: "2026-08-21T00:00:02.000Z" },
        // trace-b is last in the (startTime-descending) page, so it is the
        // one at risk of continuing into an unfetched page and must be
        // dropped once the requested limit is reached.
        { traceId: "trace-b", type: "TOOL", name: "b1", startTime: "2026-08-21T00:00:01.000Z" },
      ],
      meta: { cursor: "cursor-1" },
    });

    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const source = new LangfuseTracePopulationSource({
      baseUrl,
      publicKey: "pk",
      secretKey: "sk",
    });
    const trajectories = await source.fetch({ since: "24h", limit: 3 });

    expect(requests).toHaveLength(1);
    expect(trajectories).toHaveLength(1);
    expect(trajectories[0]?.toolCalls?.map((c) => c.name)).toEqual(["a2", "a1"]);
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(errorSpy.mock.calls[0]?.[0]).toMatch(/^WARNING:.*trace-b/);
    errorSpy.mockRestore();
  });

  it("drops the last, potentially-partial trace when the safety cap of requests is reached", async () => {
    const pages = Array.from({ length: 25 }, (_, i) => ({
      data: [
        {
          traceId: `trace-${i}`,
          type: "TOOL",
          name: `tool-${i}`,
          startTime: `2026-08-21T00:${String(59 - i).padStart(2, "0")}:00.000Z`,
        },
      ],
      meta: { cursor: `cursor-${i}` },
    }));
    const { baseUrl, requests } = await stubSession(...pages);

    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const source = new LangfuseTracePopulationSource({
      baseUrl,
      publicKey: "pk",
      secretKey: "sk",
    });
    // Default limit (100) is never reached because each page only contributes
    // one row, so the loop only stops via the 20-request safety cap.
    const trajectories = await source.fetch({ since: "24h" });

    expect(requests).toHaveLength(20);
    // 20 distinct traces fetched, minus the last (potentially-partial) one dropped.
    expect(trajectories).toHaveLength(19);
    expect(trajectories.some((t) => t.toolCalls?.[0]?.name === "tool-19")).toBe(false);
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(errorSpy.mock.calls[0]?.[0]).toMatch(/^WARNING:/);
    errorSpy.mockRestore();
  });

  it("drops the ambiguous trailing record itself when it carries no traceId to group by", async () => {
    const { baseUrl } = await stubSession({
      data: [
        { traceId: "trace-a", type: "TOOL", name: "a1", startTime: "2026-08-21T00:00:02.000Z" },
        // Last row in the page has no traceId at all: fail safe by dropping
        // this record instead of the less-safe default of keeping it.
        { type: "TOOL", name: "untraced", startTime: "2026-08-21T00:00:01.000Z" },
      ],
      meta: { cursor: "cursor-1" },
    });

    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const source = new LangfuseTracePopulationSource({
      baseUrl,
      publicKey: "pk",
      secretKey: "sk",
    });
    const trajectories = await source.fetch({ since: "24h", limit: 2 });

    expect(trajectories).toHaveLength(1);
    expect(trajectories[0]?.toolCalls?.map((c) => c.name)).toEqual(["a1"]);
    expect(errorSpy).toHaveBeenCalledTimes(1);
    errorSpy.mockRestore();
  });

  it("stops immediately when a page returns an empty data array with a cursor, instead of burning the full safety cap", async () => {
    const { baseUrl, requests } = await stubSession({
      data: [],
      meta: { cursor: "cursor-1" },
    });

    const source = new LangfuseTracePopulationSource({
      baseUrl,
      publicKey: "pk",
      secretKey: "sk",
    });
    const trajectories = await source.fetch({ since: "24h" });

    expect(requests).toHaveLength(1);
    expect(trajectories).toEqual([]);
  });
});

describe("buildV2ObservationsUrl", () => {
  const config = { baseUrl: "https://cloud.langfuse.com", publicKey: "pk", secretKey: "sk" };
  const now = new Date("2026-08-21T12:00:00.000Z");

  it("always sets fromStartTime/toStartTime, fields, and limit", () => {
    const url = buildV2ObservationsUrl(config, { since: "24h" }, now);
    expect(url.pathname).toBe("/api/public/v2/observations");
    expect(url.searchParams.get("fromStartTime")).toBe("2026-08-20T12:00:00.000Z");
    expect(url.searchParams.get("toStartTime")).toBe("2026-08-21T12:00:00.000Z");
    expect(url.searchParams.get("fields")).toBe("core,basic,io,trace_context,metadata,usage");
    expect(url.searchParams.get("limit")).toBe("100");
  });

  it("respects an explicit until and limit", () => {
    const url = buildV2ObservationsUrl(
      config,
      { since: "7d", until: "2026-08-21T00:00:00.000Z", limit: 25 },
      now,
    );
    expect(url.searchParams.get("toStartTime")).toBe("2026-08-21T00:00:00.000Z");
    expect(url.searchParams.get("limit")).toBe("25");
  });

  it("adds userId, name, and tags all as filter conditions", () => {
    const url = buildV2ObservationsUrl(
      config,
      { since: "24h", name: "checkout-agent", tags: ["prod", "canary"], userId: "user-1" },
      now,
    );
    expect(url.searchParams.has("userId")).toBe(false);
    const filter = JSON.parse(url.searchParams.get("filter")!);
    expect(filter).toEqual([
      { type: "string", column: "traceName", operator: "=", value: "checkout-agent" },
      { type: "arrayOptions", column: "tags", operator: "any of", value: ["prod", "canary"] },
      { type: "string", column: "userId", operator: "=", value: "user-1" },
    ]);
  });

  it("omits the filter param entirely when neither name, tags, nor userId are set", () => {
    const url = buildV2ObservationsUrl(config, { since: "24h" }, now);
    expect(url.searchParams.has("filter")).toBe(false);
  });
});

describe("extractLangfuseEnrichmentsPerTrace", () => {
  it("returns one enrichment per distinct traceId in a v2 observations payload", () => {
    const payload = {
      data: [
        {
          traceId: "trace-a",
          type: "TOOL",
          name: "search",
          input: { query: "x" },
          startTime: "2026-08-21T00:00:00.000Z",
          usage: { input: 10, output: 5 },
        },
        {
          traceId: "trace-b",
          type: "TOOL",
          name: "book",
          startTime: "2026-08-21T00:00:01.000Z",
          usage: { input: 20, output: 8 },
        },
      ],
    };

    const enrichments = extractLangfuseEnrichmentsPerTrace(payload);
    expect(enrichments).toHaveLength(2);

    const byTrace = new Map(enrichments.map((e) => [e.traceId, e]));
    expect(byTrace.get("trace-a")?.toolCalls.map((c) => c.name)).toEqual(["search"]);
    expect(byTrace.get("trace-a")?.inputTokens).toBe(10);
    expect(byTrace.get("trace-b")?.toolCalls.map((c) => c.name)).toEqual(["book"]);
    expect(byTrace.get("trace-b")?.inputTokens).toBe(20);
    expect(byTrace.get("trace-a")?.traceCount).toBe(1);
  });

  it("returns an empty array for a payload with no traces", () => {
    expect(extractLangfuseEnrichmentsPerTrace({ data: [] })).toEqual([]);
  });
});
