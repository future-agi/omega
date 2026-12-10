import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { evictDecayedMemories, MEMORY_DECAY_EVICTION_REASON } from "./memory-decay-eviction.js";
import { verifiablyDeleteMemory } from "./memory-deletion.js";
import { runMemoryMaintenance } from "./memory-maintenance.js";
import { exportPortableMemoryBundleFromStore } from "./memory-portability.js";
import { FileMemoryStore, InMemoryMemoryStore, type MemoryStore } from "./stores/memory.js";
import { MemoryTombstoneUnsupportedError, supportsMemoryTombstones, type MemoryTombstoneStore } from "./stores/memory-tombstones.js";

const DAY = 24 * 60 * 60 * 1000;
const T0 = Date.parse("2026-01-01T00:00:00.000Z");
const at = (days: number) => () => new Date(T0 + days * DAY).toISOString();
const SECRET = "EVICTED-CANARY-ZEBRA-4471";
const dirs: string[] = [];
afterAll(async () => { await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))); });

type Both = MemoryStore & MemoryTombstoneStore;
async function open(kind: "in-memory" | "file", options: { tombstoneRetentionMs?: number } = {}): Promise<{ store: Both; reopen: () => Both; file?: string }> {
  if (kind === "in-memory") { const store = new InMemoryMemoryStore(options); return { store, reopen: () => store }; }
  const dir = await mkdtemp(path.join(tmpdir(), "omega-tombstone-"));
  dirs.push(dir);
  const file = path.join(dir, "memory.json");
  return { store: new FileMemoryStore(file, options), reopen: () => new FileMemoryStore(file, options), file };
}
const operational = { omegaRetentionClass: "operational" } as const;
async function put(store: MemoryStore, content: string, metadata: Record<string, never | string | boolean> = operational) {
  return store.put({ scope: "workspace", workspaceId: "w", content, tags: [], importance: 0.5, metadata });
}

describe.each(["in-memory", "file"] as const)("recoverable tombstones (%s)", (kind) => {
  it("(1) never reads an evicted record back: search, list and ops hold nothing", async () => {
    const { store } = await open(kind);
    const keep = await put(store, "keep this deployment note");
    const gone = await put(store, `${SECRET} deployment note`);
    expect(await store.tombstone(gone.id, { reason: "t", now: at(0) })).toMatchObject({ id: gone.id, reason: "t" });
    expect((await store.search({ text: SECRET, scopes: ["workspace"], workspaceId: "w" })).map((r) => r.record.id)).not.toContain(gone.id);
    expect((await store.list()).map((r) => r.id)).toEqual([keep.id]);
    expect(JSON.stringify(await (store as unknown as InMemoryMemoryStore).listOperations())).not.toContain(SECRET);
    expect(JSON.stringify(await store.listTombstones())).not.toContain(SECRET); // content-free list
  });

  it("(2) exports lack the evicted record", async () => {
    const { store } = await open(kind);
    const gone = await put(store, `${SECRET} to export`);
    await put(store, "stays");
    await store.tombstone(gone.id, { reason: "t" });
    const connector = store as unknown as InMemoryMemoryStore;
    expect(JSON.stringify(await connector.exportSnapshot())).not.toContain(SECRET);
    expect(JSON.stringify(await exportPortableMemoryBundleFromStore(connector, { exporterId: "t" }))).not.toContain(SECRET);
  });

  it("(3) erase includes tombstones: restore then fails and the store holds no bytes", async () => {
    const { store, reopen, file } = await open(kind);
    const gone = await put(store, `${SECRET} to erase`);
    await store.tombstone(gone.id, { reason: "t" });
    const receipt = await verifiablyDeleteMemory(store, gone.id);
    expect(receipt).toMatchObject({ found: true, deleted: true, verified: true, tombstonesErased: 1 });
    expect(await store.restore(gone.id)).toBeUndefined();
    expect(await reopen().restore(gone.id)).toBeUndefined();
    expect(await store.listTombstones()).toEqual([]);
    if (file !== undefined) {
      for (const name of await readdir(path.dirname(file))) expect(await readFile(path.join(path.dirname(file), name), "utf8")).not.toContain(SECRET);
    }
  });

  it("a plain delete of a tombstoned id erases it for good", async () => {
    const { store } = await open(kind);
    const gone = await put(store, `${SECRET} plain`);
    await store.tombstone(gone.id, { reason: "t" });
    expect(await store.delete(gone.id)).toBe(true);
    expect(await store.restore(gone.id)).toBeUndefined();
  });

  it("(4) purge horizon: 30 days by default, 0 purges at once, configurable", async () => {
    const { store } = await open(kind);
    expect(store.tombstoneRetentionMs).toBe(30 * DAY);
    const a = await put(store, "a");
    await store.tombstone(a.id, { reason: "t", now: at(0) });
    expect(await store.purgeTombstones({ now: at(29) })).toBe(0);
    expect(await store.purgeTombstones({ now: at(31) })).toBe(1);
    expect(await store.restore(a.id)).toBeUndefined();
    const zero = await open(kind, { tombstoneRetentionMs: 0 });
    const b = await put(zero.store, "b");
    await zero.store.tombstone(b.id, { reason: "t", now: at(0) });
    expect(await zero.store.purgeTombstones({ now: at(0) })).toBe(1);
    expect(() => new InMemoryMemoryStore({ tombstoneRetentionMs: -1 }).tombstoneRetentionMs).toThrow(TypeError);
  });

  it("restore brings back the same record under the same id; an evicted record is restorable, an erased one is not", async () => {
    const { store, reopen } = await open(kind);
    const rec = await put(store, "restorable note");
    await store.tombstone(rec.id, { reason: "t" });
    const back = await reopen().restore(rec.id);
    expect(back).toMatchObject({ id: rec.id, content: "restorable note", createdAt: rec.createdAt });
    expect((await store.list()).map((r) => r.id)).toContain(rec.id);
    expect(await store.listTombstones()).toEqual([]);
  });

  it("tenant gate: another tenant cannot tombstone, list or restore", async () => {
    const { store } = await open(kind);
    const rec = await store.put({ scope: "user", ownerId: "alice", content: "alice note", tags: [], importance: 0.5 });
    expect(await store.tombstone(rec.id, { reason: "t", identity: { ownerId: "bob" } })).toBeUndefined();
    await store.tombstone(rec.id, { reason: "t", identity: { ownerId: "alice" } });
    expect(await store.listTombstones({ identity: { ownerId: "bob" } })).toEqual([]);
    expect(await store.restore(rec.id, { identity: { ownerId: "bob" } })).toBeUndefined();
    expect(await store.listTombstones({ identity: { ownerId: "alice" } })).toHaveLength(1);
  });

  it("(5) a store with no encryption mode writes the sidecar with owner-only permissions", async () => {
    if (kind !== "file") return;
    const { store, file } = await open(kind);
    const rec = await put(store, "perm");
    await store.tombstone(rec.id, { reason: "t" });
    const { statSync } = await import("node:fs");
    expect(statSync(`${file}.tombstones.json`).mode & 0o777).toBe(0o600);
  });
});

