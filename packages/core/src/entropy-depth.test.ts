import { describe, it, expect } from "vitest";
import { shannonEntropy, normalizedEntropy } from "./entropy.js";
import { entropyFromOutcomes, entropyShouldDecompose } from "./entropy-depth.js";

describe("entropy-depth — Shannon measures", () => {
  it("shannonEntropy is 0 for a point mass and log2(K) for uniform", () => {
    expect(shannonEntropy([1])).toBeCloseTo(0);
    expect(shannonEntropy([0.5, 0.5])).toBeCloseTo(1);
    expect(shannonEntropy([0.25, 0.25, 0.25, 0.25])).toBeCloseTo(2);
  });

  it("normalizedEntropy maps to [0,1]: agreement→0, uniform→1", () => {
    expect(normalizedEntropy([1])).toBe(0);
    expect(normalizedEntropy([3, 0, 0])).toBe(0);
    expect(normalizedEntropy([1, 1])).toBeCloseTo(1);
    expect(normalizedEntropy([1, 1, 1, 1])).toBeCloseTo(1);
    const mixed = normalizedEntropy([3, 1]);
    expect(mixed).toBeGreaterThan(0);
    expect(mixed).toBeLessThan(1);
  });

  it("entropyFromOutcomes: identical→0, all-distinct→1, mixed in-between", () => {
    expect(entropyFromOutcomes(["a"])).toBe(0);
    expect(entropyFromOutcomes(["a", "a", "a"])).toBe(0);
    expect(entropyFromOutcomes(["a", "b"])).toBeCloseTo(1);
    expect(entropyFromOutcomes(["a", "a", "b", "b"])).toBeCloseTo(1);
    const mixed = entropyFromOutcomes(["a", "a", "a", "b"]);
    expect(mixed).toBeGreaterThan(0);
    expect(mixed).toBeLessThan(1);
  });

  it("entropyFromOutcomes buckets by keyOf", () => {
    expect(entropyFromOutcomes([{ v: "Paris" }, { v: "paris" }], (o) => o.v.toLowerCase())).toBe(0);
  });
});

describe("entropy-depth — the depth policy (replaces a hardcoded cap)", () => {
  it("decomposes while entropy is high, stops when low", () => {
    expect(entropyShouldDecompose({ depth: 2, entropy: 0.8 })).toBe(true);
    expect(entropyShouldDecompose({ depth: 2, entropy: 0.1 })).toBe(false);
  });

  it("respects the hard safety bound (not a target) and minDepth", () => {
    expect(entropyShouldDecompose({ depth: 16, entropy: 0.99 })).toBe(false); // bound reached
    expect(entropyShouldDecompose({ depth: 20, entropy: 0.99 }, { maxDepthBound: 24 })).toBe(true); // bound raised
    expect(entropyShouldDecompose({ depth: 0, entropy: 0.0 }, { minDepth: 1 })).toBe(true); // forced min
  });

  it("honors a custom entropy threshold", () => {
    expect(entropyShouldDecompose({ depth: 1, entropy: 0.4 }, { entropyThreshold: 0.5 })).toBe(false);
    expect(entropyShouldDecompose({ depth: 1, entropy: 0.6 }, { entropyThreshold: 0.5 })).toBe(true);
  });
});
