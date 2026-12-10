import { describe, expect, it } from "vitest";
import { armFlags, armFlagUsage } from "./memory-eval-flags.js";
import { evalRetrievalPolicy, systemUnderTest, type RunOptions } from "./memory-eval-run.js";
import { shardFingerprint } from "./memory-eval-resume.js";

const BASE: RunOptions = {
  datasetRoot: "", cutoffs: [1, 5], graph: true, retrievalMode: "hybrid",
  judgeRuns: 1, contextK: 20, concurrency: 1, runId: "rerank-flags", embedder: "off"
};
const optionsFor = (argv: readonly string[]): RunOptions => ({ ...BASE, ...armFlags(argv) });
const policyFor = (argv: readonly string[]) => evalRetrievalPolicy(optionsFor(argv));

describe("memory-eval deterministic rerank flags", () => {
  it("keeps omitted knobs absent and the original default arm unchanged", () => {
    expect(armFlags([])).toEqual({});
    expect(JSON.stringify(policyFor([]))).toBe('{"mode":"hybrid"}');
    expect(systemUnderTest(optionsFor([]))).toBe(systemUnderTest(BASE));
    expect(systemUnderTest(BASE)).not.toContain("selectionRerank");
  });

  it.each(["off", "deterministic-v1"] as const)("carries explicit mode %s without adding a pool or model selector", (mode) => {
    const argv = ["--selection-rerank", mode];
    expect(armFlags(argv)).toEqual({ selectionRerank: mode });
    expect(policyFor(argv)).toEqual({ mode: "hybrid", selectionRerank: mode });
    expect(systemUnderTest(optionsFor(argv))).toContain(` selectionRerank=${mode}`);
    expect(systemUnderTest(optionsFor(argv))).not.toContain("selectionRerankPool");
  });

  it.each([1, 25, 50, 100])("preserves the exact explicit pool %s", (pool) => {
    const argv = ["--selection-rerank", "deterministic-v1", "--selection-rerank-pool", String(pool)];
    expect(armFlags(argv)).toEqual({ selectionRerank: "deterministic-v1", selectionRerankPool: pool });
    expect(policyFor(argv)).toEqual({ mode: "hybrid", selectionRerank: "deterministic-v1", selectionRerankPool: pool });
    expect(systemUnderTest(optionsFor(argv))).toContain(` selectionRerankPool=${pool}`);
    expect(policyFor(argv)).not.toHaveProperty("selectionPool");
    expect(policyFor(argv)).not.toHaveProperty("answerTimeSelection");
  });

  it("can measure the pool field without implicitly enabling either selection mode", () => {
    expect(policyFor(["--selection-rerank-pool", "25"]))
      .toEqual({ mode: "hybrid", selectionRerankPool: 25 });
  });

  it.each([undefined, "", "on", "deterministic", "--join"])("refuses malformed rerank mode %s", (value) => {
    const argv = value === undefined ? ["--selection-rerank"] : ["--selection-rerank", value];
    expect(() => armFlags(argv)).toThrow(value === "--join" ? /--join requires a value: "on" or "off"/ : /--selection-rerank/);
  });

  it.each([undefined, "", "0", "101", "1.5", "-1", "NaN", "Infinity", "twenty", "--join"])("refuses malformed rerank pool %s", (value) => {
    const argv = value === undefined ? ["--selection-rerank-pool"] : ["--selection-rerank-pool", value];
    expect(() => armFlags(argv)).toThrow(value === "--join" ? /--join requires a value: "on" or "off"/ : /--selection-rerank-pool/);
  });

  it("rejects simultaneous deterministic and model selection without disabling valid explicit controls", () => {
    expect(() => armFlags(["--selection-rerank", "deterministic-v1", "--answer-time-selection", "on"]))
      .toThrow(/cannot compose/);
    expect(policyFor(["--selection-rerank", "deterministic-v1", "--answer-time-selection", "off"]))
      .toEqual({ mode: "hybrid", selectionRerank: "deterministic-v1", answerTimeSelection: false });
    expect(policyFor(["--selection-rerank", "off", "--answer-time-selection", "on"]))
      .toEqual({ mode: "hybrid", selectionRerank: "off", answerTimeSelection: true });
  });

  it("distinguishes every explicit rerank arm in reports and checkpoint fingerprints", () => {
    const arms: readonly (readonly string[])[] = [
      [],
      ["--selection-rerank", "off"],
      ["--selection-rerank", "deterministic-v1"],
      ["--selection-rerank", "deterministic-v1", "--selection-rerank-pool", "1"],
      ["--selection-rerank", "deterministic-v1", "--selection-rerank-pool", "50"],
      ["--selection-rerank", "deterministic-v1", "--selection-rerank-pool", "100"],
      ["--selection-rerank-pool", "25"]
    ];
    const options = arms.map(optionsFor);
    expect(new Set(options.map(systemUnderTest)).size).toBe(arms.length);
    const meta = { benchmarkId: "locomo", split: "locomo10", sessionRollup: false } as const;
    expect(new Set(options.map((option) => shardFingerprint(option, meta, 1, 0, []))).size).toBe(arms.length);
  });

  it("documents both knobs in the usage text shared by the two CLIs", () => {
    expect(armFlagUsage()).toContain("--selection-rerank <off|deterministic-v1|learned-v1>");
    expect(armFlagUsage()).toContain("--selection-rerank-pool <n>");
  });
});
