/**
 * Write screening: the writes that store records as given (`putExact`, `applyConsolidationWrite`, `restoreSnapshot`,
 * `importPortableState`) run the store's own write gate and refuse a detected secret with the code `put` uses.
 * Synthetic fixtures only.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FileMemoryStore, InMemoryMemoryStore } from "./stores/memory.js";
import { SqliteVectorMemoryStore } from "./backends/memory-sqlite-vector.js";
import { TrajectDbMemoryStore } from "./backends/memory-trajectdb.js";
import type { MemoryRecord } from "./types.js";

const SECRET = "AKIAIOSFODNN7EXAMPLE"; // the AWS documentation example key
let tmp: string;
beforeEach(async () => { tmp = await mkdtemp(path.join(tmpdir(), "omega-admin-screen-")); });
afterEach(async () => { await rm(tmp, { recursive: true, force: true }); });

const note = (content: string): Omit<MemoryRecord, "id" | "createdAt" | "updatedAt"> =>
  ({ content, scope: "workspace", workspaceId: "acme", kind: "working", importance: 0.3, tags: [] });
const blocked = { code: "MEMORY_WRITE_BLOCKED" };

/** A bundle that holds a secret, made by a store that does not screen. */
async function bundleWithSecret() {
  const open = new InMemoryMemoryStore({ writeGate: false });
  await open.put(note(`deploy with ${SECRET}`));
  return open.exportSnapshot();
}

describe("restoreSnapshot screens the bundle's records", () => {
  it("InMemoryMemoryStore refuses a bundle that holds a secret and keeps what it held", async () => {
    const bundle = await bundleWithSecret();
    const store = new InMemoryMemoryStore();
    const kept = await store.put(note("kept record"));
    await expect(store.restoreSnapshot(bundle)).rejects.toMatchObject(blocked);
    expect((await store.list()).map((r) => r.id)).toEqual([kept.id]);
  });
  it("FileMemoryStore refuses it too", async () => {
    const bundle = await bundleWithSecret();
    const store = new FileMemoryStore(path.join(tmp, "m.json"));
    await expect(store.restoreSnapshot(bundle)).rejects.toMatchObject(blocked);
    expect(await store.list()).toEqual([]);
  });
  it("a store built with writeGate: false restores it as given", async () => {
    const bundle = await bundleWithSecret();
    const store = new InMemoryMemoryStore({ writeGate: false });
    await store.restoreSnapshot(bundle);
    expect((await store.list())[0]?.content).toContain(SECRET);
  });
});

describe("importPortableState screens the state's records", () => {
  it("InMemoryMemoryStore and FileMemoryStore refuse a record that holds a secret", async () => {
    const bundle = await bundleWithSecret();
    const state = { records: bundle.records, blocks: [], links: [], operations: [] };
    await expect(new InMemoryMemoryStore().importPortableState(state)).rejects.toMatchObject(blocked);
    await expect(new FileMemoryStore(path.join(tmp, "p.json")).importPortableState(state)).rejects.toMatchObject(blocked);
  });
});

describe("applyConsolidationWrite screens the written record", () => {
  it("refuses an insert whose content holds a secret, in both built-in stores", async () => {
    const bundle = await bundleWithSecret();
    const record = bundle.records[0]!;
    await expect(new InMemoryMemoryStore().applyConsolidationWrite(record)).rejects.toMatchObject(blocked);
    await expect(new FileMemoryStore(path.join(tmp, "c.json")).applyConsolidationWrite(record)).rejects.toMatchObject(blocked);
  });
  it("a store built with writeGate: false still writes it", async () => {
    const bundle = await bundleWithSecret();
    const store = new InMemoryMemoryStore({ writeGate: false });
    expect((await store.applyConsolidationWrite(bundle.records[0]!)).content).toContain(SECRET);
  });
});

describe("putExact screens the record", () => {
  it("SqliteVectorMemoryStore refuses an exact record that holds a secret, and writeGate: false stores it", async () => {
    const bundle = await bundleWithSecret();
    const record = bundle.records[0]!;
    const screened = await SqliteVectorMemoryStore.open(path.join(tmp, "v1.db"));
    await expect(screened.putExact(record)).rejects.toMatchObject(blocked);
    expect(await screened.list()).toEqual([]);
    screened.close();
    const open = await SqliteVectorMemoryStore.open(path.join(tmp, "v2.db"), { writeGate: false });
    expect((await open.putExact(record)).content).toContain(SECRET);
    open.close();
  });

  it("TrajectDbMemoryStore refuses an exact record that holds a secret, and writeGate: false stores it", async () => {
    const record = (await bundleWithSecret()).records[0]!;
    const screened = await TrajectDbMemoryStore.open(path.join(tmp, "v1.tedge"));
    await expect(screened.putExact(record)).rejects.toMatchObject(blocked);
    expect(await screened.list()).toEqual([]);
    const open = await TrajectDbMemoryStore.open(path.join(tmp, "v2.tedge"), { writeGate: false });
    expect((await open.putExact(record)).content).toContain(SECRET);
  });
});
