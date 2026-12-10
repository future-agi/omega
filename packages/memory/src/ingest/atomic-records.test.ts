import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  ATOMIC_RECORD_VERSION,
  FileMemoryStore,
  InMemoryMemoryStore,
  MEMORY_INGEST_SEQ_METADATA_KEY,
  compareMemoryRecordTie,
  compareMemoryTie,
  explainMemoryRecall,
  ingestAtomicChunk,
  ingestMemoryDocument,
  maxRecordIngestSeq,
  planMemoryRetrieval,
  recordIngestSeq,
  splitAtomicStatements,
  withIngestSeq,
  type MemoryQuery,
  type MemoryRecord,
  type MemoryRetrievalPolicy,
  type MemoryStoreEmbeddingOptions,
  type MemoryTieRecord
} from "../index.js";

const dirs: string[] = [];
afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function tempFile(name: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-atomic-seq-"));
  dirs.push(dir);
  return path.join(dir, name);
}

describe("splitAtomicStatements", () => {
  it("splits newline lists, bullets and multi-sentence prose with exact UTF-16 offsets", () => {
    const text = [
      "- The headquarters of Kestrel Observatory is located in Oren.",
      "- The director of Kestrel Observatory is Dax.",
      "1. Dr. Halcyon moved to Brava. 2. Prof. Taro works at Seln."
    ].join("\n");
    const spans = splitAtomicStatements(text);
    expect(spans.map((s) => s.text)).toEqual([
      "- The headquarters of Kestrel Observatory is located in Oren.",
      "- The director of Kestrel Observatory is Dax.",
      "1. Dr. Halcyon moved to Brava.",
      "2. Prof. Taro works at Seln."
    ]);
    for (const [index, span] of spans.entries()) {
      expect(span.statementIndex).toBe(index);
      expect(text.slice(span.charStart, span.charEnd)).toBe(span.text);
    }
  });

  it("splits cleanly after years, numbers, acronyms and sentence-final labels while keeping initials and abbreviations intact", () => {
    const text = [
      "Meridian Archive opened in 2021. Solari Relay opened in 2024.",
      "Nessa joined IBM. Jorik joined BBC.",
      "The shipment cost $500. The next fee was $600.",
      "He visited the U.S.A. She visited France.",
      "Group A. The director is Perrin. Corin F. Talis spoke in Oren."
    ].join("\n");
    const spans = splitAtomicStatements(text);
    expect(spans.map((s) => s.text)).toEqual([
      "Meridian Archive opened in 2021.",
      "Solari Relay opened in 2024.",
      "Nessa joined IBM.",
      "Jorik joined BBC.",
      "The shipment cost $500.",
      "The next fee was $600.",
      "He visited the U.S.A.",
      "She visited France.",
      "Group A.",
      "The director is Perrin.",
      "Corin F. Talis spoke in Oren."
    ]);
    for (const span of spans) {
      expect(text.slice(span.charStart, span.charEnd)).toBe(span.text);
    }
  });

  it("joins soft-wrapped prose continuations but keeps key-value lines separate", () => {
    const wrapped = "Vaelor Foundry relocated its main\nworkshop to Port Lumen.";
    expect(splitAtomicStatements(wrapped).map((s) => s.text)).toEqual([
      "Vaelor Foundry relocated its main\nworkshop to Port Lumen."
    ]);

    const kv = "headquarters: Oren\ndirector: Brava\ncurrency: Kova";
    expect(splitAtomicStatements(kv).map((s) => s.text)).toEqual([
      "headquarters: Oren",
      "director: Brava",
      "currency: Kova"
    ]);
  });

  it("respects minChars, maxStatements and empty inputs", () => {
    expect(splitAtomicStatements("")).toEqual([]);
    expect(splitAtomicStatements("   \n\t ")).toEqual([]);
    const spans = splitAtomicStatements("Hi.\nA longer statement here.\nAnother longer statement here.", {
      minChars: 5,
      maxStatements: 1
    });
    expect(spans.map((s) => s.text)).toEqual(["A longer statement here."]);
  });
});

