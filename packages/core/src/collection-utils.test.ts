import { describe, expect, it } from "vitest";
import { chunk, deepEqual, deepMerge, groupBy, pick, uniqueBy } from "./collection-utils.js";

// These mirror the society's spec checks AND its adversarial-fuzz battery: every "robustness" case
// must return the safe default, never throw — the quality gate the tools were built against.

describe("collection-utils (society-selected, quality-gated, RSI-built)", () => {
  describe("deepEqual", () => {
    it("structural equality incl. nested + NaN", () => {
      expect(deepEqual({ x: [1, 2] }, { x: [1, 2] })).toBe(true);
      expect(deepEqual({ x: 1 }, { x: 2 })).toBe(false);
      expect(deepEqual([1, [2]], [1, [2]])).toBe(true);
      expect(deepEqual(NaN, NaN)).toBe(true);
      expect(deepEqual([], {})).toBe(false);
    });
    it("robust on null/undefined", () => {
      expect(deepEqual(null, undefined)).toBe(false);
      expect(deepEqual(null, null)).toBe(true);
    });
  });

  describe("deepMerge", () => {
    it("recursive merge, b wins, arrays replaced, no mutation", () => {
      const a = { x: { a: 1, b: 2 }, y: [1, 2] };
      const r = deepMerge(a, { x: { b: 9, c: 3 }, y: [3] });
      expect(r).toEqual({ x: { a: 1, b: 9, c: 3 }, y: [3] });
      expect(a).toEqual({ x: { a: 1, b: 2 }, y: [1, 2] }); // unmutated
    });
    it("robust on non-objects", () => {
      expect(deepMerge(null, { a: 1 })).toEqual({ a: 1 });
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      expect(deepMerge(5 as any, 6 as any)).toEqual({});
    });
  });

  describe("chunk", () => {
    it("splits in order", () => {
      expect(chunk([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]]);
      expect(chunk([1, 2], 5)).toEqual([[1, 2]]);
    });
    it("robust: non-array / size<=0 => []", () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      expect(chunk(null as any, 2)).toEqual([]);
      expect(chunk([1, 2, 3], 0)).toEqual([]);
      expect(chunk([1, 2, 3], -1)).toEqual([]);
    });
  });

  describe("groupBy", () => {
    it("groups by key fn, preserves order", () => {
      expect(groupBy([1, 2, 3, 4], (n) => n % 2)).toEqual({ 1: [1, 3], 0: [2, 4] });
    });
    it("robust: non-array / non-fn => {}", () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      expect(groupBy(null as any, (x) => x)).toEqual({});
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      expect(groupBy([1, 2], null as any)).toEqual({});
    });
  });

  describe("uniqueBy", () => {
    it("keeps first per key, original order", () => {
      expect(uniqueBy([{ id: 1 }, { id: 1 }, { id: 2 }], (x) => x.id)).toEqual([{ id: 1 }, { id: 2 }]);
      expect(uniqueBy([1, 1, 2, 3, 3], (x) => x)).toEqual([1, 2, 3]);
    });
    it("robust: non-array => []", () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      expect(uniqueBy(null as any, (x) => x)).toEqual([]);
    });
  });

  describe("pick", () => {
    it("selects existing keys only", () => {
      expect(pick({ a: 1, b: 2, c: 3 }, ["a", "c"])).toEqual({ a: 1, c: 3 });
      expect(pick({ a: 1 }, ["x"])).toEqual({});
    });
    it("robust: non-object / non-array keys => {}", () => {
      expect(pick(null, ["a"])).toEqual({});
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      expect(pick({ a: 1 }, "a" as any)).toEqual({});
    });
  });
});
