import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { FileMemoryStore, exportPortableMemoryBundleFromStore, importPortableMemoryBundle, verifiablyDeleteMemory, type ImportPortableMemoryOptions, type MemoryStore } from "@omega/memory";
import { SqliteMemoryStore } from "./index.js";

// Erased-list review r2 (ii): importPortableMemoryBundle reads allowErased as the caller's own field, as restoreSnapshot does. A prototype
// that carries allowErased (a polluted Object.prototype, or an Object.create base) does not switch the import on. The names are synthetic.

async function scratch<T>(run: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "omega-erased-import-own-"));
  try {
    return await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** A store that erased Ana, and a portable bundle exported before that. */
async function erasedAna(store: MemoryStore): Promise<{ portable: unknown; anaId: string }> {
  await store.put({ scope: "agent", kind: "semantic", agentId: "a1", content: "Bo keeps a plain note", tags: [], importance: 0.5 });
  const ana = await store.put({ scope: "agent", kind: "semantic", agentId: "a1", content: "Ana keeps a note", tags: [], importance: 0.5 });
  const portable = JSON.parse(JSON.stringify(await exportPortableMemoryBundleFromStore(store, { exporterId: "import-own-field" })));
  expect((await verifiablyDeleteMemory(store, ana.id)).verified).toBe(true);
  return { portable, anaId: ana.id };
}

const stores: ReadonlyArray<readonly [string, (dir: string) => Promise<MemoryStore & { close?(): void }>]> = [
  ["SqliteMemoryStore", (dir) => SqliteMemoryStore.open(join(dir, "mem.db"))],
  ["FileMemoryStore", async (dir) => new FileMemoryStore(join(dir, "memory.json"), { embedder: null, lexical: false })]
];

describe("importPortableMemoryBundle reads allowErased as an own field (erased-list r2, ii)", () => {
  for (const [name, open] of stores) {
    it(`${name}: a polluted Object.prototype does not lift the refusal`, { timeout: 60_000 }, async () => {
      await scratch(async (dir) => {
        const store = await open(dir);
        const { portable, anaId } = await erasedAna(store);
        Object.defineProperty(Object.prototype, "allowErased", { value: true, configurable: true, writable: true, enumerable: false });
        let result;
        try {
          result = await importPortableMemoryBundle(portable, store, {});
        } finally {
          delete (Object.prototype as { allowErased?: unknown }).allowErased;
        }
        expect([result.refused, result.imported, result.erasedRecordIds]).toEqual([true, 0, [anaId]]);
        expect((await store.list()).map((record) => record.content)).toEqual(["Bo keeps a plain note"]);
        store.close?.();
      });
    });

    it(`${name}: an options object whose prototype carries allowErased does not lift the refusal`, { timeout: 60_000 }, async () => {
      await scratch(async (dir) => {
        const store = await open(dir);
        const { portable, anaId } = await erasedAna(store);
        const inherited = Object.create({ allowErased: true }) as ImportPortableMemoryOptions;
        const result = await importPortableMemoryBundle(portable, store, inherited);
        expect([result.refused, result.imported, result.erasedRecordIds]).toEqual([true, 0, [anaId]]);
        expect((await store.list()).map((record) => record.content)).toEqual(["Bo keeps a plain note"]);
        store.close?.();
      });
    });

    it(`${name}: the caller's own allowErased: true still brings the record back on purpose`, { timeout: 60_000 }, async () => {
      await scratch(async (dir) => {
        const store = await open(dir);
        const { portable } = await erasedAna(store);
        const result = await importPortableMemoryBundle(portable, store, { allowErased: true });
        expect([result.refused, result.imported]).toEqual([false, 2]);
        expect((await store.list()).map((record) => record.content).filter((content) => content.startsWith("Ana"))).toEqual(["Ana keeps a note"]);
        store.close?.();
      });
    });
  }
});
