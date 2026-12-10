import { mkdtemp, readFile, rename, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { MemoryEmbedder } from "./embedding.js";
import type { MemorySelectionRequest, MemorySelector } from "./memory-selection.js";
import type { MemoryQuery, MemoryRecord } from "./types.js";
import {
  admittedMemoryRecords, FileMemoryStore, InMemoryMemoryStore, MemoryGistCache,
  searchAdmittedMemory, searchMemoryRecords
} from "./stores/memory.js";

const fileStore = (file: string, options: ConstructorParameters<typeof FileMemoryStore>[1] = {}): FileMemoryStore => new FileMemoryStore(file, { ...options, encryption: false });

type Store = InMemoryMemoryStore | FileMemoryStore;
const directories: string[] = [];
const query: MemoryQuery = {
  scopes: ["workspace"], workspaceId: "rebase", text: "ledger", limit: 3,
  now: "2026-11-06T00:00:00.000Z"
};

function barrier() {
  let enter!: () => void;
  let release!: () => void;
  const entered = new Promise<void>((resolve) => { enter = resolve; });
  const released = new Promise<void>((resolve) => { release = resolve; });
  return { entered, release, async hold() { enter(); await released; } };
}
async function enteredBeforeCompletion(gate: ReturnType<typeof barrier>, pending: Promise<unknown>) {
  await Promise.race([
    gate.entered,
    pending.then(() => { throw new Error("operation completed without entering its barrier"); })
  ]);
}
async function filePath() {
  const directory = await mkdtemp(join(tmpdir(), "memory-ondev-rebase-"));
  directories.push(directory);
  return join(directory, "memory.json");
}
async function seed(store: Store, expiring = false) {
  for (let i = 0; i < 8; i += 1) {
    await store.put({ scope: "workspace", workspaceId: "rebase", content: `ledger note ${i}`,
      tags: [], importance: 0.5, metadata: { gist: `ledger gist ${i}`,
        ...(expiring && i === 0 ? { expiresAt: "2030-01-02T00:00:00Z" } : {}) } });
  }
}
function caches(store: Store) {
  return store as unknown as { embeddingIndex: Map<string, number[]>; gistEmbeddingIndex: Map<string, number[]> };
}
const embedder: MemoryEmbedder = { embed: () => [1, 0], embedMany: async (texts) => texts.map(() => ({ vector: [1, 0] })) };

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe("H1/H2: selection completion checks each record generation", () => {
  describe.each(["memory", "file", "external-file"] as const)("%s", (kind) => {
    describe.each(["deleted", "same-content-replacement"] as const)("%s", (mutation) => {
      it.each(["selected", "fallback"] as const)("keeps unaffected identities after a blocked %s selector", async (reply) => {
        const gate = barrier();
        let seen: MemorySelectionRequest | undefined;
        const selector: MemorySelector = { async select(request) {
          seen = request;
          await gate.hold();
          return reply === "fallback" ? { text: "", error: "provider_error" as const } : { text: "[m5] [m6] [m7]" };
        } };
        const file = kind === "memory" ? undefined : await filePath();
        // Lexical multi-row selection must NOT inherit the protected singleton-deletion fence.
        const reader = file === undefined ? new InMemoryMemoryStore({ selector, embedder: null, lexical: true })
          : fileStore(file, { selector, embedder: null, lexical: true });
        await seed(reader);
        const before = await reader.search({ ...query, limit: 8, retrieval: { answerTimeSelection: false } });
        expect(before).toHaveLength(8);
        const writer = kind === "external-file" ? fileStore(file!, { selector: null, embedder: null }) : reader;
        const pending = reader.search({ ...query, retrieval: { answerTimeSelection: true, selectionPool: 8 } });
        let victim = "";
        try {
          await enteredBeforeCompletion(gate, pending);
          expect(seen?.candidates.map((candidate) => candidate.ref)).toEqual(before.map((row) => row.record.id));
          victim = seen!.candidates[0]!.ref!;
          const old = before[0]!.record;
          expect(await writer.delete(victim)).toBe(true);
          if (mutation === "same-content-replacement") {
            // EXACT old bytes, not merely matching content: only generation can distinguish this replacement.
            await writer.importPortableState({ records: [{ ...old }], blocks: [], links: [], operations: [] });
            const replacement = (await writer.list("workspace")).find((record) => record.id === victim);
            expect(replacement).toEqual(old);
            expect(replacement).not.toBe(old);
          }
          expect(await writer.list("workspace")).toHaveLength(mutation === "deleted" ? 7 : 8);
        } finally { gate.release(); await pending; }
        const rows = await pending;
        const indices = reply === "fallback" ? [1, 2, 3] : [4, 5, 1];
        expect(rows.map((row) => row.record.id)).toEqual(indices.map((index) => before[index]!.record.id));
        expect(rows.every((row) => row.record.id !== victim)).toBe(true);
        rows.forEach((row, index) => expect(row.record).toBe(before[indices[index]!]!.record));
        expect(rows.every((row) => row.selection?.removed === 1)).toBe(true);
        if (reply === "fallback") expect(rows[0]?.selection).toMatchObject({ fallback: "full", error: "provider_error" });
      });
    });
  });

  it.each(["memory", "file"] as const)("still returns selected rows without a mutation (%s)", async (kind) => {
    const select = vi.fn<MemorySelector["select"]>(async () => ({ text: "[m5] [m6] [m7]" }));
    const store = kind === "memory" ? new InMemoryMemoryStore({ selector: { select }, embedder: null })
      : fileStore(await filePath(), { selector: { select }, embedder: null });
    await seed(store);
    const rows = await store.search({ ...query, retrieval: { answerTimeSelection: true, selectionPool: 8 } });
    expect(select).toHaveBeenCalledTimes(1);
    expect(rows).toHaveLength(3);
    expect(rows.every((row) => row.selection?.pool === 8)).toBe(true);
  });
});

describe("H1/H2: expiry and the protected singleton lexical exception", () => {
  it.each(["memory", "file"] as const)("drops only the expired row without a mutation (%s)", async (kind) => {
    const gate = barrier();
    let seen: MemorySelectionRequest | undefined;
    const selector: MemorySelector = { async select(request) {
      seen = request;
      await gate.hold();
      return { text: request.candidates.map((candidate) => `[${candidate.id}]`).join(" ") };
    } };
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.parse("2030-01-01T00:00:00Z"));
    const store = kind === "memory" ? new InMemoryMemoryStore({ selector, embedder: null })
      : fileStore(await filePath(), { selector, embedder: null });
    await seed(store, true);
    const records = await store.list("workspace");
    const expiring = records.find((record) => record.metadata?.expiresAt !== undefined)!;
    expect(expiring).toBeDefined();
    const pending = store.search({ scopes: ["workspace"], workspaceId: "rebase", text: "ledger", limit: 3,
      retrieval: { answerTimeSelection: true, selectionPool: 8 } });
    try {
      await enteredBeforeCompletion(gate, pending);
      expect(seen?.candidates.map((candidate) => candidate.ref)).toContain(expiring.id);
      clock.mockReturnValue(Date.parse("2030-01-03T00:00:00Z"));
    } finally { gate.release(); await pending; }
    const rows = await pending;
    expect(rows).toHaveLength(3);
    expect(rows.every((row) => row.record.id !== expiring.id)).toBe(true);
    expect(rows.every((row) => row.selection?.removed === 1)).toBe(true);
    rows.forEach((row) => expect(row.record).toBe(records.find((record) => record.id === row.record.id)));
  });

  describe.each(["memory", "file"] as const)("singleton lexical deletion (%s)", (kind) => {
    it.each(["deleted-name", "live-name", "fallback"] as const)("limits the dev exception to the lost named choice: %s", async (reply) => {
      // Protected base memory-lexical-race.test.ts:249-266 requires [] for a deleted named singleton.
      const gate = barrier();
      let seen: MemorySelectionRequest | undefined;
      const selector: MemorySelector = { async select(request) {
        seen = request;
        await gate.hold();
        return reply === "fallback" ? { text: "", error: "provider_error" as const }
          : { text: `[${request.candidates[reply === "deleted-name" ? 0 : 1]!.id}]` };
      } };
      const store = kind === "memory" ? new InMemoryMemoryStore({ selector, embedder: null, lexical: true })
        : fileStore(await filePath(), { selector, embedder: null, lexical: true });
      await seed(store);
      const pending = store.search({ ...query, limit: 1, retrieval: { answerTimeSelection: true, selectionPool: 8 } });
      try {
        await enteredBeforeCompletion(gate, pending);
        expect(seen?.candidates).toHaveLength(8);
        expect(await store.delete(seen!.candidates[0]!.ref!)).toBe(true);
        expect(await store.list("workspace")).toHaveLength(7);
      } finally { gate.release(); await pending; }
      const rows = await pending;
      if (reply === "deleted-name") expect(rows).toEqual([]);
      else {
        expect(rows.map((row) => row.record.id)).toEqual([seen!.candidates[1]!.ref]);
        expect(rows[0]?.selection?.removed).toBe(1);
        if (reply === "fallback") expect(rows[0]?.selection?.error).toBe("provider_error");
      }
    });
  });
});

