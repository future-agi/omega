import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { experimentCommand } from "./experiment-command.js";

/**
 * W-063: the retain margin is EXCLUSIVE. `runExperiment` emits a retain proposal only when
 * `winnerScore - baselineScore > baselineMargin` (packages/core/src/experiment.ts), so a winner that
 * beats the baseline by exactly the margin gets no proposal, and the default margin 0 still needs a
 * real gain. The help used to call the margin a "minimum", which reads as inclusive.
 */

function capture() {
  let out = "";
  let err = "";
  return {
    io: {
      stdout: { write: (chunk: string) => { out += chunk; return true as const; } },
      stderr: { write: (chunk: string) => { err += chunk; return true as const; } }
    },
    out: () => out,
    err: () => err
  };
}

describe("omega experiment --baseline-margin is exclusive (W-063)", () => {
  it("the help says the gain must be MORE THAN the margin, not a minimum", async () => {
    const c = capture();
    await expect(experimentCommand(["help"], c.io)).resolves.toBe(0);
    const marginLine = c.out().split("\n").find((line) => line.trimStart().startsWith("--baseline-margin <n>"));
    expect(marginLine).toBeDefined();
    expect(marginLine).toMatch(/more than/i);
    expect(marginLine).not.toMatch(/minimum/i);
  });

  it("a winner that beats the baseline by exactly the margin gets no retain proposal; any larger gain does", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-experiment-margin-"));
    try {
      const variantsPath = path.join(dir, "variants.json");
      const baselinePath = path.join(dir, "baseline.json");
      // 0.75 - 0.25 is exactly 0.5 in binary floating point, so this is the equality case, not a rounding one.
      await writeFile(variantsPath, JSON.stringify([
        { id: "v-a", name: "a", descriptor: { score: 0.75 } },
        { id: "v-b", name: "b", descriptor: { score: 0.75 } }
      ]), "utf8");
      await writeFile(baselinePath, JSON.stringify({ id: "v-base", name: "base", descriptor: { score: 0.25 } }), "utf8");

      const atMargin = capture();
      await expect(experimentCommand(
        ["run", "--goal", "g", "--variants", variantsPath, "--baseline", baselinePath, "--baseline-margin", "0.5", "--json"],
        atMargin.io
      )).resolves.toBe(0);
      const equal = JSON.parse(atMargin.out()) as { outcome: { improvement?: number; retainProposal?: unknown } };
      expect(equal.outcome.retainProposal).toBeUndefined();

      const belowMargin = capture();
      await expect(experimentCommand(
        ["run", "--goal", "g", "--variants", variantsPath, "--baseline", baselinePath, "--baseline-margin", "0.49", "--json"],
        belowMargin.io
      )).resolves.toBe(0);
      const larger = JSON.parse(belowMargin.out()) as { outcome: { retainProposal?: { improvement: number } } };
      expect(larger.outcome.retainProposal?.improvement).toBe(0.5);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
