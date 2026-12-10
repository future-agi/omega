/**
 * 913 FIX7-C (LENS-HEAD-r6 F1, retrieval laws): with answerFromRecalledEvidence not an own true, search keeps
 * next's laws for conversation-fact families, reply promotion and the deterministic-v1 rerank. Byte identity
 * with next across commits is proven by the cross-commit digest (fix7/parity); these tests pin the laws.
 */
import { afterEach, describe, expect, it } from "vitest";
import { InMemoryMemoryStore } from "./stores/memory.js";
import type { JsonObject, MemoryQuery, MemoryRecord, MemoryRetrievalPolicy, MemorySearchResult } from "./types.js";

const KEY = "answerFromRecalledEvidence";
const saved = Object.getOwnPropertyDescriptor(Object.prototype, KEY);
function restore(): void {
  if (saved === undefined) Reflect.deleteProperty(Object.prototype, KEY);
  else Object.defineProperty(Object.prototype, KEY, saved);
}
afterEach(restore);

const t1 = "2023-06-01T10:00:00.000Z", t2 = "2023-06-02T10:00:00.000Z";
function fact(id: string, closed: boolean): Omit<MemoryRecord, "id" | "createdAt" | "updatedAt"> {
  const object = closed ? "Elmport" : "Pinehaven", subjectId = '["conversation-a","participant","bea"]';
  return { scope: "user", ownerId: "owner", agentId: "agent", kind: "semantic", content: `Bea lives in ${object}.`, tags: [], importance: closed ? 0.9 : 0.1,
    metadata: {
      source: { conversationId: "conversation-a", sessionId: "source", turnIndex: closed ? 1 : 2, turnId: closed ? "old" : "new", speaker: "bea", timestamp: closed ? t1 : t2 },
      fact: { version: "conversation-fact/v1", subjectId, subject: "Bea", relation: "state:residence.city", object, event: false, negated: false, assertionStatus: "asserted",
        canonicalKey: JSON.stringify(["conversation-fact/v1", subjectId, "state:residence.city", object.toLowerCase(), null, "asserted", false, "semantic"]),
        sourceRecordIds: [], sourceTurnIds: [], sourceSpans: [], participants: [{ id: "bea", name: "Bea" }],
        validity: { version: "conversation-fact-validity/v1", basis: "source-reported", subjectKey: subjectId, attributeKey: "state:residence.city",
          valueKey: JSON.stringify([object.toLowerCase(), false]), validFrom: closed ? t1 : t2, ...(closed ? { validTo: t2, closureReason: "update" } : {}) } } }
  } as never;
}

async function seeded(): Promise<{ store: InMemoryMemoryStore; oldId: string; currentId: string }> {
  const store = new InMemoryMemoryStore({ embedder: null, graph: false, lexical: false, writeGate: false } as never);
  const current = await store.put(fact("current", false));
  const oldInput = fact("old", true);
  const f = (oldInput.metadata as JsonObject).fact as JsonObject;
  const old = await store.put({ ...oldInput, metadata: { ...(oldInput.metadata as JsonObject), fact: { ...f, validity: { ...(f.validity as JsonObject), supersededBy: current.id } } } } as never);
  // A source-bearing question and its reply in one session, for reply promotion.
  await store.put({ scope: "user", ownerId: "owner", agentId: "agent", content: "Ana: where did Bea move after Elmport?", tags: [], importance: 0.5, sessionId: "s1",
    metadata: { source: { conversationId: "conversation-a", sessionId: "s1", turnIndex: 3, turnId: "q", speaker: "ana", timestamp: t2 } } } as never);
  await store.put({ scope: "user", ownerId: "owner", agentId: "agent", content: "Bea: Pinehaven, by the river.", tags: [], importance: 0.5, sessionId: "s1",
    metadata: { source: { conversationId: "conversation-a", sessionId: "s1", turnIndex: 4, turnId: "a", speaker: "bea", timestamp: t2 } } } as never);
  return { store, oldId: old.id, currentId: current.id };
}