describe("H1/H2: old live checks cannot evict newer vectors", () => {
  it.each(["memory", "file"] as const)("preserves a warmed replacement during selection (%s)", async (kind) => {
    const gate = barrier();
    const selector: MemorySelector = { async select() {
      await gate.hold();
      return { text: "[m5] [m6] [m7]" };
    } };
    const store = kind === "memory" ? new InMemoryMemoryStore({ selector, embedder })
      : fileStore(await filePath(), { selector, embedder });
    await seed(store);
    const old = (await store.list("workspace"))[0]!;
    const pending = store.search({ ...query, retrieval: { answerTimeSelection: true, gistRescue: true, selectionPool: 8 } });
    let liveEmbedding: number[] | undefined;
    let liveGist: number[] | undefined;
    try {
      await enteredBeforeCompletion(gate, pending);
      expect(await store.delete(old.id)).toBe(true);
      await store.importPortableState({
        records: [{ ...old, content: "ledger newer note", metadata: { gist: "newer gist" } }],
        blocks: [], links: [], operations: []
      });
      await store.search({ ...query, limit: 8, retrieval: { gistRescue: true, answerTimeSelection: false } });
      liveEmbedding = caches(store).embeddingIndex.get(old.id);
      liveGist = caches(store).gistEmbeddingIndex.get(old.id);
      expect(liveEmbedding).toEqual([1, 0]);
      expect(liveGist).toEqual([1, 0]);
    } finally { gate.release(); await pending; }
    expect(caches(store).embeddingIndex.get(old.id)).toBe(liveEmbedding);
    expect(caches(store).gistEmbeddingIndex.get(old.id)).toBe(liveGist);
    const rows = await pending;
    expect(rows).toHaveLength(3);
    expect(rows.every((row) => row.record.id !== old.id)).toBe(true);
    expect(rows.every((row) => row.selection?.removed === 1)).toBe(true);
  });
});

