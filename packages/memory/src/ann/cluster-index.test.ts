import { describe, expect, it } from "vitest";

import { cosineSimilarity } from "../embedding.js";
import { createClusterIndex, type ClusterIndexOptions } from "./cluster-index.js";

type Row = { id: string; vector: number[] };

function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

function unit(vector: number[]): number[] {
  const norm = Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0));
  return norm === 0 ? vector : vector.map((value) => value / norm);
}

function randomVector(next: () => number, dimensions: number): number[] {
  return unit(Array.from({ length: dimensions }, () => next() * 2 - 1));
}

function rows(size: number, dimensions: number, seed: number): Row[] {
  const next = random(seed);
  const duplicate = randomVector(next, dimensions);
  return Array.from({ length: size }, (_, i) => ({
    id: `row-${String(i).padStart(5, "0")}`,
    vector: i % 37 === 0 ? [...duplicate] : randomVector(next, dimensions)
  }));
}

function byId(a: string, b: string): number {
  return a.localeCompare(b) || (a < b ? -1 : a > b ? 1 : 0);
}

function exact(data: readonly Row[], query: number[], k: number) {
  // Independent full scan of original vectors: normalising before scoring changes binary64 bytes.
  return data.map(({ id, vector }) => ({ id, score: cosineSimilarity(query, vector) }))
    .sort((a, b) => b.score - a.score || byId(a.id, b.id)).slice(0, k);
}

function scoreBytes(score: number): number[] {
  // JSON.stringify erases -0; compare the original scorer's binary64 sign bit too.
  const buffer = new ArrayBuffer(8);
  new DataView(buffer).setFloat64(0, score, false);
  return Array.from(new Uint8Array(buffer));
}

function build(data: readonly Row[], options?: ClusterIndexOptions) {
  const index = createClusterIndex(options);
  for (const row of data) index.add(row.id, row.vector);
  index.rebuild();
  return index;
}

function expectExact(index: ReturnType<typeof createClusterIndex>, data: readonly Row[], query: number[], k: number) {
  const actual = index.search(query, k);
  const expected = exact(data, query, k);
  expect(JSON.stringify(actual.results)).toBe(JSON.stringify(expected));
  expect(actual.results).toStrictEqual(expected);
  expect(actual.stats.total).toBe(data.length);
  expect(actual.stats.scanned).toBeGreaterThanOrEqual(actual.results.length);
  expect(actual.stats.scanned).toBeLessThanOrEqual(data.length);
  return actual;
}

