import { describe, expect, it } from "vitest";
import { createEvolutionaryModelPool, EvolutionaryModelPool } from "./model-evolution.js";

const MODELS = ["gemini-3.1-pro", "qwen3.7-max", "grok-4.20", "gpt-5.5"];

describe("EvolutionaryModelPool (natural selection over a model pool)", () => {
  it("starts uniform-ish and shifts probability toward winners", () => {
    const pool = createEvolutionaryModelPool(MODELS, { explorationFloor: 0.15, learningRate: 0.5 });
    const before = pool.selectionProbabilities();
    // every model starts at the same neutral fitness → equal probabilities
    expect(before["gemini-3.1-pro"]).toBeCloseTo(before["gpt-5.5"]!);
    // gemini keeps shipping, grok keeps failing
    for (let i = 0; i < 8; i += 1) {
      pool.recordOutcome("gemini-3.1-pro", 1);
      pool.recordOutcome("grok-4.20", 0);
    }
    const after = pool.selectionProbabilities();
    expect(after["gemini-3.1-pro"]!).toBeGreaterThan(after["grok-4.20"]!);
    expect(pool.rankings()[0]!.id).toBe("gemini-3.1-pro");
    expect(pool.fitness("gemini-3.1-pro")).toBeGreaterThan(pool.fitness("grok-4.20"));
  });

  it("exploration floor keeps every model reachable (a loser can recover)", () => {
    const pool = createEvolutionaryModelPool(MODELS, { explorationFloor: 0.2 });
    for (let i = 0; i < 20; i += 1) pool.recordOutcome("grok-4.20", 0);
    const probs = pool.selectionProbabilities();
    // floor/N = 0.2/4 = 0.05 minimum — never collapses to zero
    expect(probs["grok-4.20"]!).toBeGreaterThanOrEqual(0.05 - 1e-9);
    // and a recovering streak climbs it back up
    const low = pool.fitness("grok-4.20");
    for (let i = 0; i < 10; i += 1) pool.recordOutcome("grok-4.20", 1);
    expect(pool.fitness("grok-4.20")).toBeGreaterThan(low);
  });

  it("select() is deterministic with an injected rng and respects the distribution", () => {
    let calls = 0;
    const seq = [0.01, 0.99, 0.5];
    const pool = createEvolutionaryModelPool(MODELS, { rng: () => seq[calls++ % seq.length]! });
    expect(pool.select()).toBe("gemini-3.1-pro"); // r=0.01 → first bucket
    expect(pool.select()).toBe("gpt-5.5"); // r=0.99 → last bucket
  });

  it("recordOutcome on an unknown model is fail-soft (ignored)", () => {
    const pool = createEvolutionaryModelPool(MODELS);
    expect(() => pool.recordOutcome("not-a-model", 1)).not.toThrow();
    expect(pool.fitness("not-a-model")).toBe(0);
  });

  it("persists evolved fitness across runs via toJSON/fromit JSON (the ratchet)", () => {
    const pool = createEvolutionaryModelPool(MODELS, { learningRate: 0.5 });
    for (let i = 0; i < 6; i += 1) pool.recordOutcome("qwen3.7-max", 1);
    const restored = EvolutionaryModelPool.fromJSON(pool.toJSON());
    expect(restored.fitness("qwen3.7-max")).toBeCloseTo(pool.fitness("qwen3.7-max"));
    expect(restored.rankings()[0]!.id).toBe("qwen3.7-max");
    expect(EvolutionaryModelPool.fromJSON(null).rankings()).toEqual([]);
  });

  it("empty pool is fail-soft", () => {
    const pool = createEvolutionaryModelPool([]);
    expect(pool.select()).toBeUndefined();
    expect(pool.selectionProbabilities()).toEqual({});
  });
});
