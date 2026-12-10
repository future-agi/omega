import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { MemoryEmbedder, MemoryEmbeddingKind } from "./embedding.js";
import type { Bm25Index } from "./lexical/index.js";
import type { MemoryLexicalRecall } from "./memory-lexical-recall.js";
import type { MemorySelector } from "./memory-selection.js";
import {
  FileMemoryStore,
  InMemoryMemoryStore,
  createMemorySnapshotBundle,
  createMemoryVersionSnapshot,
  type MemorySnapshotBundle,
  type MemoryStoreEmbeddingOptions
} from "./stores/memory.js";
import type { MemoryQuery, MemoryRecord } from "./types.js";

// All waits are explicit one-shot barriers: no timers, sleeps or real providers.
function barrier() {
  let enter!: () => void;
  let release!: () => void;
  const entered = new Promise<void>((resolve) => { enter = resolve; });
  const released = new Promise<void>((resolve) => { release = resolve; });
  return { entered, release, async hold() { enter(); await released; } };
}

function heldEmbedder() {
  let next: { kind: MemoryEmbeddingKind; gate: ReturnType<typeof barrier> } | undefined;
  const embedder: MemoryEmbedder = {
    async embed(_text, kind) {
      if (next !== undefined && kind === next.kind) {
        const { gate } = next;
        next = undefined;
        await gate.hold();
      }
      return [1, 0];
    }
  };
  return {
    embedder,
    holdNext(kind: MemoryEmbeddingKind = "query") {
      const gate = barrier();
      next = { kind, gate };
      return gate;
    }
  };
}

const dirs: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});
type Store = InMemoryMemoryStore | FileMemoryStore;

async function makeStore(kind: string, options: MemoryStoreEmbeddingOptions): Promise<Store> {
  if (kind === "memory") return new InMemoryMemoryStore(options);
  const dir = await mkdtemp(path.join(tmpdir(), "omega-lexical-race-"));
  dirs.push(dir);
  return new FileMemoryStore(path.join(dir, "store.json"), options);
}

function record(tags: string[] = ["kiwi"]) {
  return {
    scope: "workspace" as const, kind: "semantic" as const,
    content: "orchard ledger", tags, importance: 0.5, workspaceId: "zz-race"
  };
}
function query(text = "kiwi", retrieval: MemoryQuery["retrieval"] = {}): MemoryQuery {
  return { text, workspaceId: "zz-race", scopes: ["workspace"], limit: 20, retrieval: { mode: "hybrid", ...retrieval } };
}
function indexOf(store: Store): Bm25Index {
  const recall = (store as unknown as { lexicalRecall?: MemoryLexicalRecall }).lexicalRecall;
  if (recall === undefined) throw new Error("fixture needs lexical recall");
  return recall.index;
}
function changedBundle(bundle: MemorySnapshotBundle, change: (record: MemoryRecord) => MemoryRecord): MemorySnapshotBundle {
  const records = bundle.records.map(change);
  return createMemorySnapshotBundle({
    snapshot: createMemoryVersionSnapshot({ records, blocks: bundle.blocks }),
    records, blocks: bundle.blocks, links: bundle.links
  });
}
function assertGone(index: Bm25Index, id: string) {
  expect(index.has(id)).toBe(false);
  expect(index.ids()).not.toContain(id);
  expect(index.score("kiwi", new Set([id]))).toEqual([]);
}

