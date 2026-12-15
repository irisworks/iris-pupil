import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

describe("published schemas", () => {
  it("match the types and carry a version note (npm run schema:check)", () => {
    const script = fileURLToPath(new URL("../../scripts/schemas.mjs", import.meta.url));
    const result = spawnSync(process.execPath, [script, "check"], { encoding: "utf-8" });
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  }, 60_000);
});
