/** An import screens the copy it stores, not the caller's object. Synthetic fixtures only. */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FileMemoryStore, InMemoryMemoryStore } from "./stores/memory.js";
import type { MemoryRecord } from "./types.js";

const SECRET = "AKIA" + "ABCDEFGHIJKLMNOP";
const NOW = "2030-01-01T00:00:00.000Z";
const blocked = { code: "MEMORY_WRITE_BLOCKED" };
let tmp: string;
beforeEach(async () => { tmp = await mkdtemp(path.join(tmpdir(), "omega-import-screen-")); });
afterEach(async () => { await rm(tmp, { recursive: true, force: true }); });

function record(id: string, content: string): MemoryRecord {
  return { id, scope: "workspace", workspaceId: "acme", kind: "working", content, importance: 0.3, tags: [], createdAt: NOW, updatedAt: NOW };
}

/** A record whose `content` is an accessor: `reads` returns what each read gets. */
function accessorRecord(reads: (count: number) => string): MemoryRecord {
  const base = record("mem_import_accessor", "placeholder");
  let count = 0;
  const { content: _content, ...rest } = base;
  return Object.defineProperty({ ...rest }, "content", { enumerable: true, get: () => reads(count++) }) as MemoryRecord;
}
const stateOf = (records: MemoryRecord[]) => ({ records, blocks: [], links: [], operations: [] });

describe("importPortableState screens what it stores", () => {
  it("InMemoryMemoryStore refuses an accessor content that returns a secret", async () => {
    const store = new InMemoryMemoryStore();
    await expect(store.importPortableState(stateOf([accessorRecord(() => `deploy with ${SECRET}`)]))).rejects.toMatchObject(blocked);
    expect(await store.list()).toEqual([]);
  });
  it("FileMemoryStore refuses an accessor content that returns a secret", async () => {
    const store = new FileMemoryStore(path.join(tmp, "memory.json"), { encryption: false });
    await expect(store.importPortableState(stateOf([accessorRecord(() => `deploy with ${SECRET}`)]))).rejects.toMatchObject(blocked);
    expect(await store.list()).toEqual([]);
  });
  it("an accessor that is clean on the first read and holds a secret later stores nothing secret", async () => {
    const memory = new InMemoryMemoryStore();
    const file = new FileMemoryStore(path.join(tmp, "memory.json"), { encryption: false });
    for (const store of [memory, file]) {
      await store.importPortableState(stateOf([accessorRecord((count) => (count === 0 ? "clean text" : `deploy with ${SECRET}`))])).catch(() => undefined);
      expect((await store.list()).map((r) => r.content).join("\n")).not.toContain(SECRET);
    }
  });
  it("a plain record with a secret is still refused, and a clean one imported", async () => {
    const store = new InMemoryMemoryStore();
    await expect(store.importPortableState(stateOf([record("mem_a", `deploy with ${SECRET}`)]))).rejects.toMatchObject(blocked);
    await store.importPortableState(stateOf([record("mem_b", "clean text")]));
    expect((await store.list()).map((r) => r.id)).toEqual(["mem_b"]);
  });
});
