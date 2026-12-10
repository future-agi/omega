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

describe("importTombstones validates every field before any change", () => {
  it("a non-string tag rejects the import, keeps the held tombstones, and imports nothing", async () => {
    const store = backend();
    await store.store({ id: "held", content: "synthetic held", tags: ["t"] });
    store.tombstone("held", "evicted");
    expect(() => store.importTombstones([entry("fine", START), entry("bad", START, {}, { tags: [1] })])).toThrow(TypeError);
    expect(store.listTombstones().map((t) => t.id)).toEqual(["held"]);
    expect(store.restore("held")).toBe(true);
  });

  it("a record that imported cleanly restores whole", () => {
    const store = backend();
    store.importTombstones([entry("a", START)]);
    expect(store.restore("a")).toBe(true);
  });
});