describe("ingestAtomicChunk and ingestMemoryDocument atomicRecords opt-in", () => {
  it("persists one record per statement linked to sourceChunkId without merging near-duplicate conflicting facts", async () => {
    const store = new InMemoryMemoryStore({ embedder: null, selector: null, ingestSeq: true });
    const chunkText = [
      "The headquarters of Vaelor Observatory is located in Oren.",
      "The headquarters of Vaelor Observatory is located in Brava.",
      "The headquarters of Vaelor Observatory is located in Seln."
    ].join("\n");
    const result = await ingestAtomicChunk(
      store,
      { scope: "user", ownerId: "u1", kind: "semantic", content: chunkText, tags: ["fact"], importance: 0.6 },
      { sourceChunkId: "chunk-alpha" }
    );
    expect(result.sourceChunkId).toBe("chunk-alpha");
    expect(result.statementCount).toBe(3);
    expect(result.records).toHaveLength(3);
    expect(result.records.map((r) => recordIngestSeq(r))).toEqual([1, 2, 3]);
    expect(result.records.map((r) => r.content)).toEqual([
      "The headquarters of Vaelor Observatory is located in Oren.",
      "The headquarters of Vaelor Observatory is located in Brava.",
      "The headquarters of Vaelor Observatory is located in Seln."
    ]);
    for (const [index, record] of result.records.entries()) {
      expect(record.metadata?.atomic).toMatchObject({
        version: ATOMIC_RECORD_VERSION,
        sourceChunkId: "chunk-alpha",
        statementIndex: index,
        statementCount: 3
      });
    }
    const stored = await store.list("user", { identity: { ownerId: "u1" } });
    expect(stored).toHaveLength(3);
  });

  it("ingestMemoryDocument keeps one record per chunk by default and splits only on own data atomicRecords: true", async () => {
    const text = "Vaelor Observatory is in Oren. Vaelor Observatory moved to Brava. Vaelor Observatory moved to Seln.";
    const doc = {
      id: "doc-atomic",
      text,
      binding: { scope: "workspace" as const, workspaceId: "ws-1" },
      provenance: { sourceUri: "doc://notes/atomic", channel: "api", actor: "fixture-writer" }
    };

    const defaultStore = new InMemoryMemoryStore({ embedder: null, selector: null });
    const defaultReceipt = await ingestMemoryDocument(doc, { store: defaultStore });
    expect(defaultReceipt.recordIds).toHaveLength(1);

    // Inherited or accessor atomicRecords stays off without invoking getters.
    const getter = vi.fn(() => { throw new Error("atomicRecords getter ran"); });
    const accessorOpts = Object.defineProperty({ store: new InMemoryMemoryStore({ embedder: null, selector: null }) }, "atomicRecords", {
      enumerable: true,
      get: getter
    });
    const accessorReceipt = await ingestMemoryDocument(doc, accessorOpts as never);
    expect(accessorReceipt.recordIds).toHaveLength(1);
    expect(getter).not.toHaveBeenCalled();

    const inheritedOpts = Object.assign(Object.create({ atomicRecords: true }), {
      store: new InMemoryMemoryStore({ embedder: null, selector: null })
    });
    const inheritedReceipt = await ingestMemoryDocument(doc, inheritedOpts);
    expect(inheritedReceipt.recordIds).toHaveLength(1);

    // Own data true splits into 3 atomic records linked to source chunk id.
    const atomicStore = new InMemoryMemoryStore({ embedder: null, selector: null, ingestSeq: true });
    const atomicReceipt = await ingestMemoryDocument(doc, { store: atomicStore, atomicRecords: true });
    expect(atomicReceipt.recordIds).toHaveLength(3);
    const records = await atomicStore.list("workspace", { identity: { workspaceId: "ws-1" } });
    expect(records.map((r) => r.content)).toEqual([
      "Vaelor Observatory is in Oren.",
      "Vaelor Observatory moved to Brava.",
      "Vaelor Observatory moved to Seln."
    ]);
    expect(records.map((r) => recordIngestSeq(r))).toEqual([1, 2, 3]);
    expect(records.every((r) => (r.metadata?.atomic as Record<string, unknown>)?.version === ATOMIC_RECORD_VERSION)).toBe(true);
  });
});

