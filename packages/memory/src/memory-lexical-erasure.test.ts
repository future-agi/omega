/**
 * ERASURE REACHES THE BM25 INDEX AT ONCE (gap-plan packet P4, repair round 2).
 *
 * The BM25 leg keeps its postings in a side index (`memory-lexical-recall.ts`). Before this round a record
 * that left the store stayed in that index until the next search that reached its eviction loop, and a
 * search in exact mode, with empty text or with nothing admitted never reaches it. So a deleted record's
 * terms, term frequencies and length stayed in process memory, and `index.has(id)` kept answering true.
 * A record rewritten under the same id kept the postings of its OLD text, because `has(id)` told the next
 * search there was nothing to index.
 *
 * Each case reads the store's private index handle directly, with no search in between unless the case
 * says so: the property is about what the process HOLDS, which no search result can show.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Bm25Index } from "./lexical/index.js";
import type { MemoryLexicalRecall } from "./memory-lexical-recall.js";
import {
  FileMemoryStore,
  InMemoryMemoryStore,
  createMemorySnapshotBundle,
  createMemoryVersionSnapshot,
  type MemorySnapshotBundle
} from "./stores/memory.js";
import type { MemoryQuery, MemoryScope } from "./types.js";

const WORKSPACE = "zz-erasure";

const dirs: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function tempFile(name: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-lexical-erasure-"));
  dirs.push(dir);
  return path.join(dir, name);
}

function record(content: string, tags: string[] = []) {
  return {
    scope: "workspace" as MemoryScope,
    kind: "semantic" as const,
    content,
    tags,
    importance: 0.5,
    workspaceId: WORKSPACE
  };
}

function query(text: string, retrieval: MemoryQuery["retrieval"] = {}, workspaceId: string = WORKSPACE): MemoryQuery {
  return { text, scopes: ["workspace"] as MemoryScope[], limit: 20, workspaceId, retrieval: { mode: "hybrid", ...retrieval } };
}

type LexicalStore = InMemoryMemoryStore | FileMemoryStore;

async function lexicalStore(kind: string, name: string): Promise<LexicalStore> {
  return kind === "memory"
    ? new InMemoryMemoryStore({ lexical: true })
    : new FileMemoryStore(await tempFile(name), { lexical: true });
}

/** The store's BM25 index, through the private field: the only place postings no search reaches are visible. */
function lexicalIndexOf(store: LexicalStore): Bm25Index {
  const recall = (store as unknown as { readonly lexicalRecall?: MemoryLexicalRecall }).lexicalRecall;
  if (recall === undefined) {
    throw new Error("the store under test was built without the lexical leg");
  }
  return recall.index;
}

/** How many of `ids` the index holds `term` for, scored over those ids alone: no search, so no eviction loop. */
function holding(store: LexicalStore, term: string, ...ids: string[]): number {
  return lexicalIndexOf(store).score(term, new Set(ids)).length;
}

