import { describe, expect, it } from "vitest";
import { MemoryRecallPoolIndex } from "./stores/recall-pool.js";
import type { MemoryRecord } from "./types.js";

/**
 * The bounded pool cuts each of its three lists with the stable tie-break (`compareMemoryRecordTie`), so two stores that
 * hold the same records in a different insertion order pick the same candidates. Insertion order never decides a tie.
 */
const STAMP = "2026-09-01T00:00:00.000Z";

function record(index: number): MemoryRecord {
  return {
    id: `mem_${index}`, scope: "global", kind: "semantic", content: `unrelated note number ${index} about topic ${index * 7}`, tags: [],
    importance: 0.5, createdAt: STAMP, updatedAt: STAMP, metadata: {}
  } as MemoryRecord;
}

function pooled(order: readonly number[], limit: number, text: string): string[] {
  const records = order.map(record);
  const held = new Map(records.map((item) => [item.id, item] as const));
  const picked = new MemoryRecallPoolIndex().pool(records, text, limit, held);
  return (picked ?? []).map((item) => item.id).sort();
}

describe("bounded recall pool ties", () => {
  const ascending = Array.from({ length: 40 }, (_, index) => index);
  const descending = [...ascending].reverse();
  const shuffled = [...ascending].sort((left, right) => ((left * 17) % 41) - ((right * 17) % 41));

  it("picks the same recent and important candidates whatever order the records were inserted in", () => {
    const expected = pooled(ascending, 5, "nothing matches this query");
    expect(expected.length).toBeGreaterThan(0);
    expect(pooled(descending, 5, "nothing matches this query")).toEqual(expected);
    expect(pooled(shuffled, 5, "nothing matches this query")).toEqual(expected);
  });

  it("picks the same text-match candidates whatever order the records were inserted in", () => {
    const expected = pooled(ascending, 5, "unrelated note");
    expect(pooled(descending, 5, "unrelated note")).toEqual(expected);
    expect(pooled(shuffled, 5, "unrelated note")).toEqual(expected);
  });
});
