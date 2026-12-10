import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { ExperimentVariant, ExperimentVariantResult } from "@omega/core";
import { experimentCommand } from "./experiment-command.js";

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

/** Scores a variant 1 on its odd calls and 0 on its even ones, so repeated runs disagree. */
function alternating() {
  const calls: string[] = [];
  const evaluator = (variant: ExperimentVariant): ExperimentVariantResult => {
    const seen = calls.filter((id) => id === variant.id).length;
    calls.push(variant.id);
    const score = seen % 2 === 0 ? 1 : 0;
    return { variant, score, passed: score > 0 };
  };
  return { evaluator, calls };
}

describe("omega experiment run --repeats", () => {
  it("evaluates each variant N times, and prints the mean score and the runs that passed", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-experiment-repeats-"));
    try {
      const variantsPath = path.join(dir, "variants.json");
      await writeFile(variantsPath, JSON.stringify([{ id: "v-a", name: "a", descriptor: {} }]), "utf8");

      const json = capture();
      const jsonEval = alternating();
      await expect(experimentCommand(["run", "--goal", "g", "--variants", variantsPath, "--repeats", "3", "--json"], { ...json.io, evaluator: jsonEval.evaluator })).resolves.toBe(0);
      expect(jsonEval.calls).toEqual(["v-a", "v-a", "v-a"]);
      const parsed = JSON.parse(json.out()) as {
        outcome: { variantResults: { score: number; repeats?: { runs: number; passedRuns: number } }[] };
        summary: { repeats?: number };
      };
      expect(parsed.outcome.variantResults[0]!.score).toBeCloseTo(2 / 3, 10);
      expect(parsed.outcome.variantResults[0]!.repeats).toMatchObject({ runs: 3, passedRuns: 2 });
      expect(parsed.summary.repeats).toBe(3);

      const text = capture();
      const textEval = alternating();
      await expect(experimentCommand(["run", "--goal", "g", "--variants", variantsPath, "--repeats", "2"], { ...text.io, evaluator: textEval.evaluator })).resolves.toBe(0);
      expect(textEval.calls).toEqual(["v-a", "v-a"]);
      expect(text.out()).toContain("  variant [a] score=0.5 passed=false; runs passed 1/2, score stddev 0.500\n");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("refuses a repeats value that is not a positive integer with exit 2, before evaluating anything", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-experiment-repeats-"));
    try {
      const variantsPath = path.join(dir, "variants.json");
      await writeFile(variantsPath, JSON.stringify([{ id: "v-a", descriptor: { score: 1 } }]), "utf8");
      for (const value of ["0", "1.5", "two"]) {
        const c = capture();
        const { evaluator, calls } = alternating();
        await expect(experimentCommand(["run", "--goal", "g", "--variants", variantsPath, "--repeats", value], { ...c.io, evaluator })).resolves.toBe(2);
        expect(c.err()).toContain(`experiment run: --repeats must be a positive integer, got: ${value}`);
        expect(calls).toEqual([]);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("reads --repeats=N as --repeats N, and refuses --repeats=0 with exit 2", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-experiment-repeats-"));
    try {
      const variantsPath = path.join(dir, "variants.json");
      await writeFile(variantsPath, JSON.stringify([{ id: "v-a", name: "a", descriptor: {} }]), "utf8");

      const ran = capture();
      const three = alternating();
      await expect(experimentCommand(["run", "--goal", "g", "--variants", variantsPath, "--repeats=3", "--json"], { ...ran.io, evaluator: three.evaluator })).resolves.toBe(0);
      expect(three.calls).toEqual(["v-a", "v-a", "v-a"]);
      const parsed = JSON.parse(ran.out()) as { summary: { repeats?: number } };
      expect(parsed.summary.repeats).toBe(3);

      for (const [args, message] of [
        [["--repeats=0"], "experiment run: --repeats must be a positive integer, got: 0"],
        [["--repeats=-1"], "experiment run: --repeats must be a positive integer, got: -1"],
        [["--repeats=1.5"], "experiment run: --repeats must be a positive integer, got: 1.5"],
        [["--repeats="], "experiment run: --repeats needs a value"]
      ] as const) {
        const c = capture();
        const { evaluator, calls } = alternating();
        await expect(experimentCommand(["run", "--goal", "g", "--variants", variantsPath, ...args], { ...c.io, evaluator })).resolves.toBe(2);
        expect(c.err()).toContain(message);
        expect(calls).toEqual([]);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("lists --repeats in the help", async () => {
    const c = capture();
    await expect(experimentCommand(["help"], c.io)).resolves.toBe(0);
    expect(c.out()).toMatch(/^ {2}--repeats <n> {2,}\S/m);
  });
});
