import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { MemoryEmbedder, MemoryEmbedding } from "./embedding.js";
import {
  FileMemoryStore,
  InMemoryMemoryStore,
  MemoryGistCache,
  createMemorySnapshotBundle,
  createMemoryVersionSnapshot,
  searchAdmittedMemory,
  type MemorySnapshotBundle
} from "./stores/memory.js";
import type { MemoryQuery, MemoryRecord } from "./types.js";

type Store = InMemoryMemoryStore | FileMemoryStore;
type Publisher = "verbatim" | "gist" | "refresh";
const publishers: Publisher[] = ["verbatim", "gist", "refresh"];
const dirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

// Low-entropy fixtures and explicit, one-shot document barriers; no timers or providers.
function barrier() {
  let enter!: () => void;
  let release!: () => void;
  const entered = new Promise<void>((resolve) => { enter = resolve; });
  const released = new Promise<void>((resolve) => { release = resolve; });
  return { entered, release, async hold() { enter(); await released; } };
}
function vector(text: string, revision = 0): number[] {
  return [Number(text.includes("kiwi")), Number(text.includes("mango")), Number(text.includes("pear")), revision];
}
function heldEmbedder() {
  let next: ReturnType<typeof barrier> | undefined;
  let revision = 0;
  let degraded = false;
  const embedder: MemoryEmbedder = {
    embed(text, kind) { return kind === "query" ? [1, 1, 1, 0] : vector(text, revision); },
    async embedMany(texts, kind) {
      // Capture before the barrier, not after: a later call may use a new revision.
      const results: MemoryEmbedding[] = texts.map((text) => ({
        vector: kind === "query" ? [1, 1, 1, 0] : vector(text, revision),
        ...(degraded ? { degraded: true } : {})
      }));
      if (kind === "document" && next !== undefined) {
        const gate = next;
        next = undefined;
        await gate.hold();
      }
      return results;
    }
  };
  return {
    embedder,
    holdDocuments() {
      if (next !== undefined) throw new Error("fixture already has a document barrier");
      const gate = barrier();
      next = gate;
      return gate;
    },
    setRevision(value: number) { revision = value; },
    setDegraded(value: boolean) { degraded = value; }
  };
}
async function enteredBeforeCompletion(gate: ReturnType<typeof barrier>, pending: Promise<unknown>) {
  await Promise.race([
    gate.entered,
    pending.then(() => { throw new Error("fixture completed without entering its document barrier"); })
  ]);
}
async function makeStore(kind: string, embedder: MemoryEmbedder): Promise<Store> {
  const options = { embedder, lexical: true, selector: null } as const;
  if (kind === "memory") return new InMemoryMemoryStore(options);
  const dir = await mkdtemp(path.join(tmpdir(), "omega-vector-cache-race-"));
  dirs.push(dir);
  return new FileMemoryStore(path.join(dir, "store.json"), options);
}
function input(tag = "kiwi") {
  return {
    scope: "workspace" as const, kind: "semantic" as const,
    content: "orchard ledger", tags: [tag], importance: 0.5,
    workspaceId: "zz-vector-race", metadata: { gist: `${tag} summary` }
  };
}
function query(gistRescue = false): MemoryQuery {
  return {
    text: "orchard", workspaceId: "zz-vector-race", scopes: ["workspace"], limit: 20,
    retrieval: { mode: "hybrid", gistRescue }
  };
}
function caches(store: Store) {
  return store as unknown as { embeddingIndex: Map<string, number[]>; gistEmbeddingIndex: Map<string, number[]> };
}
function targetCache(store: Store, publisher: Publisher) {
  return publisher === "gist" ? caches(store).gistEmbeddingIndex : caches(store).embeddingIndex;
}
function expectGone(store: Store, id: string) {
  expect(caches(store).embeddingIndex.has(id)).toBe(false);
  expect(caches(store).gistEmbeddingIndex.has(id)).toBe(false);
}
async function prepare(kind: string, publisher: Publisher) {
  const held = heldEmbedder();
  const store = await makeStore(kind, held.embedder);
  const old = await store.put(input());
  if (publisher === "gist") {
    expect((await store.search(query())).some((hit) => hit.record.id === old.id)).toBe(true);
    expect(caches(store).embeddingIndex.get(old.id)).toEqual(vector("kiwi"));
  }
  expect(targetCache(store, publisher).has(old.id)).toBe(false);
  return { held, store, old };
}
function begin(store: Store, publisher: Publisher): Promise<unknown> {
  return publisher === "refresh" ? store.refreshRetrievalIndex() : store.search(query(publisher === "gist"));
}
function changedBundle(bundle: MemorySnapshotBundle, tag: string): MemorySnapshotBundle {
  const records = bundle.records.map((record) => ({ ...record, tags: [tag], metadata: { gist: `${tag} summary` } }));
  return createMemorySnapshotBundle({
    snapshot: createMemoryVersionSnapshot({ records, blocks: bundle.blocks }),
    records, blocks: bundle.blocks, links: bundle.links
  });
}