const query = (retrieval: MemoryRetrievalPolicy): MemoryQuery => ({ text: "Bea lives move Elmport", scopes: ["user"], ownerId: "owner", agentId: "agent", limit: 10,
  now: "2026-11-09T12:00:00.000Z", retrieval: { strategy: "off", answerTimeSelection: false, ...retrieval } });
const ids = (rows: readonly MemorySearchResult[]) => rows.map((r) => r.record.id);

const POLICIES: readonly MemoryRetrievalPolicy[] = [
  { mode: "keyword" }, { mode: "hybrid" },
  { mode: "keyword", replyPromotion: true }, { mode: "hybrid", replyPromotion: true },
  { mode: "keyword", selectionRerank: "deterministic-v1" }, { mode: "hybrid", replyPromotion: true, selectionRerank: "deterministic-v1" }
];

async function offSpellings(store: InMemoryMemoryStore, policy: MemoryRetrievalPolicy): Promise<Record<string, MemorySearchResult[]>> {
  const out: Record<string, MemorySearchResult[]> = {};
  out.omitted = await store.search(query(policy));
  out.ownFalse = await store.search(query({ ...policy, answerFromRecalledEvidence: false }));
  Object.defineProperty(Object.prototype, KEY, { value: true, configurable: true, writable: true });
  try {
    out.inheritedTrue = await store.search(query(policy));
  } finally {
    restore();
  }
  // Define the accessor on the query's own retrieval object: a spread would turn it into own data.
  const accessor = query(policy);
  Object.defineProperty(accessor.retrieval!, KEY, { get: () => true, enumerable: true });
  out.accessorTrue = await store.search(accessor);
  return out;
}

describe("913 OFF retrieval laws", () => {
  it("OFF_RETRIEVAL_LAWS_MATCH_NEXT: no conversation-fact reordering, no dialogue groups, the same rows for every OFF spelling", async () => {
    const { store, oldId, currentId } = await seeded();
    for (const policy of POLICIES) {
      const runs = await offSpellings(store, policy);
      // next has no validity preference: an omitted option orders exactly like an explicit "off".
      const plain = await store.search(query({ ...policy, conversationFactValidity: "off" } as MemoryRetrievalPolicy));
      for (const [name, rows] of Object.entries(runs)) {
        const label = `${JSON.stringify(policy)} ${name}`;
        expect(ids(rows), label).toEqual(ids(plain));
        expect(rows.map((r) => r.score), label).toEqual(plain.map((r) => r.score));
        expect(rows.some((r) => Object.hasOwn(r, "dialogueGroup")), label).toBe(false);
        // The higher-importance previous report keeps its score position (next ranks by score here).
        expect(ids(rows).indexOf(oldId), label).toBeLessThan(ids(rows).indexOf(currentId));
      }
      expect(ids(runs.ownFalse)).toEqual(ids(runs.omitted));
    }
  });

  it("OFF_RETRIEVAL_LAWS_MATCH_NEXT: the deterministic-v1 stamp keeps next's shape", async () => {
    const { store } = await seeded();
    const rows = await store.search(query({ mode: "keyword", selectionRerank: "deterministic-v1" }));
    const stamped = rows.filter((r) => r.signals?.["selectionRerank"] !== undefined);
    expect(stamped.length).toBeGreaterThan(1);
    for (const row of stamped) {
      expect(Object.keys(row.signals!["selectionRerank"] as JsonObject).sort()).toEqual(["originalRank", "rerankRank", "score", "version"]);
    }
    // next numbers originalRank by prefix index and rerankRank by sorted position: both are 1..n permutations.
    const original = stamped.map((r) => (r.signals!["selectionRerank"] as JsonObject)["originalRank"] as number).sort((a, b) => a - b);
    expect(original).toEqual(stamped.map((_, i) => i + 1));
  });

  it("control: an own true prefers the current report within its family", async () => {
    const { store, oldId, currentId } = await seeded();
    const rows = await store.search(query({ mode: "keyword", answerFromRecalledEvidence: true }));
    expect(ids(rows).indexOf(currentId)).toBeLessThan(ids(rows).indexOf(oldId));
  });
});
