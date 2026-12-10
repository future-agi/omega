/**
 * `restore(id)` re-inserts a parked record through the store's restore write gate (fi-security ruling, Part 2 item 3).
 *
 * A record parked while the gate was off (or before it refused that content) is screened like any restore write when it is put
 * back: the gate refuses a detected secret with `MemoryWriteBlockedError` and the record stays parked. Only a record held
 * identical in every field, per the gate's own rule for a restore, skips the screen; a restore of a live id puts nothing back.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FileMemoryStore, InMemoryMemoryStore } from "./stores/memory.js";

// A secret-like value the default write gate refuses; split so that no scanner reads it as a real token.
const ERASURE_CANARY = "Cy's deploy token " + "ghp_" + "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789";
const NO_LEGS = { embedder: null } as const;
const base = { scope: "workspace" as const, workspaceId: "w", tags: [], importance: 0.5, metadata: {} };
const blocked = { code: "MEMORY_WRITE_BLOCKED" };
const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
});
async function filePath(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-restore-gate-"));
  dirs.push(dir);
  return path.join(dir, "memory.json");
}

describe("restore(id) goes through the restore write gate (file store)", () => {
  it("a parked record the gate refuses is not restored and stays parked", async () => {
    const file = await filePath();
    const ungated = new FileMemoryStore(file, { ...NO_LEGS, writeGate: false });
    const record = await ungated.put({ ...base, content: ERASURE_CANARY });
    await ungated.tombstone(record.id, { reason: "decay-eviction" });
    const gated = new FileMemoryStore(file, NO_LEGS);
    await expect(gated.restore(record.id)).rejects.toMatchObject(blocked);
    expect((await gated.list()).map((held) => held.id)).not.toContain(record.id);
    expect((await gated.listTombstones()).map((entry) => entry.id)).toEqual([record.id]);
  });

  it("a clean parked record is restored", async () => {
    const file = await filePath();
    const store = new FileMemoryStore(file, NO_LEGS);
    const record = await store.put({ ...base, content: "Ana's orchard plan" });
    await store.tombstone(record.id, { reason: "decay-eviction" });
    expect((await store.restore(record.id))?.content).toBe("Ana's orchard plan");
  });

  it("a store built with writeGate: false restores it as parked", async () => {
    const file = await filePath();
    const ungated = new FileMemoryStore(file, { ...NO_LEGS, writeGate: false });
    const record = await ungated.put({ ...base, content: ERASURE_CANARY });
    await ungated.tombstone(record.id, { reason: "decay-eviction" });
    expect((await ungated.restore(record.id))?.content).toBe(ERASURE_CANARY);
  });
});

describe("restore(id) goes through the restore write gate (in-memory store)", () => {
  it("a parked record the gate refuses is not restored and stays parked", async () => {
    const options: Record<string, unknown> = { writeGate: false };
    const store = new InMemoryMemoryStore(options);
    const record = await store.put({ ...base, content: ERASURE_CANARY });
    await store.tombstone(record.id, { reason: "decay-eviction" });
    delete options["writeGate"]; // the store reads its options when it writes: the default gate applies from here on
    await expect(store.restore(record.id)).rejects.toMatchObject(blocked);
    expect((await store.list()).map((held) => held.id)).not.toContain(record.id);
    expect((await store.listTombstones()).map((entry) => entry.id)).toEqual([record.id]);
  });
});