describe("H3: delete continuation cannot evict a later same-id generation", () => {
  it("reconciles at publication and preserves both later vector identities", async () => {
    const store = fileStore(await filePath(), { embedder, selector: null });
    await seed(store);
    const warmQuery: MemoryQuery = { ...query, limit: 8, retrieval: { gistRescue: true, answerTimeSelection: false } };
    await store.search(warmQuery);
    const old = (await store.list("workspace"))[0]!;
    expect(caches(store).embeddingIndex.has(old.id)).toBe(true);
    expect(caches(store).gistEmbeddingIndex.has(old.id)).toBe(true);
    const gate = barrier();
    type FlushOptions = { readonly replaceDocument?: boolean; readonly readFirst?: boolean; readonly signal?: AbortSignal; readonly lockTimeoutMs?: number };
    const internals = store as unknown as { flush(apply: () => void, options?: FlushOptions): Promise<void> };
    const original = internals.flush.bind(store);
    // Pause only the first caller's continuation AFTER real disk publication and lease release.
    // A later write therefore uses the real lock and adoption path, not a manually seeded cache.
    vi.spyOn(internals, "flush").mockImplementationOnce(async (apply, options) => {
      await original(apply, options);
      await gate.hold();
    });
    const pending = store.delete(old.id);
    let liveEmbedding: number[] | undefined;
    let liveGist: number[] | undefined;
    try {
      await enteredBeforeCompletion(gate, pending);
      expect(caches(store).embeddingIndex.has(old.id)).toBe(false);
      expect(caches(store).gistEmbeddingIndex.has(old.id)).toBe(false);
      await store.importPortableState({
        records: [{ ...old, content: "ledger replacement", metadata: { gist: "replacement gist" } }],
        blocks: [], links: [], operations: []
      });
      await store.search(warmQuery);
      liveEmbedding = caches(store).embeddingIndex.get(old.id);
      liveGist = caches(store).gistEmbeddingIndex.get(old.id);
      expect(liveEmbedding).toEqual([1, 0]);
      expect(liveGist).toEqual([1, 0]);
    } finally { gate.release(); await pending; }
    expect(await pending).toBe(true);
    // Inspect before any cleanup search can repair the id-only delayed eviction.
    expect(caches(store).embeddingIndex.get(old.id)).toBe(liveEmbedding);
    expect(caches(store).gistEmbeddingIndex.get(old.id)).toBe(liveGist);
    expect((await store.list("workspace")).find((row) => row.id === old.id)?.content).toBe("ledger replacement");
  });
});

