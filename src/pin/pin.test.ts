import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";
import { afterEach, describe, expect, it } from "vitest";
import { Verdict, type RunResult, type ScenarioResult } from "../core/types.js";
import { JsonRunHistoryStore } from "../history/index.js";
import { createIrisMockAgent } from "../mock/irisMockAgent.js";
import { runScenario } from "../runner/index.js";
import { normalizeScenario } from "../scenario/index.js";
import type { TraceSource } from "../trace/index.js";
import { buildPinnedScenario, formatRedactionCounts, selectRunScenario } from "./index.js";
import { redactText } from "./redact.js";
import { resolvePinInput } from "./resolve.js";

let dir: string | undefined;
afterEach(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
  dir = undefined;
});

function result(id: string, verdict: Verdict, user = "Where is my order 1234?"): ScenarioResult {
  return {
    scenarioId: id,
    scenarioName: id,
    verdict,
    scores:
      verdict === Verdict.Fail
        ? [
            {
              name: "tool_called:lookup",
              verdict: Verdict.Fail,
              reason: "never called",
              metadata: {},
            },
          ]
        : [],
    turns: [
      {
        index: 0,
        user,
        response: { text: "It ships tomorrow." },
        startedAt: "2026-12-16T00:00:00Z",
        assertions: [],
      },
    ],
    startedAt: "2026-12-16T00:00:00Z",
    completedAt: "2026-12-16T00:00:01Z",
    metrics: {},
    metadata: {
      langfuse: {
        status: "enriched",
        traceUrl: "https://lf/trace/t1",
        toolCalls: ["lookup", "reply"],
      },
    },
  };
}

function run(results: ScenarioResult[]): RunResult {
  return {
    runId: "11111111-1111-4111-8111-111111111111",
    verdict: Verdict.Fail,
    results,
    startedAt: "2026-12-16T00:00:00Z",
    completedAt: "2026-12-16T00:00:01Z",
    summary: { total: results.length, passed: 0, failed: 1, needsReview: 0, errors: 0 },
    metadata: {},
  };
}

describe("redactText", () => {
  it("redacts emails, phones, tokens, keys and card numbers, and leaves ordinary numbers", () => {
    const input =
      "mail jane.doe@example.com or call +1 (415) 555-0132; Bearer abcdef1234567890; key sk-abcdefghijklmnop1234; card 4242 4242 4242 4242; order 1234567890 on 2026-12-16; password=hunter22";
    const { text, counts } = redactText(input);
    expect(text).toContain("[REDACTED_EMAIL]");
    expect(text).toContain("[REDACTED_PHONE]");
    expect(text).toContain("[REDACTED_TOKEN]");
    expect(text).toContain("[REDACTED_API_KEY]");
    expect(text).toContain("[REDACTED_CARD]");
    expect(text).toContain("password=[REDACTED_SECRET]");
    expect(text).toContain("order 1234567890 on 2026-12-16");
    expect(text).not.toMatch(/jane\.doe|hunter22|4242/);
    expect(counts.EMAIL).toBe(1);
    expect(formatRedactionCounts(counts)).toMatch(/redacted/);
    expect(formatRedactionCounts({})).toMatch(/no secrets/);
  });

  it("redacts JWTs and private keys", () => {
    const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijk";
    expect(redactText(`t ${jwt}`).text).toBe("t [REDACTED_JWT]");
    expect(
      redactText("-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----").text,
    ).toBe("[REDACTED_PRIVATE_KEY]");
  });
});

