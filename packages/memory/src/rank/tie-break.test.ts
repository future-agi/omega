import { describe, expect, it } from "vitest";

import { InMemoryMemoryStore } from "../stores/memory.js";
import { withBitemporalEnvelope, createBitemporalEnvelope } from "../temporal/index.js";
import { compareMemoryRecordTie, compareMemoryTie, memoryTieContentKey, type MemoryTieRecord } from "./tie-break.js";

const record = (id: string, content: string, extra: Partial<MemoryTieRecord> = {}): MemoryTieRecord => ({ id, content, scope: "workspace", tags: [], ...extra });
const sourced = (timestamp: string) => ({ source: { timestamp } }) as MemoryTieRecord["metadata"];

describe("compareMemoryTie — the order two equivalent stores share for a tied score", () => {
  it("orders by score first, higher first", () => {
    expect(compareMemoryTie({ score: 2, record: record("a", "x") }, { score: 1, record: record("b", "a") })).toBeLessThan(0);
    expect(compareMemoryTie({ score: 1, record: record("a", "x") }, { score: 2, record: record("b", "a") })).toBeGreaterThan(0);
  });

  it("then by the specificity key when both rows carry one, higher first", () => {
    const low = { score: 1, resolution: 0.2, record: record("a", "a") };
    const high = { score: 1, resolution: 0.9, record: record("b", "b") };
    expect(compareMemoryTie(low, high)).toBeGreaterThan(0);
    expect(compareMemoryTie(high, low)).toBeLessThan(0);
    // One side without a key is not compared on it: the order falls to the record chain.
    const bare = { score: 1, record: record("a", "a") };
    expect(compareMemoryTie(bare, high)).toBe(compareMemoryRecordTie(bare.record, high.record));
  });

  it("then by the time the data states, newer first, and a stated time before none", () => {
    const old = record("z", "same", { metadata: sourced("2026-01-01T00:00:00.000Z") });
    const recent = record("a", "same", { metadata: sourced("2026-02-01T00:00:00.000Z") });
    const none = record("m", "same");
    expect(compareMemoryRecordTie(recent, old)).toBeLessThan(0);
    expect(compareMemoryRecordTie(old, recent)).toBeGreaterThan(0);
    expect([none, old, recent].sort(compareMemoryRecordTie)).toEqual([recent, old, none]);
    expect([recent, none, old].sort(compareMemoryRecordTie)).toEqual([recent, old, none]);
  });

  it("reads an asserted envelope's valid time but never one the store stamped when it saw the record", () => {
    const stamped = (coverage: "asserted" | "observed", validFrom: string) =>
      withBitemporalEnvelope(undefined, createBitemporalEnvelope({ validFrom, recordedAt: "2026-06-01T00:00:00.000Z", coverage }));
    const asserted = record("z", "same", { metadata: stamped("asserted", "2026-03-01T00:00:00.000Z") });
    const observedLate = record("a", "same", { metadata: stamped("observed", "2026-05-01T00:00:00.000Z") });
    // The observed time is a write-time stamp: it must not outrank the asserted one, and the id (here "a" < "z") must not decide.
    expect(compareMemoryRecordTie(asserted, observedLate)).toBeLessThan(0);
  });

  it("never reads a time the store stamped at write", () => {
    const first = { ...record("b", "same"), createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" };
    const second = { ...record("a", "same"), createdAt: "2026-09-09T00:00:00.000Z", updatedAt: "2026-09-09T00:00:00.000Z" };
    // Same content, no stated time: only the id is left, so the write stamps cannot have decided it.
    expect(compareMemoryRecordTie(first, second)).toBeGreaterThan(0);
  });

  it("then by a content key that ignores the id, the case-preserving whitespace layout and tag order", () => {
    const left = record("id-1", "  the   deploy\nis friday ", { tags: ["b", "a"] });
    const right = record("id-2", "the deploy is friday", { tags: ["a", "b"] });
    expect(memoryTieContentKey(left)).toBe(memoryTieContentKey(right));
    expect(memoryTieContentKey(left)).not.toBe(memoryTieContentKey(record("id-1", "the deploy is Friday", { tags: ["a", "b"] })));
    expect(memoryTieContentKey(left)).not.toBe(memoryTieContentKey({ ...right, scope: "session" }));
    expect(memoryTieContentKey(left)).not.toBe(memoryTieContentKey({ ...right, kind: "episodic" }));
    expect(memoryTieContentKey(left)).not.toBe(memoryTieContentKey({ ...right, tags: ["a"] }));
  });

  it("orders different content by its key, whatever the ids and the arrival order", () => {
    const rows = ["alpha", "beta", "gamma", "delta", "epsilon"].map((content, index) => record(`id-${5 - index}`, content));
    const forward = [...rows].sort(compareMemoryRecordTie).map((row) => row.content);
    const reversed = [...rows].reverse().sort(compareMemoryRecordTie).map((row) => row.content);
    const renamed = rows.map((row, index) => record(`other-${index}`, row.content)).sort(compareMemoryRecordTie).map((row) => row.content);
    expect(reversed).toEqual(forward);
    expect(renamed).toEqual(forward);
  });

  it("uses the id only as the last resort, between records identical to every other step", () => {
    const left = record("mem-a", "same words");
    const right = record("mem-b", "same words");
    expect(compareMemoryRecordTie(left, right)).toBeLessThan(0);
    expect(compareMemoryRecordTie(right, left)).toBeGreaterThan(0);
    expect(compareMemoryRecordTie(left, { ...left })).toBe(0);
  });

  it("is a total order: antisymmetric and transitive over a mixed block", () => {
    const block = [
      record("1", "a", { metadata: sourced("2026-01-01T00:00:00.000Z") }),
      record("2", "b"),
      record("3", "c", { metadata: sourced("2026-01-01T00:00:00.000Z") }),
      record("4", "d", { metadata: sourced("2026-03-01T00:00:00.000Z") }),
      record("5", "e"),
      record("6", "a")
    ];
    for (const x of block) for (const y of block) expect(Math.sign(compareMemoryRecordTie(x, y)) + Math.sign(compareMemoryRecordTie(y, x))).toBe(0);
    for (const x of block) for (const y of block) for (const z of block) {
      if (compareMemoryRecordTie(x, y) <= 0 && compareMemoryRecordTie(y, z) <= 0) expect(compareMemoryRecordTie(x, z)).toBeLessThanOrEqual(0);
    }
  });
});

describe("the tie-break leaves every score as it was", () => {
  const PINNED: ReadonlyArray<readonly [string, ReadonlyArray<readonly [string, number]>]> = [
    ["keyword", [["Alice met Bob in Paris about the deploy on friday", 7.5], ["Alice deploy", 5.5], ["friday release window deploy", 5.5], ["deploy friday release window", 5.5]]],
    ["rrf", [["Alice met Bob in Paris about the deploy on friday", 0.01639344], ["Alice deploy", 0.01612903], ["friday release window deploy", 0.01574803], ["deploy friday release window", 0.01574803]]],
    ["graph and bm25", [["Alice met Bob in Paris about the deploy on friday", 14.97438025086214], ["Alice deploy", 13.5], ["deploy friday release window", 9.577693920576621], ["friday release window deploy", 8.089566297841987]]]
  ];
  it.each(PINNED)("gives the same score to every record: %s", async (label, expected) => {
    const store = new InMemoryMemoryStore(label === "graph and bm25" ? { graph: true, lexical: true } : {});
    for (const [content, tags] of [
      ["Alice met Bob in Paris about the deploy on friday", []],
      ["deploy friday release window", ["ops"]],
      ["friday release window deploy", []],
      ["Carol lunch menu", []],
      ["Alice deploy", ["ops"]]
    ] as const) await store.put({ scope: "workspace", workspaceId: "w", content, tags: [...tags], importance: 0.5 });
    const retrieval = label === "rrf" ? { mode: "hybrid", rankFusion: "rrf" } : label === "keyword" ? { mode: "keyword" } : undefined;
    const rows = await store.search({ text: "Alice deploy friday", scopes: ["workspace"], workspaceId: "w", limit: 10, ...(retrieval === undefined ? {} : { retrieval }) } as never);
    // The scores, not the order inside a tie: that order is what the tie-break decides.
    const byContent = new Map(rows.map((row) => [row.record.content, row.score] as const));
    expect(byContent.size).toBe(expected.length);
    for (const [content, score] of expected) expect(byContent.get(content)).toBe(score);
    expect(rows.map((row) => row.score)).toEqual([...rows.map((row) => row.score)].sort((a, b) => b - a));
  });
});
