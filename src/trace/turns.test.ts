import { describe, expect, it } from "vitest";
import { conversationFromTrace, conversationFromTurns, userTurnsFromTraceInput } from "./turns.js";

describe("userTurnsFromTraceInput", () => {
  it.each([
    ["a string", "hello", ["hello"]],
    ["{text}", { text: "hi" }, ["hi"]],
    ["{message}", { message: "hi", threadId: "t" }, ["hi"]],
    [
      "chat messages",
      [
        { role: "system", content: "be nice" },
        { role: "user", content: "one" },
        { role: "assistant", content: "ok" },
        { role: "user", content: [{ type: "text", text: "two" }] },
      ],
      ["one", "two"],
    ],
    ["{messages}", { messages: [{ role: "user", content: "x" }] }, ["x"]],
    ["unreadable", { foo: 1 }, []],
    ["blank", "   ", []],
    ["null", null, []],
  ])("reads %s", (_name, input, expected) => {
    expect(userTurnsFromTraceInput(input)).toEqual(expected);
  });
});

describe("conversationFromTrace", () => {
  it("returns turns plus the final reply, or undefined without readable input", () => {
    expect(conversationFromTrace({ input: { text: "q" }, output: { text: "a" } })).toEqual({
      userTurns: ["q"],
      finalResponse: "a",
    });
    expect(conversationFromTrace({ input: { text: "q" }, output: 5 })).toEqual({
      userTurns: ["q"],
    });
    expect(conversationFromTrace({ output: "a" })).toBeUndefined();
  });
});

describe("conversationFromTurns", () => {
  it("drops seed turns and keeps the last reply", () => {
    expect(
      conversationFromTurns([
        { user: "seed", isSeed: true },
        { user: "a", response: { text: "r1" } },
        { user: "b", response: { text: "r2" } },
      ]),
    ).toEqual({ userTurns: ["a", "b"], finalResponse: "r2" });
    expect(conversationFromTurns([{ user: "seed", isSeed: true }])).toBeUndefined();
  });
});