describe("monotonic ingestSeq stamping on InMemoryMemoryStore and FileMemoryStore", () => {
  it("stamps monotonic 1-based metadata.ingestSeq only when own data ingestSeq: true is set", async () => {
    const off = new InMemoryMemoryStore({ embedder: null, selector: null });
    const rOff = await off.put({ scope: "user", ownerId: "u1", content: "Plain fact.", tags: [], importance: 0.5 });
    expect(recordIngestSeq(rOff)).toBeUndefined();
    expect(rOff.metadata).toBeUndefined();

    const getter = vi.fn(() => { throw new Error("ingestSeq getter ran"); });
    const optsAccessor = Object.defineProperty({ embedder: null, selector: null }, "ingestSeq", { enumerable: true, get: getter });
    const storeAcc = new InMemoryMemoryStore(optsAccessor as MemoryStoreEmbeddingOptions);
    const rAcc = await storeAcc.put({ scope: "user", ownerId: "u1", content: "Getter fact.", tags: [], importance: 0.5 });
    expect(recordIngestSeq(rAcc)).toBeUndefined();
    expect(getter).not.toHaveBeenCalled();

    const optsInherited = Object.assign(Object.create({ ingestSeq: true }), { embedder: null, selector: null });
    const storeInh = new InMemoryMemoryStore(optsInherited as MemoryStoreEmbeddingOptions);
    const rInh = await storeInh.put({ scope: "user", ownerId: "u1", content: "Inherited fact.", tags: [], importance: 0.5 });
    expect(recordIngestSeq(rInh)).toBeUndefined();

    const on = new InMemoryMemoryStore({ embedder: null, selector: null, ingestSeq: true });
    const first = await on.put({ scope: "user", ownerId: "u1", content: "First.", tags: [], importance: 0.5 });
    const second = await on.put({ scope: "user", ownerId: "u1", content: "Second.", tags: [], importance: 0.5 });
    expect(recordIngestSeq(first)).toBe(1);
    expect(recordIngestSeq(second)).toBe(2);
    expect(first.metadata?.[MEMORY_INGEST_SEQ_METADATA_KEY]).toBe(1);
    expect(maxRecordIngestSeq([first, second])).toBe(2);
    expect(recordIngestSeq(withIngestSeq(first, 99))).toBe(1);
  });

  it("stays monotonic across FileMemoryStore reloads and snapshot restores", async () => {
    const filePath = await tempFile("seq-store.json");
    const store1 = new FileMemoryStore(filePath, { embedder: null, selector: null, encryption: false, ingestSeq: true });
    const a = await store1.put({ scope: "user", ownerId: "u1", content: "State A.", tags: [], importance: 0.5 });
    const b = await store1.put({ scope: "user", ownerId: "u1", content: "State B.", tags: [], importance: 0.5 });
    expect([recordIngestSeq(a), recordIngestSeq(b)]).toEqual([1, 2]);

    const store2 = new FileMemoryStore(filePath, { embedder: null, selector: null, encryption: false, ingestSeq: true });
    const c = await store2.put({ scope: "user", ownerId: "u1", content: "State C.", tags: [], importance: 0.5 });
    expect(recordIngestSeq(c)).toBe(3);

    const bundle = await store2.exportSnapshot();
    const restored = new InMemoryMemoryStore({ embedder: null, selector: null, ingestSeq: true });
    await restored.restoreSnapshot(bundle, { allowFingerprintMismatch: true });
    const d = await restored.put({ scope: "user", ownerId: "u1", content: "State D.", tags: [], importance: 0.5 });
    expect(recordIngestSeq(d)).toBe(4);
  });
});