describe.each(["in-memory", "file"] as const)("decay eviction (%s)", (kind) => {
  const old = at(60);
  async function seeded() {
    const { store } = await open(kind);
    const stale = await put(store, `${SECRET} stale lesson`);
    const cited = await put(store, "cited lesson", { ...operational, omegaUsage: { citedUses: 2, lastCitedAt: new Date(T0 + 1 * DAY).toISOString() } } as never);
    const taught = await put(store, "taught policy", { omegaRetentionClass: "taught" });
    const unclassified = await put(store, "no class at all", {});
    const pinned = await put(store, "pinned lesson", { ...operational, pinned: true });
    const human = await store.put({ scope: "workspace", workspaceId: "w", content: "human lesson", tags: ["user-fact"], importance: 0.5, metadata: operational });
    return { store, stale, others: [cited, taught, unclassified, pinned, human] };
  }
  const fresh = (record: { updatedAt: string }) => () => new Date(Date.parse(record.updatedAt) + 60 * DAY).toISOString();

  it("soft-deletes only the uncited operational memory past its window; the rest are exempt", async () => {
    const { store, stale, others } = await seeded();
    const result = await evictDecayedMemories(store, { now: fresh(stale) });
    expect(result.evicted).toEqual([stale.id]);
    const live = (await store.list()).map((r) => r.id);
    for (const other of others) expect(live).toContain(other.id);
    expect(live).not.toContain(stale.id);
    expect((await store.listTombstones())[0]).toMatchObject({ id: stale.id, reason: MEMORY_DECAY_EVICTION_REASON });
    expect(await store.restore(stale.id)).toMatchObject({ id: stale.id });
  });

  it("an own decayEviction:false turns it off; a dry run tombstones nothing", async () => {
    const { store, stale } = await seeded();
    expect(await evictDecayedMemories(store, { now: fresh(stale), decayEviction: false })).toMatchObject({ enabled: false, evicted: [] });
    expect(await evictDecayedMemories(store, { now: fresh(stale), dryRun: true })).toMatchObject({ candidates: [stale.id], evicted: [] });
    expect(await store.listTombstones()).toEqual([]);
    expect(await evictDecayedMemories(store, { now: () => old().replace("2026", "2025") })).toMatchObject({ evicted: [] });
  });

  it("the maintenance sweep evicts, then purges tombstones past retention", async () => {
    const { store, stale } = await seeded();
    const first = await runMemoryMaintenance(store, { now: fresh(stale) });
    expect(first).toMatchObject({ tombstonesPurged: 0, eviction: { evicted: [stale.id] } });
    const later = () => new Date(Date.parse(fresh(stale)()) + 31 * DAY).toISOString();
    expect((await runMemoryMaintenance(store, { now: later })).tombstonesPurged).toBe(1);
    expect(await store.restore(stale.id)).toBeUndefined();
  });
});

describe("a store that cannot tombstone refuses eviction", () => {
  it("throws the named error and deletes nothing", async () => {
    const inner = new InMemoryMemoryStore();
    const rec = await put(inner, "stale");
    const bare: MemoryStore = { put: (r, o) => inner.put(r, o), search: (q) => inner.search(q), list: (s, o) => inner.list(s, o), delete: (id, o) => inner.delete(id, o) };
    expect(supportsMemoryTombstones(bare)).toBe(false);
    await expect(evictDecayedMemories(bare, { now: at(400) })).rejects.toBeInstanceOf(MemoryTombstoneUnsupportedError);
    expect((await inner.list()).map((r) => r.id)).toEqual([rec.id]);
  });
});
