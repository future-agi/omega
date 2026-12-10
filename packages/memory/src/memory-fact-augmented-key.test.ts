import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { MemoryEmbedder, MemoryEmbedding, MemoryEmbeddingKind } from "./embedding.js";
import { explainMemoryRecall } from "./memory-explain.js";
import { FileMemoryStore, InMemoryMemoryStore, searchAdmittedMemory, type MemoryStore } from "./stores/memory.js";
import type { MemoryQuery, MemoryRecord, MemoryRetrievalPolicy, MemorySearchResult } from "./types.js";

// retrieval.factAugmentedKey: a verified conversation fact's text joins its source record's embedding key for one
// search. Deterministic embedder and records; not provider evidence.

const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });

// Synonym groups share a dimension, so a query word can reach a record through a different word.
const GROUPS = [["kiln", "furnace"], ["glaze", "enamel"], ["pottery"], ["morning"], ["harbor"], ["ledger"]];
function vectorOf(text: string): number[] {
  const words = text.toLowerCase().match(/[a-z]+/g) ?? [];
  const values = GROUPS.map((group) => words.filter((word) => group.includes(word)).length);
  values.push(0.2);
  const norm = Math.hypot(...values);
  return values.map((value) => value / norm);
}
interface Batch { readonly kind: MemoryEmbeddingKind | undefined; readonly texts: readonly string[] }
function embedder(): MemoryEmbedder & { readonly batches: Batch[]; readonly singles: string[] } {
  const batches: Batch[] = [], singles: string[] = [];
  return {
    batches, singles, id: "fact-key-test",
    embed: (text: string) => { singles.push(text); return vectorOf(text); },
    embedMany: async (texts: readonly string[], kind?: MemoryEmbeddingKind): Promise<readonly MemoryEmbedding[]> => {
      batches.push({ kind, texts: [...texts] });
      return texts.map((text) => ({ vector: vectorOf(text) }));
    }
  };
}

type Draft = Omit<MemoryRecord, "id" | "createdAt" | "updatedAt">;
const ids = (rows: readonly MemorySearchResult[]) => rows.map((row) => row.record.id);
function turn(content: string, turnIndex: number): Draft {
  return { scope: "workspace", workspaceId: "w", kind: "episodic", content, tags: [], importance: 0,
    metadata: { source: { version: "conversation-raw/v1", conversationId: "c", sessionId: "s", turnId: `t${turnIndex}`, turnIndex,
      speaker: "Ada", role: "user", coordinateSystem: "stored-record", originalSpan: { start: 0, end: content.length } } } };
}
function fact(content: string, source: MemoryRecord, quote: string = source.content): Draft {
  return { scope: "workspace", workspaceId: "w", kind: "semantic", content, tags: [], importance: 0,
    metadata: { fact: { version: "conversation-fact/v1", subjectId: "person:ada", assertionStatus: "asserted",
      sourceRecordIds: [source.id], sourceTurnIds: [],
      sourceSpans: [{ recordId: source.id, turnId: "t", start: 0, end: source.content.length, quote, coordinateSystem: "stored-record" }] } } };
}
function note(content: string): Draft {
  return { scope: "workspace", workspaceId: "w", kind: "episodic", content, tags: [], importance: 0 };
}
const BASE: MemoryRetrievalPolicy = { strategy: "off", mode: "keyword" };
const ON: MemoryRetrievalPolicy = { factAugmentedKey: true };
function query(retrieval: MemoryRetrievalPolicy = {}, text = "kiln glaze", limit = 10): MemoryQuery {
  return { text, scopes: ["workspace"], workspaceId: "w", limit, now: "2026-01-01T00:00:00Z", retrieval: { ...BASE, ...retrieval } };
}
const FACT_TEXT = "Ada used kiln glaze for pottery.";
const SOURCE_TEXT = "I spent the morning with Ada.";
const DISTRACTOR_TEXT = "Furnace harbor ledger.";