describe("buildPinnedScenario", () => {
  const conversation = { userTurns: ["Mail me at a@b.co", "thanks"], finalResponse: "Done." };

  it("writes a loadable scenario that asserts nothing and stays at manual review", () => {
    const out = buildPinnedScenario({
      source: { kind: "trace", id: "abc123def4567890" },
      conversation,
      toolNames: ["lookup", "reply"],
      redact: true,
    });
    expect(out.id).toBe("pinned-abc123def4567890");
    expect(out.redactions.EMAIL).toBe(1);
    expect(out.yaml).toContain("# TODO(pin)");
    expect(out.yaml).toContain("[REDACTED_EMAIL]");

    const scenario = normalizeScenario(parse(out.yaml));
    expect(scenario.turns.map((turn) => turn.user)).toEqual([
      "Mail me at [REDACTED_EMAIL]",
      "thanks",
    ]);
    expect(scenario.expect.assertions).toEqual([]);
    expect(scenario.expect.manual).toMatchObject({ required: true });
    expect(scenario.tags).toContain("pinned");
    expect(scenario.metadata.pinnedFrom).toEqual({ traceId: "abc123def4567890" });
  });

  it("cannot be made to emit YAML by a tool name or id containing line breaks", () => {
    const out = buildPinnedScenario({
      source: { kind: "trace", id: "t\nevil: 1", traceUrl: "https://x/?token=abcd1234efgh" },
      conversation,
      toolNames: ["a\nexpect: {evil: true}", "b\u2028top: 1"],
      redact: true,
    });
    for (const line of out.yaml.split(/\r\n|[\n\r\u2028\u2029]/)) {
      expect(line).not.toMatch(/^(expect: \{evil|evil: 1|top: 1)/);
    }
    const scenario = normalizeScenario(parse(out.yaml));
    expect(scenario.expect.assertions).toEqual([]);
    expect(out.yaml).not.toContain("abcd1234efgh");
  });

  it("keeps text as is with redaction off, and honors a custom id", () => {
    const out = buildPinnedScenario({
      source: { kind: "trace", id: "t" },
      conversation,
      id: "my-case",
      redact: false,
    });
    expect(out.id).toBe("my-case");
    expect(out.yaml).toContain("a@b.co");
    expect(out.yaml).toContain("Redaction was OFF");
    expect(out.redactions).toEqual({});
  });

  it("round-trips awkward text (quotes, colons, newlines, YAML-looking input)", () => {
    const user = 'He said: "hi"\n- not: a list\n# not a comment';
    const out = buildPinnedScenario({
      source: { kind: "trace", id: "t" },
      conversation: { userTurns: [user] },
      redact: false,
    });
    expect(normalizeScenario(parse(out.yaml)).turns[0].user).toBe(user);
  });
});

describe("selectRunScenario", () => {
  it("picks the only failing scenario, requires --scenario when ambiguous", () => {
    const pass = result("a", Verdict.Pass);
    const fail = result("b", Verdict.Fail);
    expect(selectRunScenario([pass, fail], undefined).scenarioId).toBe("b");
    expect(selectRunScenario([pass, fail], "a").scenarioId).toBe("a");
    expect(() => selectRunScenario([fail, result("c", Verdict.Fail)], undefined)).toThrow(
      /--scenario/,
    );
    expect(() => selectRunScenario([pass], "zzz")).toThrow(/no scenario "zzz"/);
  });
});

describe("resolvePinInput", () => {
  it("pins a failed run, carrying failures and tool names", async () => {
    dir = await mkdtemp(join(tmpdir(), "pupil-pin-"));
    const store = new JsonRunHistoryStore({ dir });
    const recorded = run([result("refund/ab12cd34", Verdict.Fail), result("ok", Verdict.Pass)]);
    await store.writeRun(recorded);

    const input = await resolvePinInput({ id: recorded.runId, redact: true, store });
    const out = buildPinnedScenario(input);
    expect(input.source).toMatchObject({ kind: "run", scenarioId: "refund/ab12cd34" });
    expect(out.id).toBe("pinned-refund-ab12cd34");
    expect(out.yaml).toContain("tool_called:lookup: never called");
    expect(out.yaml).toContain("tool_order");
    normalizeScenario(parse(out.yaml));
  });

  it("pins a trace through the TraceSource, and explains an unreadable trace", async () => {
    dir = await mkdtemp(join(tmpdir(), "pupil-pin-"));
    const store = new JsonRunHistoryStore({ dir });
    const traceSource: TraceSource = {
      metadataKey: "mock",
      resolve: (_key, context) =>
        Promise.resolve(
          context?.traceId === "good"
            ? {
                traceId: "good",
                traceUrl: "https://lf/trace/good",
                traceCount: 1,
                toolCalls: [{ name: "lookup", index: 0 }],
                conversation: { userTurns: ["hello there"], finalResponse: "hi" },
              }
            : context?.traceId === "opaque"
              ? { traceId: "opaque", traceCount: 1 }
              : undefined,
        ),
    };
    const input = await resolvePinInput({ id: "good", redact: true, store, traceSource });
    expect(input.source).toMatchObject({
      kind: "trace",
      id: "good",
      traceUrl: "https://lf/trace/good",
    });
    expect(input.toolNames).toEqual(["lookup"]);

    await expect(
      resolvePinInput({ id: "opaque", redact: true, store, traceSource }),
    ).rejects.toThrow(/no readable user text/);
    await expect(resolvePinInput({ id: "nope", redact: true, store, traceSource })).rejects.toThrow(
      /No run or trace found/,
    );
    await expect(resolvePinInput({ id: "good", redact: true, store })).rejects.toThrow(
      /no trace backend is configured/,
    );
    await expect(
      resolvePinInput({ id: "good", from: "run", redact: true, store, traceSource }),
    ).rejects.toThrow(/No run "good"/);
  });

  it("a pinned trace runs as a scenario (needs_review until assertions are added)", async () => {
    const out = buildPinnedScenario({
      source: { kind: "trace", id: "prod-trace-1" },
      conversation: { userTurns: ["What is the refund window?"] },
      redact: true,
    });
    const pinned = normalizeScenario(parse(out.yaml));
    // `pupil run` applies the project driver preset (config.driver.preset) the same way.
    const scenario = { ...pinned, driver: { ...pinned.driver, preset: "iris-http" } };
    const mock = createIrisMockAgent({ port: 0 });
    const address = await mock.listen();
    try {
      const scored = await runScenario(scenario, {
        driverConfig: {
          baseUrl: `http://${address.host}:${address.port}`,
          originThreadTs: "pin-test",
        },
      });
      expect(scored.turns[0].response?.text).toContain("Mock Iris received");
      expect(scored.verdict).toBe(Verdict.NeedsReview);
    } finally {
      await mock.close();
    }
  });
});
