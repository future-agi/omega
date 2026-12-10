import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildConversationFactValidity, conversationFactValidityJson } from "./extract/conversation-facts.js";
import { explainMemoryRecall } from "./memory-explain.js";
import { FileMemoryStore, InMemoryMemoryStore, type MemoryStore } from "./stores/memory.js";
import { planMemoryQueryVariants } from "./strategy/query-variants.js";
import type { MemoryQuery, MemoryRecord, MemoryRetrievalPolicy, MemorySearchResult } from "./types.js";

// Default-shaped recall (the store query the runtime profile builds) with retrieval.factSourceFusion true: the fold
// runs late, after demotion, support linking and the validity preference, so the fusion credit survives them.
// Evidence class: deterministic synthetic fixtures; no model call and no benchmark data.

const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });
const ids = (rows: readonly MemorySearchResult[]) => rows.map((row) => row.record.id);

function turn(content: string, turnIndex: number, extra: Partial<MemoryRecord> = {}): Omit<MemoryRecord, "id" | "createdAt" | "updatedAt"> {
  return { scope: "workspace", workspaceId: "w", kind: "episodic", content, tags: [], importance: 0, ...extra,
    metadata: { source: { conversationId: "conversation", sessionId: "source-a", turnIndex, turnId: `source-a-${turnIndex}`,
      speaker: "Ada", timestamp: "2023-10-04T12:00:00Z" }, ...(extra.metadata ?? {}) } };
}
function fact(content: string, sourceRecordIds: string[], extra: Partial<MemoryRecord> = {}): Omit<MemoryRecord, "id" | "createdAt" | "updatedAt"> {
  return { scope: "workspace", workspaceId: "w", kind: "semantic", content, tags: [], importance: 0, ...extra,
    metadata: { fact: { version: "conversation-fact/v1", subjectId: "person:ada", assertionStatus: "asserted",
      sourceRecordIds, sourceTurnIds: [], sourceSpans: [] }, ...(extra.metadata ?? {}) } };
}
const BASE_POLICY: MemoryRetrievalPolicy = { strategy: "off", mode: "keyword" };
/** The store query of the runtime default profile (contexts.ts RUNTIME_DEFAULT_RECALL), limit 10. */
const DEFAULT_SHAPED = {
  mode: "hybrid", answerFromRecalledEvidence: true, gistRescue: true, preferenceIntent: true, predicatePairRecall: true,
  eventRangeExecute: true, termSpecificity: true, rankResolution: true, joinCompletion: true, replyPromotion: true,
  replyQueryGate: true, lexicalAssociation: true, legInterleave: true, contextKeys: true, gistBlend: true,
  factSourceFusion: true, factAugmentedKey: true, gistMargin: true, selectionNoPad: true, queryCenteredWindow: true,
  recencyFromValidTime: true, supersessionDemotion: true, supersessionOrder: true,
  boundedQueryVariants: "fast", turnNeighbours: 1, rankFusion: "rrf", episodicContext: false,
  conversationFactValidity: "auto", selectionRerank: "off", includeDiagnostics: false, answerTimeSelection: false, strategy: "auto"
} as MemoryRetrievalPolicy;
const TEXT = "museum pottery workshop";
function query(retrieval: MemoryRetrievalPolicy, text = TEXT, limit = 10, extra: Partial<MemoryQuery> = {}): MemoryQuery {
  return { text, scopes: ["workspace"], workspaceId: "w", limit, now: "2026-01-01T00:00:00Z", retrieval, ...extra };
}


const sourceOf = (turnIndex: number, timestamp = "2023-10-04T12:00:00Z") => ({ conversationId: "conversation", sessionId: "source-a", turnIndex, turnId: `source-a-${turnIndex}`, speaker: "Ada", timestamp });
function validFact(content: string, sources: MemoryRecord[], object: string, close?: { validTo: string; supersededBy: string }): Omit<MemoryRecord, "id" | "createdAt" | "updatedAt"> {
  const last = sources.at(-1)!.metadata!["source"] as { turnIndex: number; timestamp: string };
  const src = sourceOf(last.turnIndex, last.timestamp);
  const body: Record<string, unknown> = { version: "conversation-fact/v1", subjectId: JSON.stringify(["conversation", "participant", "ada"]), subject: "Ada",
    relation: "state:hobby", object, event: false, negated: false, assertionStatus: "asserted", participants: [{ id: "ada", name: "Ada" }],
    sourceRecordIds: sources.map((record) => record.id), sourceTurnIds: [], sourceSpans: [] };
  const validity = buildConversationFactValidity("semantic", body, src)!;
  const closed = close === undefined ? validity : { ...validity, validTo: close.validTo, supersededBy: close.supersededBy, closureReason: "update" as const };
  return { ...fact(content, sources.map((record) => record.id)), metadata: { source: src, fact: { ...body, validity: conversationFactValidityJson(closed) } } };
}