describe("H4: backend selection gating and dev gist publication compose", () => {
  it.each(["absent", "false", "pool-only"] as const)("keeps the plain cut and makes no priced call for %s", async (policy) => {
    const store = new InMemoryMemoryStore({ selector: null, embedder: null });
    await seed(store);
    const records = await store.list("workspace");
    const select = vi.fn<MemorySelector["select"]>(async () => ({ text: "[m5] [m6] [m7]" }));
    const retrieval: MemoryQuery["retrieval"] = policy === "absent" ? undefined
      : policy === "false" ? { answerTimeSelection: false, selectionPool: 8 } : { selectionPool: 8 };
    const request: MemoryQuery = { ...query, ...(retrieval === undefined ? {} : { retrieval }) };
    const expected = searchMemoryRecords(records, request);
    const rows = await searchAdmittedMemory(records, admittedMemoryRecords(records, request), request, { selector: { select } });
    expect(rows).toEqual(expected);
    expect(rows).toHaveLength(3);
    expect(select).not.toHaveBeenCalled();
    expect(rows.every((row) => row.selection === undefined)).toBe(true);
  });

  it("keeps explicit selection opt-in working at the requested pool depth", async () => {
    const store = new InMemoryMemoryStore({ selector: null, embedder: null });
    await seed(store);
    const records = await store.list("workspace");
    const select = vi.fn<MemorySelector["select"]>(async () => ({ text: "[m5] [m6] [m7]" }));
    const request: MemoryQuery = { ...query, retrieval: { answerTimeSelection: true, selectionPool: 8 } };
    const rows = await searchAdmittedMemory(records, admittedMemoryRecords(records, request), request, { selector: { select } });
    expect(select).toHaveBeenCalledTimes(1);
    expect(select.mock.calls[0]![0].candidates).toHaveLength(8);
    expect(rows).toHaveLength(3);
    expect(rows.every((row) => row.selection?.pool === 8)).toBe(true);
  });

  it("publishes pending gist vectors through the dev cache API without enabling selection", async () => {
    const store = new InMemoryMemoryStore({ selector: null, embedder: null });
    await seed(store);
    const records = await store.list("workspace");
    const gistCache = new MemoryGistCache();
    const select = vi.fn<MemorySelector["select"]>(async () => ({ text: "[m5] [m6] [m7]" }));
    const request: MemoryQuery = { ...query, retrieval: { gistRescue: true } };
    const admitted = admittedMemoryRecords(records, request);
    const rows = await searchAdmittedMemory(records, admitted, request, {
      selector: { select }, embedder, gistCache,
      embedding: { queryEmbedding: [1, 0], recordEmbeddings: new Map(records.map((record) => [record.id, [1, 0]])) }
    });
    expect(rows).toHaveLength(3);
    expect(select).not.toHaveBeenCalled();
    expect(gistCache.indexFor(records, admitted).size).toBe(8);
  });
});

