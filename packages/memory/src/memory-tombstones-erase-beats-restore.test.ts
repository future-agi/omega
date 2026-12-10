import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { writeFileExclusively } from "./memory-file-lock.js";
import { verifiablyDeleteMemory } from "./memory-deletion.js";
import { FileMemoryStore, InMemoryMemoryStore } from "./stores/memory.js";

const SECRET = "BEATS-RESTORE-CANARY-LYNX-5530";
const dirs: string[] = [];
afterAll(async () => { await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))); });
const rec = { scope: "workspace" as const, workspaceId: "w", content: `${SECRET} parked`, tags: [], importance: 0.5, metadata: { omegaRetentionClass: "operational" } };

async function holdFileLock(file: string): Promise<{ release: () => Promise<void> }> {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let held!: () => void;
  const acquired = new Promise<void>((resolve) => { held = resolve; });
  const writing = writeFileExclusively(file, async () => { held(); await gate; return readFile(file, "utf8"); });
  await acquired;
  return { release: async () => { release(); await writing; } };
}
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("an erase beats a restore, whichever takes the file lock first", () => {
  it("file store: a restore that gets the lock before the erase does not leave the record live", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-erase-beats-restore-"));
    dirs.push(dir);
    const file = path.join(dir, "memory.json");
    const store = new FileMemoryStore(file);
    const parked = await store.put(rec);
    await store.tombstone(parked.id, { reason: "decay-eviction" });

    const lock = await holdFileLock(file); // another process holds the lock; both calls queue behind it
    const restoring = store.restore(parked.id);
    await pause(50);
    const erasing = store.delete(parked.id);
    await pause(50);
    await lock.release();
    await restoring;
    expect(await erasing).toBe(true);

    expect((await store.list()).map((r) => r.id)).not.toContain(parked.id);
    expect(await store.listTombstones()).toEqual([]);
    const reopened = new FileMemoryStore(file);
    expect((await reopened.list()).map((r) => r.id)).not.toContain(parked.id);
    expect(await reopened.listTombstones()).toEqual([]);
    expect(await readFile(file, "utf8")).not.toContain(SECRET);
    // 0537f419 V3 + f3235d83: the delete removed the restored record with no place noted, so its id is unplaced: its own entries are counted, never written.
    expect((await reopened.listOperations()).filter((op) => JSON.stringify(op).includes(SECRET)).every((op) => op.memoryId === parked.id)).toBe(true);
  });

  it("file store: verifiablyDeleteMemory racing a restore ends verified with the record gone", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-erase-beats-restore-"));
    dirs.push(dir);
    const file = path.join(dir, "memory.json");
    const store = new FileMemoryStore(file);
    const parked = await store.put(rec);
    await store.tombstone(parked.id, { reason: "decay-eviction" });
    const lock = await holdFileLock(file);
    const restoring = store.restore(parked.id);
    await pause(50);
    const erasing = verifiablyDeleteMemory(store, parked.id, { verifyAttempts: 1 });
    await pause(50);
    await lock.release();
    await restoring;
    expect(await erasing).toMatchObject({ deleted: true, verified: true });
    expect((await new FileMemoryStore(file).list()).map((r) => r.id)).not.toContain(parked.id);
  });

  it("in-memory store: an erase and a restore started together end with neither the record nor its tombstone", async () => {
    for (const order of ["erase-first", "restore-first"] as const) {
      const store = new InMemoryMemoryStore();
      const parked = await store.put(rec);
      await store.tombstone(parked.id, { reason: "decay-eviction" });
      const calls = order === "erase-first" ? [store.delete(parked.id), store.restore(parked.id)] : [store.restore(parked.id), store.delete(parked.id)];
      await Promise.all(calls);
      expect((await store.list()).map((r) => r.id)).not.toContain(parked.id);
      expect(await store.listTombstones()).toEqual([]);
    }
  });
});
