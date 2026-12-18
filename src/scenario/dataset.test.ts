import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { PupilError } from "../core/types.js";
import { MAX_DATASET_ROWS, parseCsv, parseJsonl, rowKey } from "./dataset.js";
import { loadScenarioFile, loadScenarioFileAll, loadScenarios } from "./loader.js";

let dir: string | undefined;
afterEach(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
  dir = undefined;
});

async function fixture(files: Record<string, string>): Promise<string> {
  dir = await mkdtemp(join(tmpdir(), "pupil-dataset-"));
  for (const [name, content] of Object.entries(files)) {
    await mkdir(join(dir, name, ".."), { recursive: true });
    await writeFile(join(dir, name), content);
  }
  return dir;
}

const template = (extra = "") => `id: faq
turns:
  - user: "{{question}}"
    expect:
      - type: contains
        value: "{{answer}}"
${extra}`;

describe("parseCsv", () => {
  it("handles quotes, embedded commas and newlines, CRLF, BOM and a trailing newline", () => {
    const rows = parseCsv('\uFEFFa,b\r\n"x, y","line1\nline ""2"""\r\n,z\r\n');
    expect(rows).toEqual([
      { a: "x, y", b: 'line1\nline "2"' },
      { a: "", b: "z" },
    ]);
  });

  it("rejects stray quotes and text after a closing quote instead of guessing", () => {
    expect(() => parseCsv('a,b\n1,x"y\n')).toThrow(/stray quote/);
    expect(() => parseCsv('a,b\n"1"x,2\n')).toThrow(/text after a closing quote/);
    expect(() => parseCsv('a,b\n1, "2"\n')).toThrow(/stray quote/);
    expect(parseCsv('a,b\n"",""\n')).toEqual([{ a: "", b: "" }]);
  });

  it("rejects ragged rows, duplicate headers and unterminated quotes", () => {
    expect(() => parseCsv("a,b\n1\n")).toThrow(/row 1 has 1 cells, header has 2/);
    expect(() => parseCsv("a,a\n1,2\n")).toThrow(/duplicate column "a"/);
    expect(() => parseCsv('a\n"oops\n')).toThrow(/unterminated/);
  });

  it("returns no rows for a header-only file", () => {
    expect(parseCsv("a,b\n")).toEqual([]);
  });
});

describe("parseJsonl", () => {
  it("skips blank lines and reports the failing line", () => {
    expect(parseJsonl('{"a":1}\n\n{"a":2}\n')).toHaveLength(2);
    expect(() => parseJsonl('{"a":1}\nnope\n')).toThrow(/line 2/);
    expect(() => parseJsonl("[1]\n")).toThrow(/line 1 must be a JSON object/);
  });
});

