import { describe, expect, it } from "vitest";
import { DEFAULT_MEMORY_MAINTENANCE_INTERVAL_MS, runMemoryMaintenanceIfDue } from "./memory-maintenance.js";
import { InMemoryMemoryStore } from "./stores/memory.js";

const DAY = 24 * 60 * 60 * 1000;
const T0 = Date.parse("2026-01-01T00:00:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();
const operational = { omegaRetentionClass: "operational" } as const;
const put = (store: InMemoryMemoryStore, content: string) => store.put({ scope: "workspace", workspaceId: "w", content, tags: [], importance: 0.5, metadata: operational });

describe("the automatic maintenance sweep (runMemoryMaintenanceIfDue)", () => {
  it("evicts a due operational record and purges an expired tombstone, and does not run twice inside the interval", async () => {
    const store = new InMemoryMemoryStore({ tombstoneRetentionMs: 1 * DAY });
    const expired = await put(store, "tombstoned long ago");
    await store.tombstone(expired.id, { reason: "t", now: () => iso(T0 - 5 * DAY) });
    const stale = await put(store, "stale lesson");
    const clock = (ms: number) => ({ now: () => iso(ms) });
    const idle = Date.parse(stale.updatedAt) + 60 * DAY;

    const first = await runMemoryMaintenanceIfDue(store, clock(idle));
    expect(first).toMatchObject({ ran: true, result: { tombstonesPurged: 1, eviction: { evicted: [stale.id] } } });
    expect(await store.list()).toEqual([]); // soft delete: the record left every read path
    expect(await store.listTombstones()).toMatchObject([{ id: stale.id, reason: "decay-eviction" }]);

    const second = await put(store, "another stale lesson");
    const inside = await runMemoryMaintenanceIfDue(store, clock(idle + 1000));
    expect(inside).toMatchObject({ ran: false, reason: "not_due" });
    expect((await store.list()).map((r) => r.id)).toEqual([second.id]);

    const later = await runMemoryMaintenanceIfDue(store, clock(idle + DEFAULT_MEMORY_MAINTENANCE_INTERVAL_MS + 1000));
    expect(later).toMatchObject({ ran: true, result: { eviction: { evicted: [second.id] } } });
  });

  it("is per store: another store's sweep is not throttled by this one's", async () => {
    const a = new InMemoryMemoryStore(), b = new InMemoryMemoryStore();
    const now = () => iso(T0);
    expect((await runMemoryMaintenanceIfDue(a, { now })).ran).toBe(true);
    expect((await runMemoryMaintenanceIfDue(b, { now })).ran).toBe(true);
    expect((await runMemoryMaintenanceIfDue(a, { now })).ran).toBe(false);
  });

  it("honours intervalMs and the existing eviction limit", async () => {
    const store = new InMemoryMemoryStore();
    const one = await put(store, "one"), two = await put(store, "two");
    const idle = Date.parse(one.updatedAt) + 60 * DAY;
    const first = await runMemoryMaintenanceIfDue(store, { now: () => iso(idle), intervalMs: 1000, limit: 1 });
    expect(first.ran && first.result?.eviction.evicted).toHaveLength(1);
    expect((await runMemoryMaintenanceIfDue(store, { now: () => iso(idle + 500), intervalMs: 1000, limit: 1 })).ran).toBe(false);
    const third = await runMemoryMaintenanceIfDue(store, { now: () => iso(idle + 1500), intervalMs: 1000, limit: 1 });
    expect(third.ran && third.result?.eviction.evicted).toHaveLength(1);
    expect(await store.list()).toEqual([]);
    expect([one.id, two.id].sort()).toEqual((await store.listTombstones()).map((t) => t.id).sort());
  });

  it("an own decayEviction:false evicts nothing but still purges expired tombstones", async () => {
    const store = new InMemoryMemoryStore({ tombstoneRetentionMs: 0 });
    const stale = await put(store, "stale");
    const gone = await put(store, "gone");
    await store.tombstone(gone.id, { reason: "t", now: () => iso(T0) });
    const idle = Date.parse(stale.updatedAt) + 60 * DAY;
    const off = await runMemoryMaintenanceIfDue(store, { now: () => iso(idle), decayEviction: false });
    expect(off).toMatchObject({ ran: true, result: { tombstonesPurged: 1, eviction: { enabled: false, evicted: [] } } });
    expect((await store.list()).map((r) => r.id)).toEqual([stale.id]);
  });

  it("never runs when the maintenance option is an own false", async () => {
    const store = new InMemoryMemoryStore();
    const stale = await put(store, "stale");
    const result = await runMemoryMaintenanceIfDue(store, { now: () => iso(Date.parse(stale.updatedAt) + 60 * DAY), maintenance: false });
    expect(result).toEqual({ ran: false, reason: "disabled" });
    expect(await store.list()).toHaveLength(1);
  });

  it("a store with no tombstone layer is skipped quietly, and deletes nothing", async () => {
    const plain = { list: async () => [], put: async () => { throw new Error("no"); }, delete: async () => { throw new Error("must not delete"); } } as never;
    expect(await runMemoryMaintenanceIfDue(plain, { now: () => iso(T0) })).toEqual({ ran: false, reason: "unsupported" });
  });
});