for (const backend of ["memory", "file"] as const) {
  async function store(emb: MemoryEmbedder): Promise<MemoryStore> {
    const options = { embedder: emb, embeddingWeight: 0.25, lexical: false, graph: false } as const;
    if (backend === "memory") return new InMemoryMemoryStore(options);
    const dir = await mkdtemp(path.join(tmpdir(), "memory-fact-key-"));
    dirs.push(dir);
    return new FileMemoryStore(path.join(dir, "records.json"), options);
  }
  async function seeded(s: MemoryStore) {
    const distractor = await s.put(note(DISTRACTOR_TEXT));
    const source = await s.put(turn(SOURCE_TEXT, 1));
    const verified = await s.put(fact(FACT_TEXT, source));
    return { distractor, source, verified };
  }

  describe(`${backend}: retrieval.factAugmentedKey`, () => {
    it("FACT_KEY_LIFTS_VERIFIED_SOURCE", async () => {
      const s = await store(embedder());
      const { distractor, source, verified } = await seeded(s);
      const absent = await s.search(query());
      expect(ids(absent)).toEqual([verified.id, distractor.id, source.id]);
      const lifted = await s.search(query(ON));
      expect(ids(lifted)).toEqual([verified.id, source.id, distractor.id]);
      for (const row of lifted) {
        const original = absent.find((entry) => entry.record.id === row.record.id)!;
        expect(row.record).toEqual(original.record);
        expect(row.score).toBe(original.score);
        expect(row.signals).toEqual(original.signals);
      }
    });

    it("FACT_KEY_IGNORES_UNVERIFIED_FACTS", async () => {
      const s = await store(embedder());
      const { distractor, source } = await seeded(s);
      const other = await s.put(turn("I spent the morning with Bo.", 2));
      const stale = await s.put(fact(FACT_TEXT, other, "I spent the evening with Bo."));
      const rows = ids(await s.search(query(ON)));
      expect(rows.indexOf(source.id)).toBeLessThan(rows.indexOf(distractor.id));
      expect(rows.indexOf(distractor.id)).toBeLessThan(rows.indexOf(other.id));
      expect(rows).toContain(stale.id);
    });

    it("FACT_KEY_EMBEDS_ADMITTED_ONLY", async () => {
      const emb = embedder();
      const s = await store(emb);
      const { source } = await seeded(s);
      const other = await s.put(turn("I spent the morning with Bo.", 2));
      await s.put(fact(FACT_TEXT, other, "I spent the evening with Bo."));
      await s.search(query()); // warm the verbatim vectors
      emb.batches.length = 0;
      await s.search(query(ON));
      const documents = emb.batches.filter((batch) => batch.kind === "document");
      expect(documents).toHaveLength(1);
      expect(documents[0]!.texts).toEqual([`${source.content}\n${FACT_TEXT}`]);
    });

    it("FACT_KEY_DISABLES_FACT_SOURCE_FUSION", async () => {
      const s = await store(embedder());
      const { verified } = await seeded(s);
      const fused = await s.search(query({ factSourceFusion: true }));
      expect(ids(fused)).not.toContain(verified.id);
      const both = await s.search(query({ factSourceFusion: true, ...ON }));
      expect(ids(both)).toContain(verified.id);
      expect(both.some((row) => row.signals?.["factSourceFusion"] !== undefined)).toBe(false);
    });
  });
}