for (const backend of ["memory", "file"] as const) {
  describe(`${backend}: factSourceFusion at the cut`, () => {
    const options = { embedder: null, lexical: false, graph: false } as const;
    async function store(): Promise<MemoryStore> {
      if (backend === "memory") return new InMemoryMemoryStore(options);
      const dir = await mkdtemp(path.join(tmpdir(), "memory-fact-source-fusion-cut-"));
      dirs.push(dir);
      return new FileMemoryStore(path.join(dir, "records.json"), options);
    }

    it("a fact with two sources stays a row when only the source without its value is present", async () => {
      const s = await store();
      const t: MemoryRecord[] = [];
      const lines = ["We talked about travel.", "I like quiet weekends.", "my sister Maya visited", "Dinner was good.", "Work was busy.", "she just moved to Lisbon", "Weather was fine."];
      for (const [i, line] of lines.entries()) t.push(await s.put(turn(line, i + 1)));
      const maya = await s.put(validFact("Ada's sister Maya moved to Lisbon", [t[2]!, t[5]!], "Lisbon"));
      const rows = await s.search(query(DEFAULT_SHAPED, "Where does Maya live now?", 10));
      expect(ids(rows)).toContain(t[2]!.id);
      expect(ids(rows)).not.toContain(t[5]!.id);
      expect(ids(rows)).toContain(maya.id);
    });

    it("a fact with two sources folds into the source that carries its value", async () => {
      const s = await store();
      const a = await s.put(turn("my sister Maya visited", 3));
      const b = await s.put(turn("Maya just moved to Lisbon", 6));
      const maya = await s.put(validFact("Ada's sister Maya moved to Lisbon", [a, b], "Lisbon"));
      const rows = await s.search(query(DEFAULT_SHAPED, "Where does Maya live now?", 10));
      expect(ids(rows)).not.toContain(maya.id);
      expect(rows.find((row) => row.record.id === b.id)?.signals?.factSourceFusion).toEqual({ factIds: [maya.id] });
    });

    it("limit 2: the rank-1 fact or its source survives the cut when other facts credit sources above it", async () => {
      const s = await store();
      const text = "museum pottery workshop";
      const s1 = await s.put(turn("I went to the museum on the last day.", 90));
      const f1 = await s.put(fact("museum pottery workshop museum pottery workshop museum pottery workshop.", [s1.id]));
      const u1 = await s.put(turn("museum pottery visit one", 1));
      const u2 = await s.put(turn("museum pottery visit two", 2));
      for (let i = 0; i < 25; i += 1) await s.put(turn(`museum note ${i}`, 10 + i));
      await s.put(fact("Ada museum pottery one.", [u1.id]));
      await s.put(fact("Ada museum pottery two.", [u2.id]));
      const off = ids(await s.search(query({ ...DEFAULT_SHAPED, factSourceFusion: false } as MemoryRetrievalPolicy, text, 2)));
      expect(off).toContain(f1.id);
      const rows = ids(await s.search(query(DEFAULT_SHAPED, text, 2)));
      expect(rows.includes(f1.id) || rows.includes(s1.id)).toBe(true);
    });

    it("plan path, limit 2: the rank-1 fact or its source survives the cut when other facts credit sources above it", async () => {
      const s = await store();
      const text = "When did Ada attend the museum pottery workshop?";
      expect(planMemoryQueryVariants(text, DEFAULT_SHAPED)).toBeDefined();
      const s1 = await s.put(turn("I went to the museum on the last day.", 90));
      const f1 = await s.put(fact("museum pottery workshop museum pottery workshop museum pottery workshop.", [s1.id]));
      const u1 = await s.put(turn("museum pottery visit one", 1));
      const u2 = await s.put(turn("museum pottery visit two", 2));
      for (let i = 0; i < 25; i += 1) await s.put(turn(`museum note ${i}`, 10 + i));
      await s.put(fact("Ada museum pottery one.", [u1.id]));
      await s.put(fact("Ada museum pottery two.", [u2.id]));
      const off = ids(await s.search(query({ ...DEFAULT_SHAPED, factSourceFusion: false } as MemoryRetrievalPolicy, text, 2)));
      expect(off).toContain(f1.id);
      const rows = ids(await s.search(query(DEFAULT_SHAPED, text, 2)));
      expect(rows.includes(f1.id) || rows.includes(s1.id)).toBe(true);
    });

    it("history cue: the closed fact the preference ranked first stays first", async () => {
      const s = await store();
      const text = "Where did Ada used to take pottery classes before?";
      const t1 = await s.put(turn("pottery at the harbor studio.", 1, { metadata: { source: sourceOf(1, "2023-04-04T12:00:00.000Z") } }));
      const t2 = await s.put(turn("pottery at the hill studio.", 2, { metadata: { source: sourceOf(2, "2023-10-04T12:00:00.000Z") } }));
      const open = await s.put(validFact("Ada used to take pottery classes at the hill studio before.", [t2], "hill studio"));
      const closed = await s.put(validFact("Ada used to take pottery classes at the harbor studio before.", [t1], "harbor studio", { validTo: "2023-10-04T12:00:00.000Z", supersededBy: open.id }));
      const rows = await s.search(query(DEFAULT_SHAPED, text, 1));
      expect(ids(rows)).toEqual([closed.id]);
      void open;
    });
  });
}