// Out-of-band publication deliberately does not create a record-operation witness.
async function publishDocument(file: string, document: unknown) {
  await writeFile(`${file}.next`, `${JSON.stringify(document, null, 2)}\n`, "utf8");
  await rename(`${file}.next`, file);
}

describe("r3 SEC-01: identity reuse compares the complete persisted row", () => {
  it("never returns or redispatches an externally rebound organization row", async () => {
    const file = await filePath();
    const gate = barrier();
    const seen: MemorySelectionRequest[] = [];
    const selector: MemorySelector = { async select(request) {
      seen.push(request);
      if (seen.length === 1) await gate.hold();
      return { text: request.candidates.map((candidate) => `[${candidate.id}]`).join(" ") };
    } };
    const reader = fileStore(file, { selector, embedder: null, lexical: false });
    for (let i = 0; i < 8; i += 1) {
      await reader.put({ scope: "org", orgId: "org-a", content: `ledger org note ${i}`,
        tags: [], importance: 0.5 });
    }
    const ask: MemoryQuery = { scopes: ["org"], orgId: "org-a", text: "ledger", limit: 3,
      retrieval: { answerTimeSelection: true, selectionPool: 8 } };
    const before = await reader.search({ ...ask, limit: 8, retrieval: { answerTimeSelection: false } });
    expect(before).toHaveLength(8);
    const pending = reader.search(ask);
    let victim = "";
    let victimContent = "";
    try {
      await enteredBeforeCompletion(gate, pending);
      expect(seen).toHaveLength(1);
      expect(seen[0]!.candidates).toHaveLength(8);
      victim = seen[0]!.candidates[0]!.ref!;
      victimContent = seen[0]!.candidates[0]!.content;
      const originalContents = await readFile(file, "utf8");
      const document = JSON.parse(originalContents) as { records: MemoryRecord[]; operations: unknown[] };
      const old = document.records.find((record) => record.id === victim)!;
      expect(old.orgId).toBe("org-a");
      const rebound = { ...old, orgId: "org-b-new" };
      expect({ ...rebound, orgId: "org-a" }).toEqual(old);
      const next = { ...document, records: document.records.map((record) => record.id === victim ? rebound : record) };
      // Different serialized size excludes the disclosed same-size/same-mtime stamp collision.
      expect(Buffer.byteLength(`${JSON.stringify(next, null, 2)}\n`)).not.toBe(Buffer.byteLength(originalContents));
      await publishDocument(file, next);
      const published = JSON.parse(await readFile(file, "utf8")) as typeof document;
      expect(published).toEqual(next);
      expect(published.operations).toEqual(document.operations);
    } finally { gate.release(); await pending; }
    const rows = await pending;
    expect(rows).toHaveLength(3);
    expect(rows.some((row) => row.record.id === victim)).toBe(false);
    expect(rows.every((row) => row.record.orgId === "org-a" && row.selection?.removed === 1)).toBe(true);
    rows.forEach((row) => expect(row.record).toBe(before.find((held) => held.record.id === row.record.id)!.record));

    const later = await reader.search(ask);
    expect(seen).toHaveLength(2);
    expect(seen[1]!.candidates).toHaveLength(7);
    expect(seen[1]!.candidates.some((candidate) => candidate.ref === victim || candidate.content === victimContent)).toBe(false);
    expect(later).toHaveLength(3);
    expect(later.some((row) => row.record.id === victim)).toBe(false);
    // Exercise both refresh of the already-held map and a clean load from the valid file.
    const fresh = fileStore(file, { selector: null, embedder: null, lexical: false });
    for (const store of [reader, fresh]) {
      const rebound = await store.search({ ...ask, orgId: "org-b-new", limit: 8,
        retrieval: { answerTimeSelection: false } });
      expect(rebound.map((row) => row.record.id)).toEqual([victim]);
      expect(rebound[0]!.record.orgId).toBe("org-b-new");
      const oldOrg = await store.search({ ...ask, limit: 8, retrieval: { answerTimeSelection: false } });
      expect(oldOrg).toHaveLength(7);
      expect(oldOrg.some((row) => row.record.id === victim)).toBe(false);
    }
  }, 10000);

  it("also adopts additional persisted own fields without replacing unaffected survivors", async () => {
    const file = await filePath();
    const store = fileStore(file, { selector: null, embedder: null });
    await seed(store);
    const held = await store.list("workspace");
    const old = held[0]!;
    const document = JSON.parse(await readFile(file, "utf8")) as { records: MemoryRecord[]; operations: unknown[] };
    const next = { ...document, records: document.records.map((record) => record.id === old.id
      ? { ...record, persistedMarker: { version: 1 } } : record) };
    await publishDocument(file, next);
    expect((JSON.parse(await readFile(file, "utf8")) as typeof document).operations).toEqual(document.operations);
    const refreshed = await store.list("workspace");
    expect(refreshed).toHaveLength(8);
    const changed = refreshed.find((record) => record.id === old.id)!;
    expect(changed).toMatchObject({ persistedMarker: { version: 1 } });
    expect(changed).not.toBe(old);
    for (const survivor of held.slice(1)) {
      expect(refreshed.find((record) => record.id === survivor.id)).toBe(survivor);
    }
  }, 10000);
});