describe.each(["memory", "file"])("shared vector publication (%s)", (kind) => {
  describe.each(publishers)("%s document batch", (publisher) => {
    it("cannot publish a deleted record, even transiently after deletion settles", async () => {
      const { held, store, old } = await prepare(kind, publisher);
      const embeddingSet = vi.spyOn(caches(store).embeddingIndex, "set");
      const gistSet = vi.spyOn(caches(store).gistEmbeddingIndex, "set");
      const gate = held.holdDocuments();
      const pending = begin(store, publisher);
      await enteredBeforeCompletion(gate, pending);
      try {
        expect(await store.delete(old.id)).toBe(true);
        expectGone(store, old.id);
        embeddingSet.mockClear();
        gistSet.mockClear();
      } finally { gate.release(); await pending; }
      expectGone(store, old.id); // inspect before any cleanup search
      expect(embeddingSet).not.toHaveBeenCalled();
      expect(gistSet).not.toHaveBeenCalled();
      if (publisher !== "refresh") expect(await pending).toEqual([]);
    });

    it("does not seed a same-id replacement with obsolete vectors", async () => {
      const { held, store, old } = await prepare(kind, publisher);
      const gate = held.holdDocuments();
      const pending = begin(store, publisher);
      await enteredBeforeCompletion(gate, pending);
      try {
        expect(await store.delete(old.id)).toBe(true);
        await store.importPortableState({
          records: [{ ...old, tags: ["mango"], metadata: { gist: "mango summary" } }],
          blocks: [], links: [], operations: []
        });
        expectGone(store, old.id);
      } finally { gate.release(); await pending; }
      expectGone(store, old.id);
      const current = await store.search(query(true));
      expect(current.find((hit) => hit.record.id === old.id)?.record.tags).toEqual(["mango"]);
      expect(caches(store).embeddingIndex.get(old.id)).toEqual(vector("mango"));
      expect(caches(store).gistEmbeddingIndex.get(old.id)).toEqual(vector("mango"));
    });

    it("preserves a newer same-id replacement's already-published vectors", async () => {
      const { held, store, old } = await prepare(kind, publisher);
      const gate = held.holdDocuments();
      const pending = begin(store, publisher);
      await enteredBeforeCompletion(gate, pending);
      let liveEmbedding: number[] | undefined;
      let liveGist: number[] | undefined;
      const set = vi.spyOn(targetCache(store, publisher), "set");
      try {
        expect(await store.delete(old.id)).toBe(true);
        await store.importPortableState({
          records: [{ ...old, tags: ["mango"], metadata: { gist: "mango summary" } }],
          blocks: [], links: [], operations: []
        });
        await store.search(query(true));
        liveEmbedding = caches(store).embeddingIndex.get(old.id);
        liveGist = caches(store).gistEmbeddingIndex.get(old.id);
        expect(liveEmbedding).toEqual(vector("mango"));
        expect(liveGist).toEqual(vector("mango"));
        set.mockClear();
      } finally { gate.release(); await pending; }
      expect(set).not.toHaveBeenCalled();
      expect(caches(store).embeddingIndex.get(old.id)).toBe(liveEmbedding);
      expect(caches(store).gistEmbeddingIndex.get(old.id)).toBe(liveGist);
    });

    it("does not clear a newer live record when an obsolete batch is cancelled", async () => {
      const { held, store, old } = await prepare(kind, publisher);
      const gate = held.holdDocuments();
      const pending = begin(store, publisher);
      await enteredBeforeCompletion(gate, pending);
      let liveId = "";
      let liveEmbedding: number[] | undefined;
      let liveGist: number[] | undefined;
      try {
        expect(await store.delete(old.id)).toBe(true);
        liveId = (await store.put(input("pear"))).id;
        await store.search(query(true));
        liveEmbedding = caches(store).embeddingIndex.get(liveId);
        liveGist = caches(store).gistEmbeddingIndex.get(liveId);
        expect(liveEmbedding).toEqual(vector("pear"));
        expect(liveGist).toEqual(vector("pear"));
      } finally { gate.release(); await pending; }
      expectGone(store, old.id);
      expect(caches(store).embeddingIndex.get(liveId)).toBe(liveEmbedding);
      expect(caches(store).gistEmbeddingIndex.get(liveId)).toBe(liveGist);
    });

    it("does not overwrite a newer cache fill even when the record generation is unchanged", async () => {
      const { held, store, old } = await prepare(kind, publisher);
      const gate = held.holdDocuments();
      const pending = begin(store, publisher);
      await enteredBeforeCompletion(gate, pending);
      let newer: number[] | undefined;
      const set = vi.spyOn(targetCache(store, publisher), "set");
      try {
        held.setRevision(1);
        await store.search(query(true));
        newer = targetCache(store, publisher).get(old.id);
        expect(newer).toEqual(vector("kiwi", 1));
        set.mockClear();
      } finally { gate.release(); await pending; }
      expect(set).not.toHaveBeenCalled();
      expect(targetCache(store, publisher).get(old.id)).toBe(newer);
    });

    it("publishes authoritative live vectors when no mutation overlaps", async () => {
      const { held, store, old } = await prepare(kind, publisher);
      const gate = held.holdDocuments();
      const pending = begin(store, publisher);
      await enteredBeforeCompletion(gate, pending);
      gate.release();
      const result = await pending;
      expect(targetCache(store, publisher).get(old.id)).toEqual(vector("kiwi"));
      if (publisher === "refresh") expect(result).toBe(1);
      else expect(result).toEqual(expect.arrayContaining([expect.objectContaining({ record: expect.objectContaining({ id: old.id }) })]));
    });

    it("never caches a degraded document vector", async () => {
      const { held, store, old } = await prepare(kind, publisher);
      held.setDegraded(true);
      await begin(store, publisher);
      expect(targetCache(store, publisher).has(old.id)).toBe(false);
    });

    it.each(["consolidation", "restore"])("rejects the old generation after a same-id %s without delete", async (mutation) => {
      const { held, store, old } = await prepare(kind, publisher);
      const bundle = await store.exportSnapshot();
      const gate = held.holdDocuments();
      const pending = begin(store, publisher);
      await enteredBeforeCompletion(gate, pending);
      try {
        if (mutation === "restore") await store.restoreSnapshot(changedBundle(bundle, "mango"));
        else await store.applyConsolidationWrite({ ...old, tags: ["mango"], metadata: { gist: "mango summary" } });
        expectGone(store, old.id);
      } finally { gate.release(); await pending; }
      expectGone(store, old.id);
      await store.search(query(true));
      expect(caches(store).embeddingIndex.get(old.id)).toEqual(vector("mango"));
      expect(caches(store).gistEmbeddingIndex.get(old.id)).toEqual(vector("mango"));
    });
  });

  it.each(["consolidation", "restore"])("invalidates already-warm vectors on same-id %s", async (mutation) => {
    const held = heldEmbedder();
    const store = await makeStore(kind, held.embedder);
    const old = await store.put(input());
    const bundle = await store.exportSnapshot();
    await store.search(query(true));
    expect(caches(store).embeddingIndex.get(old.id)).toEqual(vector("kiwi"));
    expect(caches(store).gistEmbeddingIndex.get(old.id)).toEqual(vector("kiwi"));
    if (mutation === "restore") await store.restoreSnapshot(changedBundle(bundle, "mango"));
    else await store.applyConsolidationWrite({ ...old, tags: ["mango"], metadata: { gist: "mango summary" } });
    expectGone(store, old.id);
    await store.search(query(true));
    expect(caches(store).embeddingIndex.get(old.id)).toEqual(vector("mango"));
    expect(caches(store).gistEmbeddingIndex.get(old.id)).toEqual(vector("mango"));
  });

  it("restore-away evicts both warmed vector maps without a cleanup search", async () => {
    const held = heldEmbedder();
    const store = await makeStore(kind, held.embedder);
    const before = await store.exportSnapshot();
    const gone = await store.put(input());
    await store.search(query(true));
    expect(caches(store).embeddingIndex.has(gone.id)).toBe(true);
    expect(caches(store).gistEmbeddingIndex.has(gone.id)).toBe(true);
    await store.restoreSnapshot(before);
    expectGone(store, gone.id);
  });

  it("a degraded refresh does not erase a newer authoritative fill", async () => {
    const { held, store, old } = await prepare(kind, "refresh");
    held.setDegraded(true);
    const gate = held.holdDocuments();
    const pending = store.refreshRetrievalIndex();
    await enteredBeforeCompletion(gate, pending);
    let newer: number[] | undefined;
    try {
      held.setDegraded(false);
      await store.search(query());
      newer = caches(store).embeddingIndex.get(old.id);
      expect(newer).toEqual(vector("kiwi"));
    } finally { gate.release(); await pending; }
    expect(caches(store).embeddingIndex.get(old.id)).toBe(newer);
    expect(await pending).toBe(1);
  });

  it("a stable refresh replaces an old vector and removes a degraded refresh result", async () => {
    const held = heldEmbedder();
    const store = await makeStore(kind, held.embedder);
    const old = await store.put(input());
    await store.search(query());
    held.setRevision(1);
    expect(await store.refreshRetrievalIndex()).toBe(1);
    expect(caches(store).embeddingIndex.get(old.id)).toEqual(vector("kiwi", 1));
    held.setDegraded(true);
    expect(await store.refreshRetrievalIndex()).toBe(0);
    expect(caches(store).embeddingIndex.has(old.id)).toBe(false);
  });
});

