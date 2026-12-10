import { describe, expect, it, vi } from "vitest";
import { explainMemoryRecall } from "./memory-explain.js";
import { InMemoryMemoryStore } from "./stores/memory.js";
import type { MemoryQuery, MemoryRecord, MemoryRetrievalPolicy } from "./types.js";

// explain() runs the caller's recall with diagnostics on. It must read retrieval.conversationFactValidity exactly
// as search does: own data only (non-enumerable included), an own accessor or an inherited key means no preference.

const t1 = "2023-06-01T10:00:00.000Z", t2 = "2023-06-02T10:00:00.000Z";

/** One conversation-local residence fact; `closed` is the previous report, superseded by `supersededBy`. */
function fact(id: string, person: string, object: string, importance: number, closed?: { supersededBy: string }): MemoryRecord {
  const subjectId = JSON.stringify(["conversation-a", "participant", person.toLowerCase()]);
  return { id, scope: "user", ownerId: "owner", agentId: "agent", kind: "semantic", content: `${person} lives in ${object}.`, tags: [], importance,
    createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", metadata: {
      source: { conversationId: "conversation-a", sessionId: "source", turnIndex: closed ? 1 : 2, turnId: `${id}-turn`, speaker: person.toLowerCase(), timestamp: closed ? t1 : t2 },
      fact: { version: "conversation-fact/v1", subjectId, subject: person, relation: "state:residence.city", object, event: false, negated: false, assertionStatus: "asserted",
        canonicalKey: JSON.stringify(["conversation-fact/v1", subjectId, "state:residence.city", object.toLowerCase(), null, "asserted", false, "semantic"]),
        sourceRecordIds: [], sourceTurnIds: [], sourceSpans: [], participants: [{ id: person.toLowerCase(), name: person }],
        validity: { version: "conversation-fact-validity/v1", basis: "source-reported", subjectKey: subjectId, attributeKey: "state:residence.city",
          valueKey: JSON.stringify([object.toLowerCase(), false]), validFrom: closed ? t1 : t2,
          ...(closed ? { validTo: t2, supersededBy: closed.supersededBy, closureReason: "update" } : {}) } } } };
}

/**
 * Two families whose shipped (no-preference) order disagrees with both "current" and "history":
 * Bea's current report outranks her previous one, Cal's previous report outranks his current one.
 */
async function seeded(): Promise<InMemoryMemoryStore> {
  const store = new InMemoryMemoryStore({ embedder: null, graph: false, lexical: false, writeGate: false });
  const beaCurrent = await store.put(fact("bea-current", "Bea", "Pinehaven", 0.9));
  await store.put(fact("bea-old", "Bea", "Elmport", 0.3, { supersededBy: beaCurrent.id }));
  const calCurrent = await store.put(fact("cal-current", "Cal", "Rivermouth", 0.1));
  await store.put(fact("cal-old", "Cal", "Oakdale", 0.7, { supersededBy: calCurrent.id }));
  return store;
}

/** The store assigns ids; name each surfaced record by its fixture content instead. */
const NAMES: Record<string, string> = {
  "Bea lives in Pinehaven.": "bea-current", "Bea lives in Elmport.": "bea-old",
  "Cal lives in Rivermouth.": "cal-current", "Cal lives in Oakdale.": "cal-old"
};
const named = (content: string): string => NAMES[content] ?? content;
const searchOrder = async (store: InMemoryMemoryStore, retrieval: MemoryRetrievalPolicy): Promise<string[]> =>
  (await store.search(query(retrieval))).map((r) => named(r.record.content));

const basePolicy: MemoryRetrievalPolicy = { mode: "keyword", strategy: "off", answerTimeSelection: false, replyPromotion: false, answerFromRecalledEvidence: true };
const query = (retrieval: MemoryRetrievalPolicy): MemoryQuery => ({ text: "who lives in which city", scopes: ["user"], ownerId: "owner", agentId: "agent", limit: 10,
  now: "2026-11-09T12:00:00.000Z", retrieval });
const withOwn = (descriptor: PropertyDescriptor): MemoryRetrievalPolicy =>
  Object.defineProperty({ ...basePolicy }, "conversationFactValidity", descriptor);

async function orders(store: InMemoryMemoryStore, retrieval: MemoryRetrievalPolicy) {
  const searched = await searchOrder(store, retrieval);
  const explained = (await explainMemoryRecall(store, query(retrieval))).surfaced.map((s) => named(s.content));
  return { searched, explained };
}

describe("explain reads conversationFactValidity exactly as search", () => {
  it("the fixture separates no preference, current and history", async () => {
    const store = await seeded();
    const none = await searchOrder(store, { ...basePolicy, answerFromRecalledEvidence: false });
    const current = await searchOrder(store, { ...basePolicy, conversationFactValidity: "current" });
    const history = await searchOrder(store, { ...basePolicy, conversationFactValidity: "history" });
    expect(new Set([none.join(), current.join(), history.join()]).size).toBe(3);
    expect(none.indexOf("bea-current")).toBeLessThan(none.indexOf("bea-old"));
    expect(none.indexOf("cal-old")).toBeLessThan(none.indexOf("cal-current"));
  });

  for (const enumerable of [true, false]) {
    it(`(a) a throwing ${enumerable ? "enumerable" : "non-enumerable"} accessor: no throw, getter never called, explain equals search (no preference)`, async () => {
      const store = await seeded();
      const getter = vi.fn((): never => { throw new Error("conversationFactValidity getter ran"); });
      const retrieval = withOwn({ get: getter, enumerable, configurable: true });
      const { searched, explained } = await orders(store, retrieval);
      const none = await searchOrder(store, { ...basePolicy, answerFromRecalledEvidence: false });
      expect(searched).toEqual(none);
      expect(explained).toEqual(searched);
      expect(getter).not.toHaveBeenCalled();
    });
  }

  it("(b) a non-enumerable own \"history\": explain equals search", async () => {
    const store = await seeded();
    const retrieval = withOwn({ value: "history", enumerable: false, writable: true, configurable: true });
    const { searched, explained } = await orders(store, retrieval);
    expect(searched).toEqual(await searchOrder(store, { ...basePolicy, conversationFactValidity: "history" }));
    expect(explained).toEqual(searched);
  });

  it("(c) an inherited \"current\" with own answerFromRecalledEvidence true: explain equals search (no preference, not auto)", async () => {
    const store = await seeded();
    const retrieval = Object.assign(Object.create({ conversationFactValidity: "current" }) as MemoryRetrievalPolicy, basePolicy);
    expect(Object.hasOwn(retrieval, "answerFromRecalledEvidence")).toBe(true);
    const { searched, explained } = await orders(store, retrieval);
    expect(searched).toEqual(await searchOrder(store, { ...basePolicy, answerFromRecalledEvidence: false }));
    expect(searched).not.toEqual(await searchOrder(store, basePolicy));
    expect(explained).toEqual(searched);
  });

  it("(d) an own enumerable \"current\": explain equals search (positive control)", async () => {
    const store = await seeded();
    const { searched, explained } = await orders(store, { ...basePolicy, conversationFactValidity: "current" });
    expect(searched).toEqual(await searchOrder(store, { ...basePolicy, conversationFactValidity: "current" }));
    expect(searched).not.toEqual(await searchOrder(store, { ...basePolicy, answerFromRecalledEvidence: false }));
    expect(explained).toEqual(searched);
  });
});
