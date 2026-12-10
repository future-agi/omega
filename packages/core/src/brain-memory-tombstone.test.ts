import { describe, expect, it } from "vitest";
import { BrainMemoryBackend } from "./brain-memory.js";

const DAY = 86_400_000;
const START = Date.parse("2026-03-01T00:00:00.000Z");

function backend(options: { retention?: number } = {}): { store: BrainMemoryBackend; clock: { t: number } } {
  const clock = { t: START };
  const store = new BrainMemoryBackend({
    now: () => clock.t,
    ...(options.retention !== undefined ? { tombstoneRetentionMs: options.retention } : {})
  });
  return { store, clock };
}

async function seed(store: BrainMemoryBackend): Promise<void> {
  await store.store({ id: "keep", content: "deploy rollback plan for staging", tags: ["deploy"] });
  await store.store({ id: "gone", content: "secret acme rotation token procedure", tags: ["acme"] });
}

describe("brain memory tombstones", () => {
  it("tombstone removes the record from recall, stats, tiers and exportState, and restore brings it back", async () => {
    const { store } = backend();
    await seed(store);
    expect(store.tombstone("gone", "evicted")).toBe(true);
    expect((await store.retrieve("acme rotation token", 5)).map((h) => h.id)).not.toContain("gone");
    expect((await store.stats()).count).toBe(1);
    expect(store.tierCounts().episodic).toBe(1);
    expect(JSON.stringify(store.exportState())).not.toContain("acme rotation");
    expect(store.listTombstones().map((t) => t.id)).toEqual(["gone"]);
    expect(JSON.stringify(store.listTombstones())).not.toContain("acme rotation");
    expect(store.restore("gone")).toBe(true);
    expect((await store.retrieve("acme rotation token", 5)).map((h) => h.id)).toContain("gone");
    expect(store.listTombstones()).toEqual([]);
    expect(store.restore("gone")).toBe(false);
  });

  it("tombstone of an unknown id is false", async () => {
    const { store } = backend();
    expect(store.tombstone("nope", "evicted")).toBe(false);
  });

  it("a tombstone is not in the live export, so importState into another backend cannot restore it", async () => {
    const { store } = backend();
    await seed(store);
    store.tombstone("gone", "evicted");
    const live = store.exportState();
    const other = new BrainMemoryBackend({});
    other.importState(live);
    expect(other.restore("gone")).toBe(false);
  });

  it("erase hard-deletes the live record and its tombstone and counts both", async () => {
    const { store } = backend();
    await seed(store);
    store.tombstone("gone", "evicted");
    expect(store.erase(["gone", "keep"])).toEqual({ live: 1, tombstones: 1 });
    expect(store.restore("gone")).toBe(false);
    expect(store.listTombstones()).toEqual([]);
    expect(store.erase(["keep"])).toEqual({ live: 0, tombstones: 0 });
  });

  it("forget of a tombstoned id removes the tombstone too", async () => {
    const { store } = backend();
    await seed(store);
    store.tombstone("gone", "evicted");
    expect(await store.forget("gone")).toBe(true);
    expect(store.restore("gone")).toBe(false);
  });

  it("the maintenance sweep (decay) hard-deletes tombstones past the 30 day default horizon, not before", async () => {
    const { store, clock } = backend();
    await seed(store);
    store.tombstone("gone", "evicted");
    clock.t = START + 29 * DAY;
    await store.decay();
    expect(store.listTombstones().map((t) => t.id)).toEqual(["gone"]);
    clock.t = START + 31 * DAY;
    await store.decay();
    expect(store.listTombstones()).toEqual([]);
    expect(store.restore("gone")).toBe(false);
  });

  it("tombstoneRetentionMs 0 purges at the next sweep", async () => {
    const { store } = backend({ retention: 0 });
    await seed(store);
    store.tombstone("gone", "evicted");
    await store.decay();
    expect(store.restore("gone")).toBe(false);
  });

  it("purgeTombstones reports how many it removed", async () => {
    const { store, clock } = backend({ retention: DAY });
    await seed(store);
    store.tombstone("gone", "evicted");
    clock.t = START + 2 * DAY;
    expect(store.purgeTombstones()).toBe(1);
    expect(store.purgeTombstones()).toBe(0);
  });
});