describe("delete() drops a record's BM25 postings at once", () => {
  it.each(["lexical: true", "lexical options with explicit rank fusion"])("with no search in between (%s)", async (arm) => {
    // Route B supports lexical options and query-level fusion, not the later ceiling-divisor profile.
    const store = new InMemoryMemoryStore(arm === "lexical: true" ? { lexical: true } : { lexical: {} });
    const kept = await store.put(record("orchard ledger pear"));
    const gone = await store.put(record("orchard ledger kiwi"));
    await store.search(query("orchard", arm === "lexical: true" ? {} : { rankFusion: "rrf" }));
    // Precondition: the search indexed both records, so nothing below can pass on an index that never held them.
    expect(lexicalIndexOf(store).has(gone.id)).toBe(true);
    expect(holding(store, "kiwi", gone.id)).toBe(1);

    expect(await store.delete(gone.id)).toBe(true);

    const index = lexicalIndexOf(store);
    expect(index.has(gone.id)).toBe(false);
    expect(index.ids()).toEqual([kept.id]);
    expect(holding(store, "kiwi", gone.id, kept.id)).toBe(0);
    expect(holding(store, "pear", kept.id)).toBe(1);
  });

  it("searches that never reach the eviction loop (exact mode, empty text, nothing admitted) find nothing left either", async () => {
    const store = new InMemoryMemoryStore({ lexical: true });
    const kept = await store.put(record("orchard ledger pear"));
    const gone = await store.put(record("orchard ledger kiwi"));
    await store.search(query("orchard"));
    expect(lexicalIndexOf(store).has(gone.id)).toBe(true);

    expect(await store.delete(gone.id)).toBe(true);
    // Only searches that return before the index is touched run between the delete and the read.
    await store.search(query("orchard kiwi", { mode: "exact" }));
    await store.search(query(""));
    await store.search(query("orchard kiwi", {}, "zz-nobody"));

    expect(lexicalIndexOf(store).has(gone.id)).toBe(false);
    expect(holding(store, "kiwi", gone.id)).toBe(0);
    expect(lexicalIndexOf(store).has(kept.id)).toBe(true);
  });

  it("FileMemoryStore.delete drops them at once too", async () => {
    const store = new FileMemoryStore(await tempFile("delete.json"), { lexical: true });
    const kept = await store.put(record("orchard ledger pear"));
    const gone = await store.put(record("orchard ledger kiwi"));
    await store.search(query("orchard"));
    expect(lexicalIndexOf(store).has(gone.id)).toBe(true);

    expect(await store.delete(gone.id)).toBe(true);

    expect(lexicalIndexOf(store).has(gone.id)).toBe(false);
    expect(lexicalIndexOf(store).ids()).toEqual([kept.id]);
    expect(holding(store, "kiwi", gone.id)).toBe(0);
  });

  it("a record another FileMemoryStore deleted leaves this instance's index the next time it reads the file", async () => {
    const file = await tempFile("shared.json");
    const reader = new FileMemoryStore(file, { lexical: true });
    const kept = await reader.put(record("orchard ledger pear"));
    const gone = await reader.put(record("orchard ledger kiwi"));
    await reader.search(query("orchard"));
    expect(lexicalIndexOf(reader).has(gone.id)).toBe(true);

    // A second instance over the same file, with the leg off: it knows nothing of the reader's index.
    expect(await new FileMemoryStore(file).delete(gone.id)).toBe(true);
    // An exact-mode search reads the file and returns before the eviction loop.
    await reader.search(query("orchard kiwi", { mode: "exact" }));

    expect(lexicalIndexOf(reader).has(gone.id)).toBe(false);
    expect(holding(reader, "kiwi", gone.id)).toBe(0);
    expect(lexicalIndexOf(reader).has(kept.id)).toBe(true);
  });
});

describe("restoreSnapshot leaves the index holding what the restored records say", () => {
  it.each(["memory", "file"])("a record the snapshot does not hold leaves the index (%s)", async (kind) => {
    const store = await lexicalStore(kind, "restore-drop.json");
    const kept = await store.put(record("orchard ledger pear"));
    const before = await store.exportSnapshot();
    const gone = await store.put(record("orchard ledger kiwi"));
    await store.search(query("orchard"));
    expect(lexicalIndexOf(store).has(gone.id)).toBe(true);

    await store.restoreSnapshot(before);

    expect((await store.list()).map((entry) => entry.id)).toEqual([kept.id]);
    expect(lexicalIndexOf(store).has(gone.id)).toBe(false);
    expect(holding(store, "kiwi", gone.id, kept.id)).toBe(0);
    expect(holding(store, "pear", kept.id)).toBe(1);
  });

  it.each(["memory", "file"])("a record whose tags the snapshot rewrote under the same id is indexed again at once (%s)", async (kind) => {
    const store = await lexicalStore(kind, "restore-rewrite.json");
    const kept = await store.put(record("orchard ledger", ["pear"]));
    const changed = await store.put(record("orchard ledger", ["kiwi"]));
    await store.search(query("orchard"));
    expect(holding(store, "kiwi", changed.id)).toBe(1);

    // The same store's snapshot with one record's tags rewritten, sealed like any exported bundle.
    const exported = await store.exportSnapshot();
    const records = exported.records.map((entry) => (entry.id === changed.id ? { ...entry, tags: ["mango"] } : entry));
    const rewritten: MemorySnapshotBundle = createMemorySnapshotBundle({
      snapshot: createMemoryVersionSnapshot({ records, blocks: exported.blocks }),
      records,
      blocks: exported.blocks,
      links: exported.links
    });
    await store.restoreSnapshot(rewritten);

    expect(holding(store, "mango", changed.id)).toBe(1);
    expect(holding(store, "kiwi", changed.id)).toBe(0);
    expect(holding(store, "pear", kept.id)).toBe(1);
  });
});

describe("importPortableState leaves the index holding what the store holds", () => {
  it.each(["memory", "file"])("drops postings for ids the store does not hold and indexes an incoming id again (%s)", async (kind) => {
    const store = await lexicalStore(kind, "import.json");
    const kept = await store.put(record("orchard ledger", ["pear"]));
    await store.search(query("orchard"));
    // Two records from elsewhere: real ids this store has never held.
    const elsewhere = new InMemoryMemoryStore();
    const incoming = await elsewhere.put(record("orchard ledger", ["mango"]));
    const ghost = await elsewhere.put(record("orchard ledger", ["kiwi"]));
    // Postings the store holds no record for: what an eviction that never ran leaves behind.
    const index = lexicalIndexOf(store);
    index.add(ghost.id, "orchard ledger kiwi");
    index.add(incoming.id, "orchard ledger kiwi");

    await store.importPortableState({ records: [incoming], blocks: [], links: [], operations: [] });

    expect(index.has(ghost.id)).toBe(false);
    expect(holding(store, "mango", incoming.id)).toBe(1);
    expect(holding(store, "kiwi", incoming.id, ghost.id)).toBe(0);
    expect(holding(store, "pear", kept.id)).toBe(1);
  });
});