// Passing these requires more than filtering returned ids: the stale reader must
// never invoke add with its old record array, even transiently.
describe.each(["memory", "file"])("lexical snapshot races (%s)", (kind) => {
  it.each(["lexical", "fusion", "off"])("delete during embedding cannot repopulate or return the erased record (%s)", async (arm) => {
    const held = heldEmbedder();
    const store = await makeStore(kind, {
      lexical: arm !== "off", embedder: held.embedder, selector: null
    });
    // Exercise Route B's existing fusion switch without importing the later first-stage profile.
    const retrieval: MemoryQuery["retrieval"] = arm === "fusion" ? { rankFusion: "rrf" } : {};
    const gone = await store.put(record());
    expect((await store.search(query("kiwi", retrieval))).some((hit) => hit.record.id === gone.id)).toBe(true);
    const index = arm === "off" ? undefined : indexOf(store);
    if (index !== undefined) expect(index.has(gone.id)).toBe(true);
    const add = index === undefined ? undefined : vi.spyOn(index, "add");
    const gate = held.holdNext();
    const pending = store.search(query("kiwi", retrieval));
    await gate.entered;
    try {
      expect(await store.delete(gone.id)).toBe(true);
      if (index !== undefined) assertGone(index, gone.id);
      add?.mockClear();
    } finally { gate.release(); }
    const result = await pending;
    expect(result).toEqual([]);
    if (index !== undefined) {
      expect(add).not.toHaveBeenCalled();
      assertGone(index, gone.id); // before any cleanup search
      await store.search(query("kiwi", { mode: "exact" }));
      await store.search(query(""));
      await store.search({ ...query(), workspaceId: "zz-other" });
      assertGone(index, gone.id);
    }
  });

  it("restore-away during embedding cannot restore erased postings", async () => {
    const held = heldEmbedder();
    const store = await makeStore(kind, { lexical: true, embedder: held.embedder, selector: null });
    const kept = await store.put(record(["pear"]));
    const before = await store.exportSnapshot();
    const gone = await store.put(record());
    await store.search(query());
    const index = indexOf(store);
    expect(index.has(gone.id)).toBe(true);
    const add = vi.spyOn(index, "add");
    const gate = held.holdNext();
    const pending = store.search(query());
    await gate.entered;
    try {
      await store.restoreSnapshot(before);
      assertGone(index, gone.id);
      add.mockClear();
    } finally { gate.release(); }
    expect(await pending).toEqual([]);
    expect(add).not.toHaveBeenCalled();
    assertGone(index, gone.id);
    expect(index.has(kept.id)).toBe(true);
  });

  it.each(["consolidation", "restore", "import"])("same-id replacement discards old tags, scores and results (%s)", async (mutation) => {
    const held = heldEmbedder();
    const store = await makeStore(kind, { lexical: true, embedder: held.embedder, selector: null });
    const changed = await store.put(record());
    const bundle = await store.exportSnapshot();
    await store.search(query());
    const index = indexOf(store);
    expect(index.score("kiwi", new Set([changed.id]))).toHaveLength(1);
    const add = vi.spyOn(index, "add");
    const gate = held.holdNext();
    const pending = store.search(query());
    await gate.entered;
    try {
      if (mutation === "consolidation") {
        const { createdAt: _createdAt, updatedAt: _updatedAt, ...fields } = changed;
        await store.applyConsolidationWrite({ ...fields, tags: ["mango"] });
      } else if (mutation === "restore") {
        await store.restoreSnapshot(changedBundle(bundle, (entry) => ({ ...entry, tags: ["mango"] })));
      } else {
        expect(await store.delete(changed.id)).toBe(true);
        await store.importPortableState({ records: [{ ...changed, tags: ["mango"] }], blocks: [], links: [], operations: [] });
      }
      expect(index.score("kiwi", new Set([changed.id]))).toEqual([]);
      add.mockClear();
    } finally { gate.release(); }
    expect(await pending).toEqual([]);
    expect(add).not.toHaveBeenCalled();
    expect(index.score("kiwi", new Set([changed.id]))).toEqual([]);
    const current = await store.search(query("mango"));
    const hit = current.find((entry) => entry.record.id === changed.id);
    expect(hit?.record.tags).toEqual(["mango"]);
    expect(index.score("mango", new Set([changed.id]))).toHaveLength(1);
    expect(index.score("kiwi", new Set([changed.id]))).toEqual([]);
    expect(hit?.signals?.bm25MatchedTerms).not.toContain("kiwi");
    expect(hit?.reason ?? "").not.toContain("kiwi");
  });

  it("an import cannot let an older search evict newly indexed live records", async () => {
    const held = heldEmbedder();
    const store = await makeStore(kind, { lexical: true, embedder: held.embedder, selector: null });
    await store.put(record());
    const incoming = await new InMemoryMemoryStore({ embedder: null, selector: null }).put(record(["mango"]));
    await store.search(query());
    const gate = held.holdNext();
    const pending = store.search(query());
    await gate.entered;
    try {
      await store.importPortableState({ records: [incoming], blocks: [], links: [], operations: [] });
      await store.search(query("mango"));
      expect(indexOf(store).has(incoming.id)).toBe(true);
    } finally { gate.release(); }
    expect(await pending).toEqual([]);
    expect(indexOf(store).has(incoming.id)).toBe(true);
    expect(indexOf(store).score("mango", new Set([incoming.id]))).toHaveLength(1);
  });

  it("an admission-changing restore cannot return the old workspace's snapshot", async () => {
    const held = heldEmbedder();
    const store = await makeStore(kind, { lexical: true, embedder: held.embedder, selector: null });
    const changed = await store.put(record());
    const bundle = await store.exportSnapshot();
    await store.search(query());
    const gate = held.holdNext();
    const pending = store.search(query());
    await gate.entered;
    try {
      await store.restoreSnapshot(changedBundle(bundle, (entry) => ({ ...entry, workspaceId: "zz-other" })));
    } finally { gate.release(); }
    expect(await pending).toEqual([]);
    expect(await store.search(query())).toEqual([]);
    const current = await store.search({ ...query(), workspaceId: "zz-other" });
    expect(current.some((entry) => entry.record.id === changed.id)).toBe(true);
  });

  it("delete after lexical resolution while gist embedding waits is rechecked before ranking", async () => {
    const held = heldEmbedder();
    const store = await makeStore(kind, { lexical: true, embedder: held.embedder, selector: null });
    const gone = await store.put({ ...record(), metadata: { gist: "orchard summary" } });
    await store.search(query()); // warm verbatim vectors, not gist vectors
    const caches = store as unknown as { embeddingIndex: Map<string, number[]>; gistEmbeddingIndex: Map<string, number[]> };
    expect(caches.embeddingIndex.has(gone.id)).toBe(true);
    expect(caches.gistEmbeddingIndex.has(gone.id)).toBe(false);
    const gistSet = vi.spyOn(caches.gistEmbeddingIndex, "set");
    const gate = held.holdNext("document");
    const pending = store.search(query("kiwi", { gistRescue: true }));
    await gate.entered;
    try {
      expect(await store.delete(gone.id)).toBe(true);
      expect(caches.embeddingIndex.has(gone.id)).toBe(false);
      expect(caches.gistEmbeddingIndex.has(gone.id)).toBe(false);
      gistSet.mockClear();
    } finally { gate.release(); await pending; }
    expect(await pending).toEqual([]);
    assertGone(indexOf(store), gone.id);
    expect(gistSet).not.toHaveBeenCalled();
    expect(caches.embeddingIndex.has(gone.id)).toBe(false);
    expect(caches.gistEmbeddingIndex.has(gone.id)).toBe(false);
  });

  it("delete while answer-time selection waits is rechecked before returning", async () => {
    const gate = barrier();
    let chosen = "";
    const selector: MemorySelector = { async select(request) {
      await gate.hold();
      return { text: request.candidates.find((candidate) => candidate.ref === chosen)?.id ?? "" };
    } };
    const store = await makeStore(kind, { lexical: true, embedder: null, selector });
    const gone = await store.put(record());
    chosen = gone.id;
    await store.put(record()); // pool > limit: selection otherwise returns early without calling select
    expect(await store.search(query())).toHaveLength(2);
    const pending = store.search({ ...query("kiwi", { answerTimeSelection: true }), limit: 1 });
    await gate.entered;
    try { expect(await store.delete(gone.id)).toBe(true); }
    finally { gate.release(); }
    expect(await pending).toEqual([]);
    assertGone(indexOf(store), gone.id);
  });

  it("revalidates expiry after selection even without a store mutation", async () => {
    const gate = barrier();
    const selector: MemorySelector = { async select(request) {
      await gate.hold();
      return { text: request.candidates.map((candidate) => candidate.id).join(" ") };
    } };
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.parse("2030-01-01T00:00:00Z"));
    const store = await makeStore(kind, { lexical: true, embedder: null, selector });
    const expiring = await store.put({ ...record(), metadata: { expiresAt: "2030-01-02T00:00:00Z" } });
    await store.put({ ...record(), metadata: { expiresAt: "2030-01-02T00:00:00Z" } });
    const warm = await store.search(query());
    expect(warm).toHaveLength(2);
    expect(warm.some((entry) => entry.record.id === expiring.id)).toBe(true);
    const pending = store.search({ ...query("kiwi", { answerTimeSelection: true }), limit: 1 });
    await gate.entered;
    clock.mockReturnValue(Date.parse("2030-01-03T00:00:00Z"));
    gate.release();
    expect(await pending).toEqual([]);
  });

  it("a held search with no mutation still returns its live lexical result", async () => {
    const held = heldEmbedder();
    const store = await makeStore(kind, { lexical: true, embedder: held.embedder, selector: null });
    const kept = await store.put(record());
    const gate = held.holdNext();
    const pending = store.search(query());
    await gate.entered;
    gate.release();
    const result = await pending;
    expect(result.some((entry) => entry.record.id === kept.id)).toBe(true);
    expect(indexOf(store).has(kept.id)).toBe(true);
    expect(indexOf(store).score("kiwi", new Set([kept.id]))).toHaveLength(1);
  });
});

