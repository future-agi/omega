import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { experimentCommand } from "./experiment-command.js";

const dirs: string[] = [];

afterEach(async () => {
  while (dirs.length > 0) {
    await rm(dirs.pop()!, { recursive: true, force: true });
  }
});

function cap() {
  let out = "";
  let errOut = "";
  return {
    io: {
      stdout: { write: (c: string) => { out += c; return true as const; } },
      stderr: { write: (c: string) => { errOut += c; return true as const; } }
    },
    get: () => out,
    getErr: () => errOut
  };
}

async function fixture(): Promise<{ variants: string; baseline: string }> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-exp-format-"));
  dirs.push(dir);
  const variants = path.join(dir, "variants.json");
  const baseline = path.join(dir, "baseline.json");
  // 0.81 - 0.7 === 0.1100000000000001 in IEEE-754: the float noise the CLI used to print verbatim.
  await writeFile(variants, JSON.stringify([
    { id: "a", name: "alpha", descriptor: { score: 0.81 } },
    { id: "b", name: "unscored", descriptor: { approach: "no score field here" } }
  ]), "utf8");
  await writeFile(baseline, JSON.stringify({ id: "base", name: "current", descriptor: { score: 0.7 } }), "utf8");
  return { variants, baseline };
}

describe("omega experiment run — human output", () => {
  it("prints the improvement at fixed precision instead of float noise", async () => {
    const { variants, baseline } = await fixture();
    const c = cap();
    const code = await experimentCommand(["run", "--goal", "g", "--variants", variants, "--baseline", baseline], c.io);
    expect(code).toBe(0);
    expect(c.get()).toContain("improvement=+0.11)");
    expect(c.get()).toContain("improvement: +0.11\n");
    expect(c.get()).not.toContain("0.1100000000000001");
  });

  it("says a variant has no score field instead of 'descriptor.score = 0'", async () => {
    const { variants, baseline } = await fixture();
    const c = cap();
    await experimentCommand(["run", "--goal", "g", "--variants", variants, "--baseline", baseline], c.io);
    const unscored = c.get().split("\n").find((line) => line.includes("variant [unscored]")) ?? "";
    expect(unscored).toContain("no score field");
    expect(unscored).not.toContain("descriptor.score = 0");
    // Value handling is unchanged: a missing score still scores 0 and does not pass.
    expect(unscored).toContain("score=0 passed=false");
  });

  it("keeps the JSON values unrounded (only the text rendering changes)", async () => {
    const { variants, baseline } = await fixture();
    const c = cap();
    await experimentCommand(["run", "--goal", "g", "--variants", variants, "--baseline", baseline, "--json"], c.io);
    const parsed = JSON.parse(c.get()) as { summary: { improvement: number }; outcome: { variantResults: Array<{ score: number }> } };
    expect(parsed.summary.improvement).toBe(0.81 - 0.7);
    expect(parsed.outcome.variantResults[1]!.score).toBe(0);
  });
});