describe("file vector publication boundaries", () => {
  it.each(publishers)("observes another instance's delete before publishing %s vectors", async (publisher) => {
    const { held, store, old } = await prepare("file", publisher);
    const file = (store as unknown as { filePath: string }).filePath;
    const set = vi.spyOn(targetCache(store, publisher), "set");
    const gate = held.holdDocuments();
    const pending = begin(store, publisher);
    await enteredBeforeCompletion(gate, pending);
    try {
      expect(await new FileMemoryStore(file, { embedder: null, selector: null }).delete(old.id)).toBe(true);
      set.mockClear();
    } finally { gate.release(); await pending; }
    expectGone(store, old.id);
    expect(set).not.toHaveBeenCalled();
  });

  it("evicts vectors at adoption, before the post-write stamp await", async () => {
    const held = heldEmbedder();
    const store = await makeStore("file", held.embedder);
    const old = await store.put(input());
    await store.search(query(true));
    expect(caches(store).embeddingIndex.has(old.id)).toBe(true);
    expect(caches(store).gistEmbeddingIndex.has(old.id)).toBe(true);
    const gate = barrier();
    const internals = store as unknown as { stampForContents(contents: string | undefined): Promise<string | undefined> };
    const original = internals.stampForContents.bind(store);
    vi.spyOn(internals, "stampForContents").mockImplementationOnce(async (contents) => {
      await gate.hold();
      return original(contents);
    });
    const pending = store.delete(old.id);
    await enteredBeforeCompletion(gate, pending);
    try { expectGone(store, old.id); }
    finally { gate.release(); await pending; }
    expect(await pending).toBe(true);
  });
});