describe("file publication boundaries", () => {
  it("evicts at publication, before the awaited post-write stamp completes", async () => {
    const store = await makeStore("file", { lexical: true, embedder: null, selector: null });
    const gone = await store.put(record());
    await store.search(query());
    const index = indexOf(store);
    expect(index.has(gone.id)).toBe(true);
    const gate = barrier();
    const internals = store as unknown as { stampForContents(contents: string | undefined): Promise<string | undefined> };
    const original = internals.stampForContents.bind(store);
    vi.spyOn(internals, "stampForContents").mockImplementation(async (contents) => {
      await gate.hold();
      return original(contents);
    });
    const deletion = store.delete(gone.id);
    await gate.entered;
    try { assertGone(index, gone.id); }
    finally { gate.release(); await deletion; }
  });

  it("reloads another instance's deletion before stale lexical maintenance", async () => {
    const held = heldEmbedder();
    const store = await makeStore("file", { lexical: true, embedder: held.embedder, selector: null });
    const gone = await store.put(record());
    await store.search(query());
    const gate = held.holdNext();
    const pending = store.search(query());
    await gate.entered;
    const file = (store as unknown as { filePath: string }).filePath;
    try {
      const writer = new FileMemoryStore(file, { embedder: null, selector: null });
      expect(await writer.delete(gone.id)).toBe(true);
    } finally { gate.release(); }
    expect(await pending).toEqual([]);
    assertGone(indexOf(store), gone.id);
  });
});
