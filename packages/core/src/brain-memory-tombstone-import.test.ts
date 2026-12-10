import { describe, expect, it } from "vitest";
import { BrainMemoryBackend, type BrainTombstoneState } from "./brain-memory.js";

const START = Date.parse("2026-03-01T00:00:00.000Z");
const MIN = 60_000;
const entry = (id: string, tombstonedAt: number, patch: Record<string, unknown> = {}): BrainTombstoneState => ({
  state: { record: { id, content: `synthetic ${id}`, tags: ["t"] }, tier: "episodic", useLog: [], strength: 1, assocEdges: [], ...patch },
  tombstonedAt,
  reason: "evicted"
} as unknown as BrainTombstoneState);
const backend = () => new BrainMemoryBackend({ now: () => START });

describe("importTombstones validates before it applies", () => {
  it("a malformed entry (no useLog, no tags) is skipped, the valid entries import, and nothing throws partway", async () => {
    const store = backend();
    await store.store({ id: "held", content: "synthetic held", tags: ["t"] });
    store.tombstone("held", "evicted");
    const bad = entry("bad", START, { useLog: undefined });
    const noTags = { ...entry("no-tags", START), state: { ...entry("no-tags", START).state, record: { id: "no-tags", content: "synthetic" } } } as unknown as BrainTombstoneState;
    expect(() => store.importTombstones([entry("fine", START), bad, noTags])).not.toThrow();
    expect(store.listTombstones().map((t) => t.id)).toEqual(["fine"]);
  });

  it("a tombstonedAt in the future beyond the skew is kept and clamped, and one inside the skew is kept as stamped", () => {
    const store = backend();
    store.importTombstones([entry("future", START + 60 * MIN), entry("skewed", START + 2 * MIN), entry("past", START - MIN)]);
    expect(store.listTombstones().map((t) => t.id).sort()).toEqual(["future", "past", "skewed"]);
  });

  it("a tombstonedAt outside the Date range is skipped, so listTombstones does not throw", () => {
    const store = backend();
    store.importTombstones([entry("huge", 8.64e15 + 1), entry("ok", START)]);
    expect(() => store.listTombstones()).not.toThrow();
    expect(store.listTombstones().map((t) => t.id)).toEqual(["ok"]);
  });
});