describe("ingestSeqTieBreak ranking, total order, recall-pool, explain and planner", () => {
  it("breaks same-day score ties newest-first when opted in, and keeps content-hash order when off", () => {
    const ts = "2026-11-30T10:00:00.000Z";
    const mk = (id: string, content: string, seq?: number, updatedAt = ts, metadata?: MemoryRecord["metadata"]): MemoryTieRecord => ({
      id, content, scope: "user", tags: [], createdAt: updatedAt, updatedAt,
      metadata: { ...(metadata ?? {}), ...(seq === undefined ? {} : { ingestSeq: seq }) }
    });

    const older = mk("mem-1", "The capital of Aurelia is Oren.", 1);
    const newer = mk("mem-2", "The capital of Aurelia is Seln.", 2);
    expect(compareMemoryRecordTie(older, newer, { ingestSeq: true })).toBeGreaterThan(0);
    expect(compareMemoryRecordTie(newer, older, { ingestSeq: true })).toBeLessThan(0);
    expect(compareMemoryTie({ score: 5, record: newer }, { score: 5, record: older }, { ingestSeq: true })).toBeLessThan(0);

    // Stated event time still beats ingestSeq.
    const datedOlderWrite = mk("mem-3", "A", 1, ts, { source: { timestamp: "2026-11-29T00:00:00.000Z" } });
    const datedNewerWrite = mk("mem-4", "B", 2, ts, { source: { timestamp: "2026-11-20T00:00:00.000Z" } });
    expect(compareMemoryRecordTie(datedOlderWrite, datedNewerWrite, { ingestSeq: true })).toBeLessThan(0);

    // Total order (antisymmetry + transitivity) across a mixed block.
    const block: MemoryTieRecord[] = [
      mk("1", "a", 1, "2026-11-29T00:00:00.000Z"),
      mk("2", "b", 2, "2026-11-30T00:00:00.000Z"),
      mk("3", "c", undefined, "2026-11-30T00:00:00.000Z"),
      mk("4", "d", 5, "2026-11-30T00:00:00.000Z"),
      mk("5", "e", 3, undefined),
      mk("6", "f", 1, "2026-11-30T00:00:00.000Z", { source: { timestamp: "2026-11-28T00:00:00.000Z" } }),
      mk("7", "g", undefined, undefined)
    ];
    for (const x of block) {
      for (const y of block) {
        expect(Math.sign(compareMemoryRecordTie(x, y, { ingestSeq: true })) + Math.sign(compareMemoryRecordTie(y, x, { ingestSeq: true }))).toBe(0);
      }
    }
    for (const x of block) {
      for (const y of block) {
        for (const z of block) {
          if (compareMemoryRecordTie(x, y, { ingestSeq: true }) <= 0 && compareMemoryRecordTie(y, z, { ingestSeq: true }) <= 0) {
            expect(compareMemoryRecordTie(x, z, { ingestSeq: true })).toBeLessThanOrEqual(0);
          }
        }
      }
    }
  });

  it("ranks the newest same-day conflicting atomic update first in keyword, hybrid, BM25, graph and RRF, and keeps explain/planner consistent", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-30T12:00:00.000Z"));

    const store = new InMemoryMemoryStore({ embedder: null, selector: null, lexical: true, graph: true, ingestSeq: true });
    // Put several same-length conflicting statements on the exact same instant so score ties are guaranteed.
    const updates = [
      "The director of Vaelor Observatory is Oren.",
      "The director of Vaelor Observatory is Dren.",
      "The director of Vaelor Observatory is Kova.",
      "The director of Vaelor Observatory is Seln.",
      "The director of Vaelor Observatory is Vela."
    ];
    const records: MemoryRecord[] = [];
    for (const content of updates) {
      records.push(await store.put({ scope: "user", ownerId: "u1", content, tags: [], importance: 0.5 }));
    }
    const expectedNewestFirst = [...records].reverse().map((r) => r.id);

    for (const base of [
      { mode: "keyword" as const },
      { mode: "hybrid" as const, termSpecificity: true },
      { mode: "hybrid" as const, termSpecificity: true, rankFusion: "rrf" as const }
    ]) {
      const qOn: MemoryQuery = {
        text: "Who is the director of Vaelor Observatory?",
        scopes: ["user"],
        ownerId: "u1",
        limit: 5,
        retrieval: { ...base, ingestSeqTieBreak: true }
      };
      const hitsOn = await store.search(qOn);
      expect(hitsOn.map((h) => h.record.id)).toEqual(expectedNewestFirst);

      // Non-enumerable own data true works in both search and explainMemoryRecall.
      const hiddenRetrieval = Object.defineProperty({ ...base }, "ingestSeqTieBreak", {
        value: true,
        enumerable: false,
        configurable: true
      }) as MemoryRetrievalPolicy;
      const hiddenHits = await store.search({ ...qOn, retrieval: hiddenRetrieval });
      expect(hiddenHits.map((h) => h.record.id)).toEqual(expectedNewestFirst);
      const explained = await explainMemoryRecall(store, { ...qOn, retrieval: hiddenRetrieval });
      expect(explained.surfaced.map((row) => row.recordId)).toEqual(expectedNewestFirst);
    }

    // Throwing accessor on ingestSeqTieBreak is not invoked by search, explain, or planner.
    const getter = vi.fn(() => { throw new Error("ingestSeqTieBreak getter ran"); });
    const retrievalAcc = Object.defineProperty({ mode: "keyword" }, "ingestSeqTieBreak", {
      enumerable: true,
      get: getter
    }) as MemoryRetrievalPolicy;
    const baseQuery: MemoryQuery = {
      text: "Who is the director of Vaelor Observatory?",
      scopes: ["user"],
      ownerId: "u1",
      limit: 5,
      retrieval: { mode: "keyword" }
    };
    const offIds = (await store.search(baseQuery)).map((h) => h.record.id);
    const accIds = (await store.search({ ...baseQuery, retrieval: retrievalAcc })).map((h) => h.record.id);
    expect(accIds).toEqual(offIds);
    await explainMemoryRecall(store, { ...baseQuery, retrieval: retrievalAcc });
    planMemoryRetrieval(baseQuery.text, retrievalAcc, "auto");
    expect(getter).not.toHaveBeenCalled();
  });

  it("applies ingestSeqTieBreak inside the bounded recall pool when admitted records exceed recallCandidateLimit", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-30T12:00:00.000Z"));

    const store = new InMemoryMemoryStore({ embedder: null, selector: null, ingestSeq: true, recallCandidateLimit: 5 });
    const records: MemoryRecord[] = [];
    for (let i = 0; i < 12; i += 1) {
      records.push(await store.put({
        scope: "user",
        ownerId: "u1",
        content: `The director of Solari Foundry is Candidate${String(i).padStart(2, "0")}.`,
        tags: [],
        importance: 0.5
      }));
    }
    const hits = await store.search({
      text: "Who is the director of Solari Foundry?",
      scopes: ["user"],
      ownerId: "u1",
      limit: 3,
      retrieval: { mode: "keyword", ingestSeqTieBreak: true }
    });
    expect(hits.map((h) => h.record.id)).toEqual([records[11]!.id, records[10]!.id, records[9]!.id]);
  });
});