describe("factAugmentedKey: remaining paths", () => {
  it("FACT_KEY_ALL_STORE_PATHS: searchAdmittedMemory lifts the verified source", async () => {
    const emb = embedder();
    const s = new InMemoryMemoryStore({ embedder: emb, embeddingWeight: 0.25, lexical: false, graph: false });
    const distractor = await s.put(note(DISTRACTOR_TEXT));
    const source = await s.put(turn(SOURCE_TEXT, 1));
    const verified = await s.put(fact(FACT_TEXT, source));
    const records = [distractor, source, verified];
    const embedding = { queryEmbedding: vectorOf("kiln glaze"), weight: 0.25, recordEmbeddings: new Map(records.map((r) => [r.id, vectorOf(r.content)])) };
    const run = (retrieval: MemoryRetrievalPolicy) => searchAdmittedMemory(records, records, query(retrieval), { embedding, embedder: emb });
    expect(ids(await run({}))).toEqual([verified.id, distractor.id, source.id]);
    expect(ids(await run(ON))).toEqual([verified.id, source.id, distractor.id]);
  });

  it("FACT_KEY_PLANNER_IDENTICAL: a strategy plan never reads the option", async () => {
    const s = new InMemoryMemoryStore({ embedder: embedder(), embeddingWeight: 0.25, lexical: false, graph: false });
    await s.put(note(DISTRACTOR_TEXT));
    const source = await s.put(turn(SOURCE_TEXT, 1));
    await s.put(fact(FACT_TEXT, source));
    for (const strategy of ["auto", "focused"] as const) {
      const getter = vi.fn(() => { throw new Error("opt-in accessor invoked"); });
      const absent = { strategy, mode: "keyword" } as MemoryRetrievalPolicy;
      const accessor = Object.defineProperty({ ...absent }, "factAugmentedKey", { enumerable: true, get: getter }) as MemoryRetrievalPolicy;
      const expected = await s.search({ ...query(), retrieval: absent });
      const rows = await s.search({ ...query(), retrieval: accessor });
      expect(JSON.stringify(rows)).toBe(JSON.stringify(expected));
      // The explanation echoes the caller's query object, so compare everything else.
      const explain = async (retrieval: MemoryRetrievalPolicy) =>
        JSON.stringify({ ...(await explainMemoryRecall(s, { ...query(), retrieval })), query: undefined, explainedAt: undefined });
      expect(await explain(accessor)).toBe(await explain(absent));
      expect(getter).not.toHaveBeenCalled();
    }
  });

  it("FACT_KEY_OFF_IDENTICAL: only an own data true enables it", async () => {
    const emb = embedder();
    const s = new InMemoryMemoryStore({ embedder: emb, embeddingWeight: 0.25, lexical: false, graph: false });
    await s.put(note(DISTRACTOR_TEXT));
    const source = await s.put(turn(SOURCE_TEXT, 1));
    await s.put(fact(FACT_TEXT, source));
    const absent = await s.search(query());
    await s.search(query());
    emb.batches.length = 0;
    const getter = vi.fn(() => { throw new Error("opt-in accessor invoked"); });
    const policies = [
      { ...BASE, factAugmentedKey: false }, { ...BASE, factAugmentedKey: "true" }, { ...BASE, factAugmentedKey: undefined },
      Object.assign(Object.create({ factAugmentedKey: true }), BASE),
      Object.defineProperty({ ...BASE }, "factAugmentedKey", { enumerable: true, get: getter })
    ] as unknown as MemoryRetrievalPolicy[];
    for (const policy of policies) {
      const rows = await s.search({ ...query(), retrieval: policy });
      expect(JSON.stringify(rows)).toBe(JSON.stringify(absent));
    }
    expect(getter).not.toHaveBeenCalled();
    expect(emb.batches.filter((batch) => batch.kind === "document")).toEqual([]);
  });

  it("FACT_KEY_GUARDS: a configuration the gist blend refuses equals the flag off", async () => {
    const s = new InMemoryMemoryStore({ embedder: embedder(), embeddingWeight: 0.25, lexical: false, graph: false });
    await s.put(note(DISTRACTOR_TEXT));
    const source = await s.put(turn(SOURCE_TEXT, 1));
    await s.put(fact(FACT_TEXT, source));
    const configs: MemoryRetrievalPolicy[] = [
      { mode: "exact" }, { gistRescue: true }, { legInterleave: true }, { replyPromotion: true },
      { lexicalAssociation: true }, { joinCompletion: true }, { answerFromRecalledEvidence: true },
      { boundedQueryVariants: "fast" }, { gistBlend: true }
    ];
    for (const config of configs) {
      const off = await s.search(query(config));
      const on = await s.search(query({ ...config, ...ON }));
      expect(JSON.stringify(on), JSON.stringify(config)).toBe(JSON.stringify(off));
    }
  });
});