describe("a consolidation that rewrites a record's tags drops its old postings", () => {
  it.each(["memory", "file"])("and the next search indexes the new tags (%s)", async (kind) => {
    const store = await lexicalStore(kind, "consolidate.json");
    const kept = await store.put(record("orchard ledger", ["pear"]));
    const changed = await store.put(record("orchard ledger", ["kiwi"]));
    await store.search(query("orchard"));
    expect(holding(store, "kiwi", changed.id)).toBe(1);

    const { createdAt: _createdAt, updatedAt: _updatedAt, ...fields } = changed;
    await store.applyConsolidationWrite({ ...fields, tags: ["mango"] });

    expect(holding(store, "kiwi", changed.id)).toBe(0);
    await store.search(query("orchard"));
    expect(holding(store, "mango", changed.id)).toBe(1);
    expect(holding(store, "kiwi", changed.id)).toBe(0);
    expect(holding(store, "pear", kept.id)).toBe(1);
  });
});

describe("imports reconcile only changed text in a bounded eager batch", () => {
  it.each(["memory", "file"])("empty and small imports do not retokenize unchanged records (%s)", async (kind) => {
    const store = await lexicalStore(kind, "import-cost.json");
    const kept = await store.put(record("orchard ledger", ["pear"]));
    await store.search(query("orchard"));
    const index = lexicalIndexOf(store);
    expect(index.has(kept.id)).toBe(true);
    const add = vi.spyOn(index, "add");

    await store.importPortableState({ records: [], blocks: [], links: [], operations: [] });
    expect(add).not.toHaveBeenCalled();
    const incoming = await new InMemoryMemoryStore({ embedder: null, selector: null }).put(record("orchard ledger", ["mango"]));
    await store.importPortableState({ records: [incoming], blocks: [], links: [], operations: [] });
    expect(add).not.toHaveBeenCalled();
    expect(holding(store, "pear", kept.id)).toBe(1);
    await store.search(query("mango"));
    expect(holding(store, "mango", incoming.id)).toBe(1);
  });

  it.each(["memory", "file"])("more than 128 changed indexed ids lose old terms without an unbounded eager rebuild (%s)", async (kind) => {
    const store = await lexicalStore(kind, "import-batch.json");
    const kept = await store.put(record("orchard ledger", ["pear"]));
    await store.search(query("orchard"));
    const elsewhere = new InMemoryMemoryStore({ embedder: null, selector: null });
    const incoming = await Promise.all(Array.from({ length: 130 }, () => elsewhere.put(record("orchard ledger", ["mango"]))));
    const index = lexicalIndexOf(store);
    for (const entry of incoming) index.add(entry.id, "orchard ledger kiwi");
    const ids = new Set(incoming.map((entry) => entry.id));
    expect(index.score("kiwi", ids)).toHaveLength(130);
    const add = vi.spyOn(index, "add");

    await store.importPortableState({ records: incoming, blocks: [], links: [], operations: [] });

    expect(add.mock.calls.length).toBeLessThanOrEqual(128);
    expect(add.mock.calls.some(([id]) => id === kept.id)).toBe(false);
    expect(index.score("kiwi", ids)).toEqual([]);
    expect(holding(store, "pear", kept.id)).toBe(1);
    // Overflow is invalidated, not left stale: the ordinary lazy path may refill it.
    await store.search(query("mango"));
    expect(index.score("mango", ids)).toHaveLength(130);
    expect(index.score("kiwi", ids)).toEqual([]);
  });
});

describe("a store without the lexical leg", () => {
  it("has no index to reconcile, and delete, restore and import run as before", async () => {
    const store = new InMemoryMemoryStore();
    const kept = await store.put(record("orchard ledger pear"));
    const before = await store.exportSnapshot();
    const gone = await store.put(record("orchard ledger kiwi"));
    expect(await store.delete(gone.id)).toBe(true);
    await store.restoreSnapshot(before);
    const incoming = await new InMemoryMemoryStore().put(record("orchard ledger mango"));
    await store.importPortableState({ records: [incoming], blocks: [], links: [], operations: [] });

    expect((await store.list()).map((entry) => entry.id).sort()).toEqual([kept.id, incoming.id].sort());
    expect((store as unknown as { readonly lexicalRecall?: MemoryLexicalRecall }).lexicalRecall).toBeUndefined();
  });
});
