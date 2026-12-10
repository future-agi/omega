/**
 * Known issue "Erasure stops at the store": what this store produces carries the erased ids (a tombstone
 * list kept with the store), and an import or restore refuses an erased id unless it is explicitly re-added.
 */
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FileMemoryStore, InMemoryMemoryStore } from "./stores/memory.js";
import { verifiablyDeleteMemory } from "./memory-deletion.js";
import { exportPortableMemoryBundleFromStore, verifyPortableMemoryBundle } from "./memory-portability.js";
import { importPortableMemoryBundle } from "./memory-portability-transfer.js";

const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
});
async function store(name = "memory.json"): Promise<FileMemoryStore> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-erase-"));
  dirs.push(dir);
  return new FileMemoryStore(path.join(dir, name));
}
const base = { kind: "note" as const, scope: "workspace" as const, workspaceId: "ws", tags: [], importance: 0.5 };
const fast = { verifyAttempts: 1, verifyRetryDelayMs: 0 };

describe("erasure leaves a tombstone that our own bundles carry", () => {
  it("records the erased id in the store's list, which survives a reopen", async () => {
    const s = await store();
    const gone = await s.put({ ...base, content: "forget me" });
    await s.put({ ...base, content: "keep me" });
    await verifiablyDeleteMemory(s, gone.id, fast);
    expect(await s.erasedIds()).toEqual([gone.id]);
    expect(await new FileMemoryStore((s as unknown as { filePath: string }).filePath).erasedIds()).toEqual([gone.id]);
  });

  it("a plain delete (no redaction) is not an erasure", async () => {
    const s = await store();
    const r = await s.put({ ...base, content: "x" });
    await s.delete(r.id);
    expect(await s.erasedIds()).toEqual([]);
  });

  it("the snapshot bundle carries the list, and a restore into a store that erased the id refuses it", async () => {
    const source = await store("a.json");
    const gone = await source.put({ ...base, content: "forget me" });
    const bundle = await source.exportSnapshot();
    expect(bundle.records.map((r) => r.id)).toContain(gone.id);
    await verifiablyDeleteMemory(source, gone.id, fast);
    const later = await source.exportSnapshot();
    expect(later.erasedIds).toEqual([gone.id]);
    // The old bundle (a backup of ours) is refused by the store that erased the id.
    await expect(source.restoreSnapshot(bundle)).rejects.toThrow(/erased/);
    expect((await source.list()).map((r) => r.id)).not.toContain(gone.id);
    // A restore may be explicit.
    await source.restoreSnapshot(bundle, { allowErased: true });
    expect((await source.list()).map((r) => r.id)).toContain(gone.id);
    expect(await source.erasedIds()).toEqual([]);
  });

  it("restoring a bundle that carries tombstones into another store adds them to its list", async () => {
    const source = await store("a.json");
    const gone = await source.put({ ...base, content: "forget me" });
    await source.put({ ...base, content: "keep" });
    await verifiablyDeleteMemory(source, gone.id, fast);
    const bundle = await source.exportSnapshot();
    const target = await store("b.json");
    await target.restoreSnapshot(bundle);
    expect(await target.erasedIds()).toEqual([gone.id]);
  });

  it("the portable bundle carries the list, seals it, and an import refuses an erased id", async () => {
    const source = await store("a.json");
    const gone = await source.put({ ...base, content: "forget me" });
    const keep = await source.put({ ...base, content: "keep" });
    const before = await exportPortableMemoryBundleFromStore(source, { exporterId: "t" });
    await verifiablyDeleteMemory(source, gone.id, fast);
    const after = await exportPortableMemoryBundleFromStore(source, { exporterId: "t" });
    expect(after.erasedIds).toEqual([gone.id]);
    expect(verifyPortableMemoryBundle(after).ok).toBe(true);
    expect(verifyPortableMemoryBundle({ ...after, erasedIds: [] }).ok).toBe(false); // sealed
    // The old backup, imported into the store that erased the id (new ids or kept ids alike).
    for (const preserveIds of [false, true]) {
      const refused = await importPortableMemoryBundle(before, source, { preserveIds });
      expect(refused.refused).toBe(true);
      expect(refused.erasedRecordIds).toEqual([gone.id]);
    }
    expect((await source.list()).map((r) => r.id)).toEqual([keep.id]);
    // The new bundle brings the tombstone to a store that never saw the erasure, and then refuses the old one.
    const target = await store("b.json");
    await importPortableMemoryBundle(after, target);
    expect(await target.erasedIds()).toEqual([gone.id]);
    expect((await importPortableMemoryBundle(before, target)).refused).toBe(true);
    // Explicit re-add.
    const readded = await importPortableMemoryBundle(before, source, { allowErased: true });
    expect(readded.refused).toBe(false);
    expect(await source.erasedIds()).toEqual([]);
  });

  it("a bundle that lists an id as erased and also holds that record is not valid", async () => {
    const source = await store("a.json");
    const r = await source.put({ ...base, content: "x" });
    const bundle = await exportPortableMemoryBundleFromStore(source, { exporterId: "t", erasedIds: [r.id] });
    expect(verifyPortableMemoryBundle(bundle).ok).toBe(false);
  });

  it("a store without a tombstone list still imports", async () => {
    const source = await store("a.json");
    await source.put({ ...base, content: "x" });
    const bundle = await exportPortableMemoryBundleFromStore(source, { exporterId: "t" });
    expect((await importPortableMemoryBundle(bundle, new InMemoryMemoryStore())).imported).toBe(1);
  });

  it("the erased text is not in the file the store kept", async () => {
    const s = await store();
    const gone = await s.put({ ...base, content: "TOMBSTONE-TEXT-991" });
    await verifiablyDeleteMemory(s, gone.id, fast);
    const raw = await readFile((s as unknown as { filePath: string }).filePath, "utf8");
    expect(raw).not.toContain("TOMBSTONE-TEXT-991");
  });
});
