import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { exportPortableMemoryBundle, importPortableMemoryBundle, type MemoryRecord, type MemorySnapshotBundle } from "@omega/memory";
import { SqliteMemoryStore } from "./index.js";

// Erased-list r4 (P2-c): the erased-id list reads ids back through SQLite text, which ends at U+0000, so an id that holds a NUL would be
// listed (and matched) as its prefix. A store refuses such an id with a typed error that holds neither the id nor any text after the NUL, at
// every path that takes an id: an import, a restore, the erased-id list calls, a bundle's own erasedIds, and a redacting delete. A refused call
// writes nothing. The names are synthetic.

const ADMIN = { userId: "platform-admin" } as const;
const SUFFIX = "SECRETSUFFIX";
const NUL_ID = `mem_ok\u0000${SUFFIX}`;
const RESTORE = { actor: ADMIN, allowFingerprintMismatch: true } as const;

async function scratch<T>(run: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "omega-sqlite-nul-id-"));
  try {
    return await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const put = (store: SqliteMemoryStore, content: string) => store.put({ scope: "agent", kind: "semantic", agentId: "a1", content, tags: [], importance: 0.5 });

/** Every file of the store's directory (the database, its journal and its log) that holds `token`. */
async function filesContaining(dir: string, token: string): Promise<string[]> {
  const hits: string[] = [];
  for (const name of await readdir(dir)) if ((await readFile(join(dir, name))).includes(Buffer.from(token))) hits.push(name);
  return hits;
}

/** What a refused call must leave as it was: the live records, the erased-id list, the log and the links. */
async function stateOf(store: SqliteMemoryStore): Promise<string> {
  return JSON.stringify({ records: await store.list(undefined), erased: await store.erasedIds(), operations: await store.listOperations(), links: await store.listLinks() });
}

/** The call is refused with an Error whose message holds neither the NUL, nor the text after it, nor the id. */
async function expectValueFreeRefusal(call: () => Promise<unknown>): Promise<void> {
  let thrown: unknown;
  try {
    await call();
  } catch (error) {
    thrown = error;
  }
  expect(thrown, "the call must be refused").toBeInstanceOf(Error);
  const message = (thrown as Error).message;
  expect(message).not.toContain("\u0000");
  expect(message).not.toContain(SUFFIX);
  expect(message).not.toContain(NUL_ID);
  expect(message.length).toBeGreaterThan(0);
}

/** A store with one live record and one erased id, to compare against after a refused call. */
async function seeded(dir: string): Promise<{ store: SqliteMemoryStore; live: MemoryRecord; erasedId: string }> {
  const store = await SqliteMemoryStore.open(join(dir, "mem.db"));
  const live = await put(store, "Bo keeps a plain note");
  const gone = await put(store, "Ana keeps NUL_ID_CANARY_R4");
  expect(await store.delete(gone.id, { redactContent: true })).toBe(true);
  return { store, live, erasedId: gone.id };
}

/** A snapshot bundle of `store` whose first record carries `id` instead of its own. */
async function bundleWithRecordId(store: SqliteMemoryStore, id: string): Promise<MemorySnapshotBundle> {
  const bundle: MemorySnapshotBundle = JSON.parse(JSON.stringify(await store.exportSnapshot({ includeOperations: false })));
  return { ...bundle, records: bundle.records.map((record, index) => (index === 0 ? { ...record, id } : record)) };
}

describe("a record id that holds U+0000 is refused, value-free, at every path (erased-list r4, P2-c)", () => {
  it("put mints its own id: an id the caller names, with a NUL, never reaches the store", { timeout: 60_000 }, async () => {
    await scratch(async (dir) => {
      const store = await SqliteMemoryStore.open(join(dir, "mem.db"));
      const saved = await store.put({ id: NUL_ID, scope: "agent", kind: "semantic", agentId: "a1", content: "Bo keeps a plain note", tags: [], importance: 0.5 } as unknown as Parameters<SqliteMemoryStore["put"]>[0]);
      expect(saved.id).not.toContain("\u0000");
      expect(saved.id).not.toContain(SUFFIX);
      expect((await store.list()).map((record) => record.id)).toEqual([saved.id]);
      store.close();
      expect(await filesContaining(dir, SUFFIX)).toEqual([]);
    });
  });

  it("importPortableMemoryBundle: an entry whose record id holds a NUL is refused and nothing is written", { timeout: 60_000 }, async () => {
    await scratch(async (dir) => {
      const { store, live } = await seeded(dir);
      const before = await stateOf(store);
      const portable = JSON.parse(JSON.stringify(exportPortableMemoryBundle([{ ...live, id: NUL_ID }], { exporterId: "nul-id-r4" })));
      await expectValueFreeRefusal(() => importPortableMemoryBundle(portable, store, {}));
      expect(await stateOf(store)).toBe(before);
      store.close();
      expect(await filesContaining(dir, SUFFIX)).toEqual([]);
    });
  });

  it("importPortableMemoryBundle: a bundle whose own erasedIds holds a NUL is refused and nothing is written", { timeout: 60_000 }, async () => {
    await scratch(async (dir) => {
      const { store, live } = await seeded(dir);
      const before = await stateOf(store);
      const portable = JSON.parse(JSON.stringify(exportPortableMemoryBundle([live], { exporterId: "nul-id-r4", erasedIds: [NUL_ID] })));
      await expectValueFreeRefusal(() => importPortableMemoryBundle(portable, store, { allowErased: true }));
      expect(await stateOf(store)).toBe(before);
      store.close();
      expect(await filesContaining(dir, SUFFIX)).toEqual([]);
    });
  });

  it("restoreSnapshot: a record whose id holds a NUL is refused and the live data stays", { timeout: 60_000 }, async () => {
    await scratch(async (dir) => {
      const { store } = await seeded(dir);
      const bundle = await bundleWithRecordId(store, NUL_ID); // built first: an export logs its own snapshot entry
      const before = await stateOf(store);
      await expectValueFreeRefusal(() => store.restoreSnapshot(bundle, RESTORE));
      expect(await stateOf(store)).toBe(before);
      store.close();
      expect(await filesContaining(dir, SUFFIX)).toEqual([]);
    });
  });

  it("restoreSnapshot: a bundle whose erasedIds holds a NUL is refused and the live data stays", { timeout: 60_000 }, async () => {
    await scratch(async (dir) => {
      const { store } = await seeded(dir);
      const bundle: MemorySnapshotBundle = { ...JSON.parse(JSON.stringify(await store.exportSnapshot({ includeOperations: false }))), erasedIds: [NUL_ID] }; // built first: an export logs its own snapshot entry
      const before = await stateOf(store);
      await expectValueFreeRefusal(() => store.restoreSnapshot(bundle, RESTORE));
      expect(await stateOf(store)).toBe(before);
      store.close();
      expect(await filesContaining(dir, SUFFIX)).toEqual([]);
    });
  });

  it("recordErasedIds: an id with a NUL is refused, with the clean ids of the same call, and the list is unchanged", { timeout: 60_000 }, async () => {
    await scratch(async (dir) => {
      const { store, erasedId } = await seeded(dir);
      const before = await stateOf(store);
      await expectValueFreeRefusal(() => store.recordErasedIds(["mem_clean_r4", NUL_ID]));
      expect(await store.erasedIds()).toEqual([erasedId]);
      expect(await stateOf(store)).toBe(before);
      store.close();
      expect(await filesContaining(dir, SUFFIX)).toEqual([]);
    });
  });

  it("forgetErasedIds: an id with a NUL is refused and the list is unchanged, not shortened to its prefix", { timeout: 60_000 }, async () => {
    await scratch(async (dir) => {
      const { store, erasedId } = await seeded(dir);
      await store.recordErasedIds(["mem_ok"]); // the prefix a truncating read would take the NUL id for
      const before = await stateOf(store);
      await expectValueFreeRefusal(() => store.forgetErasedIds([NUL_ID]));
      expect(await store.erasedIds()).toEqual([erasedId, "mem_ok"]);
      expect(await stateOf(store)).toBe(before);
      store.close();
      expect(await filesContaining(dir, SUFFIX)).toEqual([]);
    });
  });

  it("delete with redactContent: an id with a NUL is refused, lists nothing and logs nothing", { timeout: 60_000 }, async () => {
    await scratch(async (dir) => {
      const { store } = await seeded(dir);
      const before = await stateOf(store);
      await expectValueFreeRefusal(() => store.delete(NUL_ID, { redactContent: true }));
      expect(await stateOf(store)).toBe(before);
      store.close();
      expect(await filesContaining(dir, SUFFIX)).toEqual([]);
    });
  });

});
