/**
 * The tombstone list of a FileMemoryStore stays consistent with its records and its exports:
 * an id a store holds live is never added to its list by an import, a restore or `recordErasedIds`,
 * and an export scoped to one owner carries no erased ids that cannot be shown to be that owner's.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FileMemoryStore, createMemorySnapshotBundle } from "./stores/memory.js";
import { verifiablyDeleteMemory } from "./memory-deletion.js";
import { exportPortableMemoryBundleFromStore, verifyPortableMemoryBundle } from "./memory-portability.js";
import { importPortableMemoryBundle } from "./memory-portability-transfer.js";

const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
});
async function store(name: string): Promise<FileMemoryStore> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-erase-scope-"));
  dirs.push(dir);
  return new FileMemoryStore(path.join(dir, name));
}
const base = { kind: "note" as const, scope: "workspace" as const, workspaceId: "ws", tags: [], importance: 0.5 };
const fast = { verifyAttempts: 1, verifyRetryDelayMs: 0 };

describe("an id the store holds live is not put on its tombstone list", () => {
  it("incremental sync: importing a later bundle that carries the id as erased keeps the store's own export valid", async () => {
    const a = await store("a.json");
    const r1 = await a.put({ ...base, content: "shared note" });
    const p1 = await exportPortableMemoryBundleFromStore(a, { exporterId: "a", operations: [] });
    const s = await store("s.json");
    expect((await importPortableMemoryBundle(p1, s, { preserveIds: true })).refused).toBe(false);
    expect((await s.list()).map((r) => r.id)).toContain(r1.id);
    await verifiablyDeleteMemory(a, r1.id, fast);
    await a.put({ ...base, content: "a later note" });
    const p2 = await exportPortableMemoryBundleFromStore(a, { exporterId: "a", operations: [] });
    expect(p2.erasedIds).toEqual([r1.id]);
    expect((await importPortableMemoryBundle(p2, s, { preserveIds: true })).refused).toBe(false);
    expect(await s.erasedIds()).not.toContain(r1.id); // the store still holds r1, so it does not list it as erased
    const exported = await exportPortableMemoryBundleFromStore(s, { exporterId: "s" });
    expect(verifyPortableMemoryBundle(exported)).toMatchObject({ ok: true });
    const snapshot = await s.exportSnapshot();
    await expect(s.restoreSnapshot(snapshot)).resolves.toBeDefined(); // its own backup restores without allowErased
  });

  it("restoring a bundle whose records include an id its erasedIds also lists leaves that id live and off the list", async () => {
    const s = await store("s.json");
    const r1 = await s.put({ ...base, content: "kept" });
    const snapshot = await s.exportSnapshot();
    const bundle = createMemorySnapshotBundle({ snapshot: snapshot.snapshot, records: snapshot.records, blocks: snapshot.blocks, links: snapshot.links, operations: snapshot.operations, erasedIds: [r1.id] });
    await s.restoreSnapshot(bundle);
    expect((await s.list()).map((r) => r.id)).toContain(r1.id);
    expect(await s.erasedIds()).not.toContain(r1.id);
    await expect(s.restoreSnapshot(await s.exportSnapshot())).resolves.toBeDefined();
  });

  it("recordErasedIds skips an id the store holds live and lists the others", async () => {
    const s = await store("s.json");
    const live = await s.put({ ...base, content: "live" });
    await s.recordErasedIds([live.id, "gone-elsewhere"]);
    expect(await s.erasedIds()).toEqual(["gone-elsewhere"]);
  });
});

describe("a scoped export does not reveal other owners' erased ids", () => {
  it("exportSnapshot({ ownerId }) carries no erased ids, and the unscoped export still carries them", async () => {
    const s = await store("s.json");
    const bobs = await s.put({ ...base, ownerId: "bob", content: "bob medical note" });
    await s.put({ ...base, ownerId: "alice", content: "alice note" });
    await verifiablyDeleteMemory(s, bobs.id, fast);
    const scoped = await s.exportSnapshot({ ownerId: "alice", includeOperations: false });
    expect(JSON.stringify(scoped)).not.toContain(bobs.id);
    expect(scoped.erasedIds ?? []).toEqual([]);
    const whole = await s.exportSnapshot();
    expect(whole.erasedIds).toEqual([bobs.id]);
    const target = await store("t.json");
    await target.restoreSnapshot(scoped);
    expect(await target.erasedIds()).toEqual([]);
  });

  it("carries no erased ids for a scope, agent or workspace export either", async () => {
    const s = await store("s.json");
    const gone = await s.put({ ...base, content: "bye" });
    await s.put({ ...base, content: "stay" });
    await verifiablyDeleteMemory(s, gone.id, fast);
    for (const options of [{ scope: "workspace" as const }, { agentId: "a1" }, { workspaceId: "ws" }]) {
      expect((await s.exportSnapshot(options)).erasedIds ?? []).toEqual([]);
    }
  });
});