describe("createClusterIndex (standalone, explicit opt-in)", () => {
  it("seeded datasets up to N=5000 at 64/384 dimensions match exact top-k bytes including ties", () => {
    for (const [size, dimensions, seed] of [[257, 64, 7], [1000, 384, 11], [5000, 64, 23], [5000, 384, 41]]) {
      const data = rows(size!, dimensions!, seed!);
      const index = build(data, { iterations: 2 });
      const next = random(seed! + 100);
      const queries = [data[0]!.vector, randomVector(next, dimensions!), randomVector(next, dimensions!)];
      for (const query of queries) {
        for (const k of [1, 7, 31]) expectExact(index, data, query, k);
      }
      // The first query has repeated identical vectors; assert the tie actually reaches the head.
      const ties = exact(data, data[0]!.vector, 7);
      expect(ties[0]!.score).toBe(ties[1]!.score);
    }
  }, 180_000);

  it("scanned is less than total on clustered data without changing exact results", () => {
    const next = random(71);
    const data = Array.from({ length: 1024 }, (_, i) => ({
      id: `clustered-${String(i).padStart(4, "0")}`,
      vector: unit(Array.from({ length: 64 }, (_, axis) => (axis === i % 16 ? 1 : 0) + (next() - 0.5) * 0.001))
    }));
    const index = build(data);
    const query = Array.from({ length: 64 }, (_, axis) => axis === 0 ? 1 : 0);
    const result = expectExact(index, data, query, 5);
    expect(result.stats.scanned).toBeLessThan(result.stats.total);
    expect(result.stats.clustersVisited).toBeGreaterThan(0);
    expect(result.stats.clustersVisited).toBeLessThan(Math.ceil(Math.sqrt(data.length)));
    // Stats count scored members, not centroid bounds; unchanged queries have unchanged stats.
    expect(index.search(query, 5)).toStrictEqual(result);
  });

  it("add/remove and replacement keep exactness before and after rebuild", () => {
    let data = rows(192, 64, 97);
    const index = build(data);
    const next = random(101);
    for (let i = 0; i < 24; i += 1) {
      const id = i % 2 === 0 ? data[i]!.id : `new-${i}`;
      const vector = randomVector(next, 64);
      index.add(id, vector);
      data = data.filter((row) => row.id !== id);
      data.push({ id, vector });
      expect(index.size).toBe(data.length);
      expectExact(index, data, vector, 7);
      const removed = data[i + 1]!.id;
      expect(index.remove(removed)).toBe(true);
      expect(index.remove(removed)).toBe(false);
      data = data.filter((row) => row.id !== removed);
      expectExact(index, data, randomVector(next, 64), 13);
    }
    index.rebuild();
    expectExact(index, data, randomVector(next, 64), 20);
    for (const row of data) expect(index.remove(row.id)).toBe(true);
    expect(index.size).toBe(0);
    index.rebuild();
    index.add("new-dimension", [1, 0]);
    expectExact(index, [{ id: "new-dimension", vector: [1, 0] }], [1, 0], 1);
  });

  it("k greater than N returns every member in exact order", () => {
    const data = rows(19, 64, 103);
    const index = build(data);
    const result = expectExact(index, data, data[0]!.vector, 100);
    expect(result.results).toHaveLength(data.length);
    expect(result.stats.scanned).toBe(data.length);
    expect(index.search(data[0]!.vector, 0)).toStrictEqual({
      results: [], stats: { scanned: 0, total: data.length, clustersVisited: 0 }
    });
  });

  it("zero vectors and an empty index have finite deterministic results", () => {
    const empty = createClusterIndex();
    empty.rebuild();
    expect(empty.search([0, 0], 8)).toStrictEqual({
      results: [], stats: { scanned: 0, total: 0, clustersVisited: 0 }
    });
    expect(empty.remove("missing")).toBe(false);
    const data = [
      { id: "z", vector: [0, 0] }, { id: "a", vector: [0, 0] },
      { id: "b", vector: [-1, 0] }, { id: "c", vector: [1, 0] }
    ];
    const index = build(data);
    expectExact(index, data, [0, 0], 3);
    expectExact(index, data, [1, 0], 3);
    expectExact(index, data, [-1, 0], 3);
    const zeroWidth = [{ id: "z", vector: [] }, { id: "a", vector: [] }];
    expectExact(build(zeroWidth), zeroWidth, [], 2);
  });

  it("two builds and repeated rebuilds are deterministic regardless of insertion order", () => {
    const data = rows(300, 384, 107);
    // Collation-equivalent strings still need a total id order, not insertion-order ties.
    data.push({ id: "é", vector: [...data[0]!.vector] }, { id: "é", vector: [...data[0]!.vector] });
    const left = build(data);
    const right = build([...data].reverse());
    for (const query of [data[0]!.vector, randomVector(random(109), 384)]) {
      const expected = left.search(query, 17);
      expect(right.search(query, 17)).toStrictEqual(expected);
      left.rebuild();
      right.rebuild();
      expect(left.search(query, 17)).toStrictEqual(expected);
      expect(right.search(query, 17)).toStrictEqual(expected);
    }
  });

  it("a later cluster whose bound ties the kth score is visited for the ascending id winner", () => {
    const data = [
      { id: "a-tie", vector: [0.5, Math.sqrt(3) / 2] },
      { id: "y-best", vector: [0.8, -0.6] },
      { id: "z-tie", vector: [0.5, -Math.sqrt(3) / 2] }
    ];
    const index = build(data, { clusterCount: 2, iterations: 2 });
    const result = expectExact(index, data, [1, 0], 2);
    expect(result.results.map((hit) => hit.id)).toEqual(["y-best", "a-tie"]);
    expect(result.stats.clustersVisited).toBe(2);
  });

  it("incremental insertion grows angular radii to cover a new direction", () => {
    const data = [{ id: "left", vector: [-1, 0] }, { id: "right", vector: [1, 0] }];
    const index = build(data, { clusterCount: 2 });
    data.push({ id: "orthogonal", vector: [0, 1] });
    index.add("orthogonal", [0, 1]);
    expectExact(index, data, [0, 1], 1);
    index.remove("left");
    expectExact(index, data.filter((row) => row.id !== "left"), [0, 1], 1);
  });

  it("near-parallel boundary vectors retain exact raw scores rather than rounded or normalised scores", () => {
    const data = Array.from({ length: 81 }, (_, i) => {
      const angle = (i - 40) * 1e-8;
      const scale = 0.25 + i / 7;
      return { id: `angle-${String(i).padStart(2, "0")}`, vector: [Math.cos(angle) * scale, Math.sin(angle) * scale] };
    });
    const index = build(data);
    for (const query of [[1, 0], [3, 1e-8], [-1, 0]]) {
      for (const k of [1, 7, 80]) expectExact(index, data, query, k);
    }
    const hugeAndTiny = [
      { id: "huge", vector: [1e300, 1e300] }, { id: "tiny", vector: [1e-300, 1e-300] },
      { id: "subnormal-norm", vector: [1e-160, 2e-160] }, { id: "ordinary", vector: [1, -1] }
    ];
    const fallback = build(hugeAndTiny);
    for (const query of [[1, 0], [1e300, 1e300], [1e-160, 1e-160]]) {
      expectExact(fallback, hugeAndTiny, query, 2);
    }
  });

  it.each([
    { label: "overflow", magnitude: 1e300, expectedScore: -0 },
    { label: "underflow", magnitude: 1e-300, expectedScore: 0 }
  ])("unsafe-query fallback preserves the zero-score id winner and scans every member ($label)", ({ magnitude, expectedScore }) => {
    const data = [{ id: "a", vector: [-1, 0] }, { id: "z", vector: [1, 0] }];
    const query = [magnitude, 0];
    const index = build(data, { clusterCount: 2 });
    // Members are safe: only the query predicate can prevent pruning the negative-direction a.
    const expected = exact(data, query, data.length);
    expect(expected).toStrictEqual([{ id: "a", score: expectedScore }, { id: "z", score: 0 }]);
    const result = expectExact(index, data, query, 1);
    expect(result.results.map((hit) => hit.id)).toEqual(["a"]);
    expect(scoreBytes(result.results[0]!.score)).toStrictEqual(scoreBytes(expected[0]!.score));
    expect(result.stats).toStrictEqual({ scanned: 2, total: 2, clustersVisited: 2 });
  });

  it.each([
    { label: "overflow", magnitude: 1e300, expectedScore: -0 },
    { label: "underflow", magnitude: 1e-300, expectedScore: 0 }
  ])("unsafe-member fallback preserves the zero-score id winner and scans every member ($label)", ({ magnitude, expectedScore }) => {
    const data = [{ id: "a", vector: [-magnitude, 0] }, { id: "z", vector: [0, 1] }];
    const query = [1, 0];
    const index = build(data, { clusterCount: 2 });
    // The query is safe: only cover's unsafe-member branch protects a behind the orthogonal z.
    const expected = exact(data, query, data.length);
    expect(expected).toStrictEqual([{ id: "a", score: expectedScore }, { id: "z", score: 0 }]);
    const result = expectExact(index, data, query, 1);
    expect(result.results.map((hit) => hit.id)).toEqual(["a"]);
    expect(scoreBytes(result.results[0]!.score)).toStrictEqual(scoreBytes(expected[0]!.score));
    expect(result.stats).toStrictEqual({ scanned: 2, total: 2, clustersVisited: 2 });
  });

  it("copies caller vectors and ignores inherited or accessor option fields", () => {
    let getterCalls = 0;
    const inherited = Object.create({ clusterCount: 0, iterations: 0 }) as ClusterIndexOptions;
    const accessor = Object.defineProperty({}, "clusterCount", { get() { getterCalls += 1; return 0; } });
    for (const options of [inherited, accessor]) {
      const index = createClusterIndex(options);
      const vector = [1, 0];
      index.add("copy", vector);
      vector[0] = -1;
      index.rebuild();
      expect(index.search([1, 0], 1).results).toStrictEqual([{ id: "copy", score: 1 }]);
    }
    const bad = [1, 0];
    Object.defineProperty(bad, "1", { get() { getterCalls += 1; return 0; } });
    const index = createClusterIndex();
    expect(() => index.add("accessor", bad)).toThrow(TypeError);
    expect(() => index.add("hole", Array<number>(2))).toThrow(TypeError);
    expect(getterCalls).toBe(0);
    expect(index.size).toBe(0);
  });

  it("search restricted to an admitted id set matches the exact top-k over that subset, ties included", () => {
    const data = rows(2000, 64, 131);
    const index = build(data);
    const next = random(137);
    // About 30% admitted, plus every repeated duplicate except the first, so ties survive inside the subset.
    const subset = data.filter((row, i) => i !== 0 && (i % 37 === 0 || next() < 0.3));
    const admitted = new Set(subset.map((row) => row.id));
    expect(admitted.size).toBeGreaterThan(500);
    expect(admitted.size).toBeLessThan(800);
    const ties = exact(subset, data[0]!.vector, 2);
    expect(ties[0]!.score).toBe(ties[1]!.score);
    for (const query of [data[0]!.vector, randomVector(next, 64), randomVector(next, 64)]) {
      for (const k of [1, 5, 64]) {
        const actual = index.search(query, k, admitted);
        const expected = exact(subset, query, k);
        expect(JSON.stringify(actual.results)).toBe(JSON.stringify(expected));
        expect(actual.results.map((hit) => scoreBytes(hit.score))).toStrictEqual(expected.map((hit) => scoreBytes(hit.score)));
        expect(actual.stats.total).toBe(subset.length);
        expect(actual.stats.scanned).toBeLessThanOrEqual(subset.length);
      }
    }
  }, 60_000);

  it("an admitted id set never returns non-admitted ids and reports total as the admitted count", () => {
    const data = rows(300, 64, 139);
    const index = build(data);
    const admitted = new Set([...data.filter((_, i) => i % 3 === 1).map((row) => row.id), "not-indexed"]);
    const present = data.filter((row) => admitted.has(row.id));
    const all = index.search(data[1]!.vector, 1000, admitted);
    expect(all.results).toHaveLength(present.length);
    expect(all.results.every((hit) => admitted.has(hit.id))).toBe(true);
    expect(all.stats).toStrictEqual({ scanned: present.length, total: present.length, clustersVisited: all.stats.clustersVisited });
    const top = index.search(data[0]!.vector, 10, admitted);
    expect(top.results.every((hit) => admitted.has(hit.id))).toBe(true);
    expect(top.stats.total).toBe(present.length);
    expect(index.search(data[0]!.vector, 5, new Set(["not-indexed"]))).toStrictEqual({
      results: [], stats: { scanned: 0, total: 0, clustersVisited: 0 }
    });
  });

  it("invalid inputs fail atomically without corrupting existing entries", () => {
    const index = build([{ id: "kept", vector: [1, 0] }]);
    for (const vector of [[NaN, 0], [Infinity, 0], [1, 0, 0]]) {
      expect(() => index.add("kept", vector)).toThrow();
    }
    for (const k of [-1, 1.5, NaN, Infinity]) expect(() => index.search([1, 0], k)).toThrow(RangeError);
    expect(() => index.search([1], 1)).toThrow(RangeError);
    expect(() => createClusterIndex({ clusterCount: 0 })).toThrow(RangeError);
    expect(() => createClusterIndex({ iterations: 1.5 })).toThrow(RangeError);
    expect(index.size).toBe(1);
    expect(index.search([1, 0], 1).results).toStrictEqual([{ id: "kept", score: 1 }]);
  });
});
