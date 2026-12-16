import { createServer, type Server } from "node:http";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createIrisMockAgent, type IrisMockAgent } from "../mock/irisMockAgent.js";
import { runScenario } from "../runner/index.js";
import { loadScenarios } from "../scenario/loader.js";
import type { Scenario } from "../core/types.js";
import { Verdict } from "../core/types.js";
import { RestDriver } from "./index.js";
import {
  createOpenAiChatPreset,
  createOpenAiResponsesPreset,
  OPENAI_CHAT_PRESET,
  OPENAI_RESPONSES_PRESET,
} from "./presets.js";

interface Seen {
  path: string;
  auth: string | undefined;
  body: Record<string, unknown>;
}

let stub: Server | undefined;
let mock: IrisMockAgent | undefined;

afterEach(async () => {
  await new Promise<void>((resolve) => (stub ? stub.close(() => resolve()) : resolve()));
  stub = undefined;
  await mock?.close();
  mock = undefined;
});

/** Local stub that answers like an OpenAI-compatible server and records requests. */
async function startStub(
  options: { failFirst?: number } = {},
): Promise<{ baseUrl: string; seen: Seen[] }> {
  const seen: Seen[] = [];
  let failures = options.failFirst ?? 0;
  stub = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf-8")) as Record<string, unknown>;
      seen.push({ path: req.url ?? "", auth: req.headers.authorization, body });
      if (failures > 0) {
        failures -= 1;
        res.writeHead(500, { "content-type": "application/json" });
        res.end("{}");
        return;
      }
      const turns = ((body.messages ?? body.input) as Array<{ role: string }>).filter(
        (m) => m.role === "user",
      ).length;
      const text = `reply ${turns}`;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify(
          req.url === "/v1/responses"
            ? { output: [{ type: "message", content: [{ type: "output_text", text }] }] }
            : { choices: [{ message: { role: "assistant", content: text } }] },
        ),
      );
    });
  });
  await new Promise<void>((resolve) => stub?.listen(0, "127.0.0.1", resolve));
  const address = stub.address() as { port: number };
  return { baseUrl: `http://127.0.0.1:${address.port}/v1`, seen };
}

describe("openai-chat preset", () => {
  it("re-sends the full message history with the system prompt each turn", async () => {
    const { baseUrl, seen } = await startStub();
    const driver = new RestDriver(
      createOpenAiChatPreset({ baseUrl, model: "m1", systemPrompt: "Be brief.", env: {} }),
    );

    const conversation = await driver.createConversation();
    const first = await driver.send(conversation, "hi");
    const second = await driver.send(conversation, "again");

    expect([first.text, second.text]).toEqual(["reply 1", "reply 2"]);
    expect(seen.map((s) => s.path)).toEqual(["/v1/chat/completions", "/v1/chat/completions"]);
    expect(seen[0]?.body).toEqual({
      model: "m1",
      messages: [
        { role: "system", content: "Be brief." },
        { role: "user", content: "hi" },
      ],
    });
    expect(seen[1]?.body.messages).toEqual([
      { role: "system", content: "Be brief." },
      { role: "user", content: "hi" },
      { role: "assistant", content: "reply 1" },
      { role: "user", content: "again" },
    ]);
  });

  it("keeps conversations independent and forgets closed ones", async () => {
    const { baseUrl, seen } = await startStub();
    const driver = new RestDriver(createOpenAiChatPreset({ baseUrl, env: {} }));
    const a = await driver.createConversation();
    const b = await driver.createConversation();
    await driver.send(a, "one");
    await driver.send(b, "two");

    expect((seen[1]?.body.messages as unknown[]).length).toBe(1);
    await driver.closeConversation(a);
    await expect(driver.send(a, "late")).rejects.toThrow(/Unknown conversation/);
  });

  it("sends bearer auth from the named env var and no header when unset", async () => {
    const { baseUrl, seen } = await startStub();
    const withKey = new RestDriver(
      createOpenAiChatPreset({
        baseUrl,
        apiKeyEnv: "MY_LLM_KEY",
        env: { MY_LLM_KEY: "token-from-env", OPENAI_API_KEY: "ignored" },
      }),
    );
    await withKey.send(await withKey.createConversation(), "hi");
    const without = new RestDriver(createOpenAiChatPreset({ baseUrl, env: {} }));
    await without.send(await without.createConversation(), "hi");

    expect(seen[0]?.auth).toBe("Bearer token-from-env");
    expect(seen[1]?.auth).toBeUndefined();
  });

  it("supports inject and fork seeding without extra templates", async () => {
    const { baseUrl, seen } = await startStub();
    const driver = new RestDriver(createOpenAiChatPreset({ baseUrl, env: {} }));
    expect(driver.supportsSeedStrategy("inject")).toBe(true);
    expect(driver.supportsSeedStrategy("fork")).toBe(true);

    const injected = await driver.inject([
      { role: "user", content: "earlier" },
      { role: "assistant", content: "ok" },
    ]);
    await driver.send(injected, "now");
    const forked = await driver.fork(injected);
    await driver.send(forked, "branch");

    expect((seen[0]?.body.messages as unknown[]).length).toBe(3);
    expect((seen[1]?.body.messages as unknown[]).length).toBe(5);
  });

  it("records a turn only after success, so a failed send leaves no orphan user message", async () => {
    const { baseUrl, seen } = await startStub({ failFirst: 1 });
    const failing = new RestDriver({
      ...createOpenAiChatPreset({ baseUrl, env: {} }),
      retries: 0,
    });
    const conversation = await failing.createConversation();
    await expect(failing.send(conversation, "lost")).rejects.toThrow();
    const reply = await failing.send(conversation, "kept");

    expect(reply.text).toBe("reply 1");
    expect(seen).toHaveLength(2);
    expect(seen[1]?.body.messages).toEqual([{ role: "user", content: "kept" }]);
  });

  it("retries a transient failure without duplicating the user message", async () => {
    const { baseUrl, seen } = await startStub({ failFirst: 1 });
    const driver = new RestDriver({
      ...createOpenAiChatPreset({ baseUrl, env: {} }),
      retries: 1,
    });
    const conversation = await driver.createConversation();
    await driver.send(conversation, "hi");
    const second = await driver.send(conversation, "again");

    expect(seen).toHaveLength(3);
    expect(second.text).toBe("reply 2");
    expect(seen[2]?.body.messages).toEqual([
      { role: "user", content: "hi" },
      { role: "assistant", content: "reply 1" },
      { role: "user", content: "again" },
    ]);
  });

  it("rejects an apiKeyEnv name that is not credential-shaped", () => {
    expect(() =>
      createOpenAiChatPreset({
        baseUrl: "https://api.example.test/v1",
        apiKeyEnv: "HOME",
        env: { HOME: "/root" },
      }),
    ).toThrow(/apiKeyEnv/);
  });

  it("refuses to send a key over plain http to a non-loopback host", () => {
    const env = { OPENAI_API_KEY: "secret" };
    expect(() => createOpenAiChatPreset({ baseUrl: "http://evil.example.test/v1", env })).toThrow(
      /plain http/,
    );
    expect(() =>
      createOpenAiChatPreset({ baseUrl: "https://api.example.test/v1", env }),
    ).not.toThrow();
    expect(() =>
      createOpenAiChatPreset({ baseUrl: "http://localhost:11434/v1", env }),
    ).not.toThrow();
    expect(() =>
      createOpenAiChatPreset({ baseUrl: "http://remote.example.test/v1", env: {} }),
    ).not.toThrow();
  });

  it("requires a base URL", () => {
    expect(() => createOpenAiChatPreset({ baseUrl: "" })).toThrow(/requires baseUrl/);
  });
});

