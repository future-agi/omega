import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { writeFileExclusively } from "./memory-file-lock.js";
import { FileMemoryStore } from "./stores/memory.js";

const dirs: string[] = [];
afterAll(async () => { await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))); });
const rec = (content: string) => ({ scope: "workspace" as const, workspaceId: "w", content, tags: [], importance: 0.5, metadata: { omegaRetentionClass: "operational" } });
const settled = async (promise: Promise<unknown>, ms = 150): Promise<boolean> => {
  let done = false;
  void promise.then(() => { done = true; }, () => { done = true; });
  await new Promise((resolve) => setTimeout(resolve, ms));
  return done;
};

/** Another process holding the document's file lock: resolves once it is held; `release` lets it go. */
async function holdFileLock(file: string): Promise<{ release: () => Promise<void> }> {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let held!: () => void;
  const acquired = new Promise<void>((resolve) => { held = resolve; });
  const writing = writeFileExclusively(file, async () => { held(); await gate; return readFile(file, "utf8"); });
  await acquired;
  return { release: async () => { release(); await writing; } };
}

async function parked(count: number, options: { tombstoneRetentionMs?: number } = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-sidecar-lock-"));
  dirs.push(dir);
  const file = path.join(dir, "memory.json");
  const store = new FileMemoryStore(file, options);
  const ids: string[] = [];
  for (let i = 0; i < count; i += 1) {
    const record = await store.put(rec(`parked ${i}`));
    await store.tombstone(record.id, { reason: "t", now: () => "2026-01-01T00:00:00.000Z" });
    ids.push(record.id);
  }
  return { file, store, ids };
}

describe("every sidecar read-modify-write waits for the file lock the document uses", () => {
  it("purgeTombstones waits for a lock another process holds, then purges", async () => {
    const { file, store, ids } = await parked(1, { tombstoneRetentionMs: 1000 });
    const lock = await holdFileLock(file);
    const purging = store.purgeTombstones({ now: () => "2026-03-01T00:00:00.000Z" });
    expect(await settled(purging)).toBe(false); // no sidecar rewrite while another writer holds the lock
    await lock.release();
    expect(await purging).toBe(1);
    expect((await new FileMemoryStore(file).listTombstones()).map((t) => t.id)).not.toContain(ids[0]);
  });

  it("delete of a tombstoned id waits for the lock, then erases it", async () => {
    const { file, store, ids } = await parked(1);
    const lock = await holdFileLock(file);
    const erasing = store.delete(ids[0]!);
    expect(await settled(erasing)).toBe(false);
    await lock.release();
    expect(await erasing).toBe(true);
    expect(await new FileMemoryStore(file).listTombstones()).toEqual([]);
  });

  it("restore waits for the lock, then puts the record back and drops its sidecar entry", async () => {
    const { file, store, ids } = await parked(1);
    const lock = await holdFileLock(file);
    const restoring = store.restore(ids[0]!);
    expect(await settled(restoring)).toBe(false);
    await lock.release();
    expect((await restoring)?.id).toBe(ids[0]);
    const reopened = new FileMemoryStore(file);
    expect(await reopened.listTombstones()).toEqual([]);
    expect((await reopened.list()).map((r) => r.id)).toEqual([ids[0]]);
  });
});
