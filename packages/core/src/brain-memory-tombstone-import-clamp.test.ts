import { describe, expect, it } from "vitest";
import { BrainMemoryBackend, type BrainTombstoneState } from "./brain-memory.js";

const START = Date.parse("2026-03-01T00:00:00.000Z");
const MIN = 60_000;
const entry = (id: string, tombstonedAt: number, patch: Record<string, unknown> = {}, record: Record<string, unknown> = {}): BrainTombstoneState => ({
  state: { record: { id, content: `synthetic ${id}`, tags: ["t"], ...record }, tier: "episodic", useLog: [], strength: 1, assocEdges: [], ...patch },
  tombstonedAt,
  reason: "evicted"
} as unknown as BrainTombstoneState);
const backend = () => new BrainMemoryBackend({ now: () => START });

describe("importTombstones keeps a tombstone stamped ahead of this clock", () => {
  it("a tombstone stamped 10 minutes ahead is imported, with its time clamped to this clock", () => {
    const store = backend();
    store.importTombstones([entry("ahead", START + 10 * MIN)]);
    expect(store.listTombstones().map((t) => [t.id, t.tombstonedAt])).toEqual([["ahead", new Date(START).toISOString()]]);
    expect(store.restore("ahead")).toBe(true);
  });

  it("a tombstone one hour ahead is kept", () => {
    const store = backend();
    store.importTombstones([entry("hour", START + 60 * MIN)]);
    expect(store.listTombstones().map((t) => t.id)).toEqual(["hour"]);
  });

  it("the clamp is recorded as a count and carries no id or value", () => {
    const store = backend();
    store.importTombstones([entry("a", START + 10 * MIN), entry("b", START + 2 * MIN), entry("c", START - MIN)]);
    expect((store as unknown as { tombstonesClamped: number }).tombstonesClamped).toBe(1);
  });

  it("a stamp outside the Date range is still skipped", () => {
    const store = backend();
    store.importTombstones([entry("huge", 8.64e15 + 1), entry("ok", START)]);
    expect(store.listTombstones().map((t) => t.id)).toEqual(["ok"]);
  });
});
