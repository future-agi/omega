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

const otherSession = (content: string, turnIndex: number, sessionId: string): Omit<MemoryRecord, "id" | "createdAt" | "updatedAt"> =>
  turn(content, turnIndex, { metadata: { source: { ...sourceOf(turnIndex), sessionId, turnId: `${sessionId}-${turnIndex}` } } });

for (const backend of ["memory", "file"] as const) {
  describe(`${backend}: factSourceFusion round 2`, () => {
    const options = { embedder: null, lexical: false, graph: false } as const;
    async function store(): Promise<MemoryStore> {
      if (backend === "memory") return new InMemoryMemoryStore(options);
      const dir = await mkdtemp(path.join(tmpdir(), "memory-fact-source-fusion-round2-"));
      dirs.push(dir);
      return new FileMemoryStore(path.join(dir, "records.json"), options);
    }

    it("a multi-source fact keeps the credit of the cited turn that does not repeat its value", async () => {
      const s = await store();
      const t: MemoryRecord[] = [];
      t.push(await s.put(turn("Maya is deciding between Lisbon and Porto", 3)));
      const noise: MemoryRecord[] = [];
      for (let i = 0; i < 14; i += 1) noise.push(await s.put(otherSession(`Where does Maya live now, note ${i}`, 20 + i, `other-${i}`)));
      t.push(await s.put(turn("Maya went with the second city", 6)));
      const maya = await s.put(validFact("Ada's sister Maya moved to Porto", [t[0]!, t[1]!], "Porto"));
      const q = "Where does Maya live now?";
      const rows = await s.search(query(DEFAULT_SHAPED, q, 10));
      const ordered = ids(rows);
      expect(ordered).toContain(t[0]!.id);
      // The turn that finishes the thought is served too, so the answer is not left as a list of two cities.
      expect(ordered).toContain(t[1]!.id);
    });

    it("a short object matches a whole word only", async () => {
      const s = await store();
      const a = await s.put(turn("my sister Maya moved in with her partner", 3));
      const b = await s.put(turn("his name is Ed", 6));
      const maya = await s.put(validFact("Maya's partner is Ed", [a, b], "Ed"));
      const rows = await s.search(query(DEFAULT_SHAPED, "Who is Maya's partner?", 10));
      expect(ids(rows)).toContain(maya.id);
      expect(rows.find((row) => row.record.id === a.id)?.signals?.factSourceFusion).toBeUndefined();
    });

    it("an object inside a longer word is not carried by that word", async () => {
      const s = await store();
      const a = await s.put(turn("Maya started a new hobby", 3));
      const b = await s.put(turn("it is her thing", 6));
      const maya = await s.put(validFact("Maya's hobby is art", [a, b], "art"));
      const rows = await s.search(query(DEFAULT_SHAPED, "What is Maya's hobby?", 10));
      expect(ids(rows)).toContain(maya.id);
      expect(rows.find((row) => row.record.id === a.id)?.signals?.factSourceFusion).toBeUndefined();
    });

    it("a source that states the object as a whole word carries it", async () => {
      const s = await store();
      const a = await s.put(turn("my sister Maya visited", 3));
      const b = await s.put(turn("Maya moved to Nice, in France", 6));
      const maya = await s.put(validFact("Ada's sister Maya moved to Nice", [a, b], "Nice"));
      const rows = await s.search(query(DEFAULT_SHAPED, "Where does Maya live now?", 10));
      expect(ids(rows)).not.toContain(maya.id);
      expect(rows.find((row) => row.record.id === b.id)?.signals?.factSourceFusion).toEqual({ factIds: [maya.id] });
    });
  });
}