describe("dataset scenarios", () => {
  it("expands a 50-row JSONL into 50 scenarios with stable ids", async () => {
    const rows = Array.from({ length: 50 }, (_, i) =>
      JSON.stringify({ question: `Question ${i}?`, answer: `answer-${i}` }),
    );
    const root = await fixture({
      "faq.yaml": template("dataset:\n  path: faq.jsonl\n"),
      "faq.jsonl": rows.join("\n") + "\n",
    });

    const first = await loadScenarioFileAll(join(root, "faq.yaml"));
    expect(first).toHaveLength(50);
    expect(new Set(first.map((s) => s.id)).size).toBe(50);
    expect(first[0].id).toMatch(/^faq\/[0-9a-f]{8}$/);
    expect(first[3].turns[0].user).toBe("Question 3?");
    expect(first[3].turns[0].expect[0]).toMatchObject({ type: "contains", value: "answer-3" });

    // Reordering the rows keeps every id; editing one row changes only that id.
    const reordered = [...rows].reverse();
    reordered[0] = JSON.stringify({ question: "Edited?", answer: "edited" });
    await writeFile(join(root, "faq.jsonl"), reordered.join("\n"));
    const second = await loadScenarioFileAll(join(root, "faq.yaml"));
    const before = new Set(first.map((s) => s.id));
    const changed = second.filter((s) => !before.has(s.id));
    expect(changed).toHaveLength(1);
    expect(changed[0].turns[0].user).toBe("Edited?");
  });

  it("uses idColumn and keeps non-string types for whole-value placeholders", async () => {
    const root = await fixture({
      "s.yaml": `id: s
dataset: { path: d.csv, idColumn: key }
name: "Case {{key}}"
input: "{{question}}"
assertions:
  - type: jsonpath
    path: $.count
    equals: "{{count}}"
`,
      "d.csv": "key,question,count\nfirst,Hi,3\nsecond,Yo,4\n",
    });
    const scenarios = await loadScenarioFileAll(join(root, "s.yaml"));
    expect(scenarios.map((s) => s.id)).toEqual(["s/first", "s/second"]);
    expect(scenarios[0].name).toBe("Case first");
    expect(scenarios[0].metadata.dataset).toEqual({ path: "d.csv", rowId: "first" });
    // CSV cells are strings; JSONL numbers stay numbers (next test).
    expect(scenarios[0].expect.assertions[0]).toMatchObject({ equals: "3" });
  });

  it("keeps JSON numbers typed for JSONL", async () => {
    const root = await fixture({
      "s.yaml": `id: s
dataset: { path: d.jsonl }
input: "{{q}} {{count}}"
assertions:
  - { type: jsonpath, path: $.count, equals: "{{count}}" }
`,
      "d.jsonl": '{"q":"a","count":3}\n',
    });
    const [scenario] = await loadScenarioFileAll(join(root, "s.yaml"));
    expect(scenario.turns[0].user).toBe("a 3");
    expect(scenario.expect.assertions[0]).toMatchObject({ equals: 3 });
  });

  it("rejects a dataset path outside the scenario directory and the working directory", async () => {
    const root = await fixture({
      "project/s.yaml": template("dataset: { path: ../outside/d.csv }\n"),
      "outside/d.csv": "question,answer\na,b\n",
    });
    await expect(loadScenarioFileAll(join(root, "project", "s.yaml"))).rejects.toThrow(
      /resolves outside the scenario directory/,
    );
  });

  it("rejects a dataset with more rows than the limit", async () => {
    const lines = Array.from(
      { length: MAX_DATASET_ROWS + 1 },
      (_, i) => `{"question":"q${i}","answer":"a"}`,
    );
    const root = await fixture({
      "faq.yaml": template("dataset: { path: faq.jsonl }\n"),
      "faq.jsonl": `${lines.join("\n")}\n`,
    });
    await expect(loadScenarioFileAll(join(root, "faq.yaml"))).rejects.toThrow(/the limit is/);
  });

  it("does not echo dataset content in a JSONL parse error", async () => {
    const error = (() => {
      try {
        parseJsonl("root:x:0:0:secret-text\n", "d.jsonl");
      } catch (caught) {
        return caught as Error;
      }
      throw new Error("expected throw");
    })();
    expect(error.message).toMatch(/line 1 is not valid JSON/);
    expect(error.message).not.toContain("secret-text");
  });

  it("fails loudly on an empty dataset", async () => {
    const root = await fixture({
      "faq.yaml": template("dataset: { path: faq.csv }\n"),
      "faq.csv": "question,answer\n",
    });
    await expect(loadScenarioFileAll(join(root, "faq.yaml"))).rejects.toThrow(/is empty/);
  });

  it("fails loudly on a missing column, naming the row and column", async () => {
    const root = await fixture({
      "faq.yaml": template("dataset: { path: faq.jsonl }\n"),
      "faq.jsonl": '{"question":"a","answer":"b"}\n{"question":"c"}\n',
    });
    await expect(loadScenarioFileAll(join(root, "faq.yaml"))).rejects.toThrow(
      /row 2 has no column "answer"/,
    );
  });

  it("fails loudly on duplicate ids (identical rows, or a repeated idColumn value)", async () => {
    const root = await fixture({
      "dup.yaml": template("dataset: { path: d.jsonl }\n"),
      "d.jsonl": '{"question":"a","answer":"b"}\n{"answer":"b","question":"a"}\n',
      "id.yaml": template("dataset: { path: i.csv, idColumn: key }\n"),
      "i.csv": "key,question,answer\nx,a,b\nx,c,d\n",
    });
    await expect(loadScenarioFileAll(join(root, "dup.yaml"))).rejects.toThrow(
      /Duplicate scenario id "faq\/[0-9a-f]{8}".*rows 1 and 2 are identical/,
    );
    await expect(loadScenarioFileAll(join(root, "id.yaml"))).rejects.toThrow(
      /Duplicate scenario id "faq\/x".*rows 1 and 2 share key/,
    );
  });

  it("rejects a template that never uses a column, a bad idColumn, and an unknown format", async () => {
    const root = await fixture({
      "static.yaml": "id: s\ninput: hi\ndataset: { path: d.jsonl }\n",
      "d.jsonl": '{"a":1}\n',
      "noid.yaml": 'id: s\ninput: "{{a}}"\ndataset: { path: d.jsonl, idColumn: nope }\n',
      "fmt.yaml": 'id: s\ninput: "{{a}}"\ndataset: { path: d.txt }\n',
      "d.txt": "x",
      "missing.yaml": 'id: s\ninput: "{{a}}"\ndataset: { path: gone.csv }\n',
    });
    await expect(loadScenarioFileAll(join(root, "static.yaml"))).rejects.toThrow(
      /never references a \{\{column\}\}/,
    );
    await expect(loadScenarioFileAll(join(root, "noid.yaml"))).rejects.toThrow(/idColumn "nope"/);
    await expect(loadScenarioFileAll(join(root, "fmt.yaml"))).rejects.toThrow(
      /infer dataset format/,
    );
    await expect(loadScenarioFileAll(join(root, "missing.yaml"))).rejects.toThrow(
      /Failed to read dataset/,
    );
  });

  it("loadScenarios expands datasets alongside plain files; loadScenarioFile refuses them", async () => {
    const root = await fixture({
      "faq.yaml": template("dataset: { path: faq.jsonl }\n"),
      "faq.jsonl": '{"question":"a","answer":"b"}\n{"question":"c","answer":"d"}\n',
      "plain.yaml": "id: plain\ninput: hi\n",
    });
    const all = await loadScenarios(root);
    expect(all).toHaveLength(3);
    await expect(loadScenarioFile(join(root, "faq.yaml"))).rejects.toThrow(PupilError);
  });

  it("surfaces schema errors from a generated row with the dataset file as context", async () => {
    const root = await fixture({
      "s.yaml": 'id: s\ninput: "{{q}}"\nrepeat: 0\ndataset: { path: d.jsonl }\n',
      "d.jsonl": '{"q":"a"}\n',
    });
    await expect(loadScenarioFileAll(join(root, "s.yaml"))).rejects.toThrow(/repeat/);
  });

  it("derives the same key regardless of property order", () => {
    expect(rowKey({ a: 1, b: { c: 2, d: 3 } }, undefined)).toBe(
      rowKey({ b: { d: 3, c: 2 }, a: 1 }, undefined),
    );
  });

  it("loads the shipped example", async () => {
    const scenarios = await loadScenarioFileAll("examples/datasets/refund-questions.yaml");
    expect(scenarios.map((s) => s.id)).toEqual([
      "refund-questions/late-delivery",
      "refund-questions/wrong-item",
      "refund-questions/changed-mind",
    ]);
  });
});