async function beforeImportDeadline(pending: Promise<void>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      pending,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error("import could not complete while the older adoption stamp was held")), 2000);
      })
    ]);
  } finally { if (timer !== undefined) clearTimeout(timer); }
}

describe("r3 COR-01: the post-adoption stamp does not hold the dispatch lease", () => {
  it("allows import before stamp release and keeps the newer stamp and vectors", async () => {
    const store = fileStore(await filePath(), { embedder, selector: null });
    await seed(store);
    const warmQuery: MemoryQuery = { ...query, limit: 8,
      retrieval: { gistRescue: true, answerTimeSelection: false } };
    await store.search(warmQuery);
    const old = (await store.list("workspace"))[0]!;
    expect(caches(store).embeddingIndex.get(old.id)).toEqual([1, 0]);
    expect(caches(store).gistEmbeddingIndex.get(old.id)).toEqual([1, 0]);
    const state = store as unknown as {
      records: Map<string, MemoryRecord>;
      writtenStamp: string | undefined;
      stampForContents(contents: string | undefined): Promise<string | undefined>;
    };
    const original = state.stampForContents.bind(store);
    const gate = barrier();
    let olderStamp: string | undefined;
    vi.spyOn(state, "stampForContents").mockImplementationOnce(async (contents) => {
      olderStamp = await original(contents);
      await gate.hold();
      return olderStamp;
    });
    const pending = store.delete(old.id);
    let importing: Promise<void> | undefined;
    let liveEmbedding: number[] | undefined;
    let liveGist: number[] | undefined;
    let newerStamp: string | undefined;
    try {
      await enteredBeforeCompletion(gate, pending);
      // Real publication and reconciliation must already have happened, before any repair search.
      expect(state.records.has(old.id)).toBe(false);
      expect(caches(store).embeddingIndex.has(old.id)).toBe(false);
      expect(caches(store).gistEmbeddingIndex.has(old.id)).toBe(false);
      importing = store.importPortableState({
        records: [{ ...old, content: "ledger stamp replacement", metadata: { gist: "stamp replacement gist" } }],
        blocks: [], links: [], operations: []
      });
      // r2 owns the lease until gate.release(): this bounded wait fails rather than hanging the suite.
      await beforeImportDeadline(importing);
      expect(state.records.get(old.id)?.content).toBe("ledger stamp replacement");
      expect(caches(store).embeddingIndex.has(old.id)).toBe(false);
      expect(caches(store).gistEmbeddingIndex.has(old.id)).toBe(false);
      await store.search(warmQuery);
      liveEmbedding = caches(store).embeddingIndex.get(old.id);
      liveGist = caches(store).gistEmbeddingIndex.get(old.id);
      expect(liveEmbedding).toEqual([1, 0]);
      expect(liveGist).toEqual([1, 0]);
      newerStamp = state.writtenStamp;
      expect(olderStamp).toBeDefined();
      expect(newerStamp).toBeDefined();
      expect(newerStamp).not.toBe(olderStamp);
    } finally {
      // Even the RED deadline failure releases the old flush, then drains the queued import.
      gate.release();
      await Promise.all([pending, importing]);
    }
    expect(await pending).toBe(true);
    expect(state.writtenStamp).toBe(newerStamp);
    expect(caches(store).embeddingIndex.get(old.id)).toBe(liveEmbedding);
    expect(caches(store).gistEmbeddingIndex.get(old.id)).toBe(liveGist);
    expect(state.records.get(old.id)?.content).toBe("ledger stamp replacement");
  }, 10000);
});

