import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

interface ActionYml {
  inputs: Record<string, { required?: boolean; default?: string }>;
  runs: { using: string; steps: { uses?: string; run?: string; env?: Record<string, string> }[] };
}

async function load(): Promise<ActionYml> {
  return parse(await readFile(new URL("../../action.yml", import.meta.url), "utf-8")) as ActionYml;
}

describe("action.yml", () => {
  it("is a composite action", async () => {
    expect((await load()).runs.using).toBe("composite");
  });

  it("requires an explicit version with no default", async () => {
    const { inputs } = await load();
    expect(inputs.version?.required).toBe(true);
    expect(inputs.version).not.toHaveProperty("default");
  });

  it("never interpolates inputs directly into shell scripts", async () => {
    const { runs } = await load();
    for (const step of runs.steps) {
      expect(step.run ?? "").not.toMatch(/\$\{\{\s*inputs\./);
    }
  });

  it("uploads the artifact and enforces pupil's exit code last", async () => {
    const { runs } = await load();
    expect(runs.steps.some((s) => s.uses?.startsWith("actions/upload-artifact@"))).toBe(true);
    expect(runs.steps.at(-1)?.run).toContain("PUPIL_EXIT_CODE");
  });
});
