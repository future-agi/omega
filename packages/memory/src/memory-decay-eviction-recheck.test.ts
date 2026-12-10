import { describe, expect, it } from "vitest";
import { evictDecayedMemories } from "./memory-decay-eviction.js";
import { InMemoryMemoryStore } from "./stores/memory.js";

const DAY = 24 * 60 * 60 * 1000;
const operational = { omegaRetentionClass: "operational" } as const;

describe("decay eviction re-checks each candidate right before it tombstones it", () => {
  it("a record pinned after the snapshot is not tombstoned", async () => {
    const store = new InMemoryMemoryStore();
    const first = await store.put({ scope: "workspace", workspaceId: "w", content: "first stale", tags: [], importance: 0.5, metadata: operational });
    const second = await store.put({ scope: "workspace", workspaceId: "w", content: "second stale", tags: [], importance: 0.5, metadata: operational });
    const real = store.tombstone.bind(store);
    let touched = false;
    store.tombstone = async (id, options) => {
      if (!touched) { touched = true; await store.update(second.id, { metadata: { ...operational, pinned: true } }); } // another run pins it mid-sweep
      return real(id, options);
    };
    const now = () => new Date(Date.parse(second.updatedAt) + 60 * DAY).toISOString();
    const result = await evictDecayedMemories(store, { now });
    expect(result.evicted).toEqual([first.id]);
    expect((await store.list()).map((record) => record.id)).toEqual([second.id]);
    expect(await store.listTombstones()).toMatchObject([{ id: first.id }]);
  });
});