describe("r3b SEC-01/COR-01: a post-lease stamp certifies only this instance's own publication", () => {
  it("re-reads an equal-size external publication made before the paused stamp read", async () => {
    const file = await filePath();
    const store = fileStore(file, { embedder: null, selector: null });
    await seed(store);
    const target = (await store.list("workspace")).find((row) => row.content === "ledger note 0")!;
    expect(target).toBeDefined();
    const state = store as unknown as { stampForContents(contents: string | undefined): Promise<string | undefined> };
    const original = state.stampForContents.bind(store);
    const gate = barrier();
    vi.spyOn(state, "stampForContents").mockImplementationOnce(async (contents) => {
      await gate.hold(); // paused BEFORE the original stat, after publication and lease release
      return original(contents);
    });
    const pending = store.put({ scope: "workspace", workspaceId: "rebase", content: "ledger note extra",
      tags: [], importance: 0.5, metadata: {} });
    try {
      await enteredBeforeCompletion(gate, pending);
      // Another writer publishes different bytes of EXACTLY the same size, at a distinct mtime.
      const published = await readFile(file, "utf8");
      const before = JSON.stringify("ledger note 0");
      expect(published.includes(before)).toBe(true);
      const external = published.replace(before, JSON.stringify("LEDGER NOTE 0"));
      expect(Buffer.byteLength(external, "utf8")).toBe(Buffer.byteLength(published, "utf8"));
      expect(external).not.toBe(published);
      await writeFile(file, external);
      const later = new Date(Date.now() + 5000);
      await utimes(file, later, later);
    } finally { gate.release(); }
    await pending;
    // r3 accepted the unleased stat as this instance's own stamp and skipped the merge (stale read).
    const rows = await store.list("workspace");
    expect(rows.find((row) => row.id === target.id)?.content).toBe("LEDGER NOTE 0");
  }, 10000);

  it("keeps the single-writer fast path: an undisturbed write still records its own stamp", async () => {
    const store = fileStore(await filePath(), { embedder: null, selector: null });
    await seed(store);
    const state = store as unknown as { writtenStamp: string | undefined; fileStamp(): Promise<string | undefined> };
    await store.put({ scope: "workspace", workspaceId: "rebase", content: "ledger note fast path",
      tags: [], importance: 0.5, metadata: {} });
    expect(state.writtenStamp).toBeDefined();
    expect(state.writtenStamp).toBe(await state.fileStamp());
  });
});
