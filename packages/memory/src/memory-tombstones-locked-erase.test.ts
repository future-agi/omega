import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { FileMemoryStore } from "./stores/memory.js";

const ERASURE_CANARY = "LOCKED-ERASE-CANARY-OTTER-2291";
const dirs: string[] = [];
afterAll(async () => { await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))); });
const rec = { scope: "workspace" as const, workspaceId: "w", content: `${ERASURE_CANARY} parked`, tags: [], importance: 0.5, metadata: {} };

/**
 * Two store objects on one file. `eraser.load` runs `between` once, on its second call: the first call is the plain live delete
 * looking at the file, the second is the next read the erase makes. A restore through the other object that completes there
 * overtakes the erase between its live check and whatever it decides next.
 */
async function overtaken() {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-locked-erase-"));
  dirs.push(dir);
  const file = path.join(dir, "memory.json");
  const eraser = new FileMemoryStore(file);
  const restorer = new FileMemoryStore(file);
  const parked = await eraser.put(rec);
  await eraser.tombstone(parked.id, { reason: "decay-eviction" });
  let calls = 0;
  let overtook: Promise<unknown> | undefined;
  const realLoad = (eraser as unknown as { load(): Promise<void> }).load.bind(eraser);
  (eraser as unknown as { load(): Promise<void> }).load = async () => {
    calls += 1;
    if (calls === 2 && overtook === undefined) overtook = restorer.restore(parked.id);
    if (overtook !== undefined) await overtook;
    return realLoad();
  };
  return { file, eraser, parked, calls: () => calls };
}

describe("an erase is decided inside the lock, not from an unlocked look", () => {
  it("a restore that completes between the live check and the sidecar look still ends with the record gone and delete true", async () => {
    const { file, eraser, parked } = await overtaken();
    expect(await eraser.delete(parked.id)).toBe(true);
    const reopened = new FileMemoryStore(file);
    expect((await reopened.list()).map((r) => r.id)).not.toContain(parked.id);
    expect(await reopened.listTombstones()).toEqual([]);
  });

  it("deleting an id that was not stored still answers false", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-locked-erase-"));
    dirs.push(dir);
    const store = new FileMemoryStore(path.join(dir, "memory.json"));
    expect(await store.delete("no-such-id")).toBe(false);
  });
});