describe("backend gist cache snapshot publication", () => {
  it.each(["delete", "replace"])("a newer observed snapshot wins over a held gist batch (%s)", async (mutation) => {
    const held = heldEmbedder();
    const old: MemoryRecord = {
      ...input(), id: "record-a", createdAt: "2030-01-01T00:00:00Z", updatedAt: "2030-01-01T00:00:00Z"
    };
    const cache = new MemoryGistCache();
    const legs = {
      embedder: held.embedder, gistCache: cache,
      embedding: { queryEmbedding: [1, 1, 1, 0], recordEmbeddings: new Map([[old.id, vector("kiwi")]]) }
    };
    const vectors = (cache as unknown as { vectors: Map<string, number[]> }).vectors;
    const gate = held.holdDocuments();
    const pending = searchAdmittedMemory([old], [old], query(true), legs);
    await enteredBeforeCompletion(gate, pending);
    let current: number[] | undefined;
    const set = vi.spyOn(vectors, "set");
    try {
      const records = mutation === "delete" ? [] : [{ ...old, tags: ["mango"], metadata: { gist: "mango summary" } }];
      await searchAdmittedMemory(records, records, query(true), legs);
      current = vectors.get(old.id);
      if (mutation === "replace") expect(current).toEqual(vector("mango"));
      else expect(current).toBeUndefined();
      set.mockClear();
    } finally { gate.release(); await pending; }
    expect(set).not.toHaveBeenCalled();
    expect(vectors.get(old.id)).toBe(current);
  });
});