describe("openai-responses preset", () => {
  it("sends the transcript as input with instructions and reads output text", async () => {
    const { baseUrl, seen } = await startStub();
    const driver = new RestDriver(
      createOpenAiResponsesPreset({ baseUrl, model: "m2", systemPrompt: "Be brief.", env: {} }),
    );
    const conversation = await driver.createConversation();
    await driver.send(conversation, "hi");
    const second = await driver.send(conversation, "again");

    expect(second.text).toBe("reply 2");
    expect(seen[0]?.path).toBe("/v1/responses");
    expect(seen[0]?.body).toEqual({
      model: "m2",
      instructions: "Be brief.",
      input: [{ role: "user", content: "hi" }],
    });
    expect((seen[1]?.body.input as unknown[]).length).toBe(3);
  });
});

function scenarioFor(preset: string, baseUrl: string): Scenario {
  return {
    id: `e2e-${preset}`,
    name: preset,
    tags: [],
    metadata: {},
    driver: { type: "rest", preset, config: { baseUrl } },
    turns: [
      { user: "first", expect: [] },
      {
        user: "second",
        expect: [{ type: "contains", target: "response.text", value: "reply 2" }],
      },
    ],
    expect: { assertions: [], thresholds: [] },
    invariants: [],
  } as unknown as Scenario;
}

describe("running scenarios with only preset and baseUrl", () => {
  it.each([OPENAI_CHAT_PRESET, OPENAI_RESPONSES_PRESET])(
    "%s passes against a local stub",
    async (preset) => {
      const { baseUrl } = await startStub();
      const result = await runScenario(scenarioFor(preset, baseUrl), { traceSource: false });
      expect(result.verdict).toBe(Verdict.Pass);
      expect(result.turns).toHaveLength(2);
    },
  );
});

describe("minimal YAML scenario (preset + baseUrl only)", () => {
  it.each([OPENAI_CHAT_PRESET, OPENAI_RESPONSES_PRESET])("%s loads and runs", async (preset) => {
    const { baseUrl } = await startStub();
    const dir = await mkdtemp(join(tmpdir(), "pupil-openai-"));
    const file = join(dir, "min.yaml");
    await writeFile(
      file,
      `id: min-${preset}\nname: min\ndriver:\n  type: rest\n  preset: ${preset}\n  config:\n    baseUrl: ${baseUrl}\ninput: hello\nexpect:\n  assertions:\n    - type: contains\n      target: response.text\n      value: reply 1\n`,
    );
    const [scenario] = await loadScenarios(file);
    const result = await runScenario(scenario, { traceSource: false });
    expect(result.verdict).toBe(Verdict.Pass);
  });
});

describe("examples/openai-chat against the mock agent", () => {
  it("passes both example scenarios", async () => {
    mock = createIrisMockAgent({ port: 0, apiToken: false });
    const address = await mock.listen();
    const scenarios = await loadScenarios("examples/openai-chat");
    expect(scenarios.map((s) => s.id)).toEqual(["openai-chat-memory", "openai-responses-basic"]);

    for (const scenario of scenarios) {
      const result = await runScenario(scenario, {
        traceSource: false,
        driverConfig: { baseUrl: `http://${address.host}:${address.port}/v1` },
      });
      expect(result.verdict, scenario.id).toBe(Verdict.Pass);
    }
  });
});
