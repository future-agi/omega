import { describe, expect, it, vi } from "vitest";
import { InMemoryMemoryStore, renderContextPack } from "@omega/memory/stores";
import { assembleContextPack } from "./contexts.js";
import type { AgentSpec, RuntimeContext } from "./types.js";

const SAME_DAY = "2026-11-30T09:00:00.000Z";

function makeAgent(retrieval?: NonNullable<AgentSpec["memory"]>["retrieval"], topK = 4): AgentSpec {
  return {
    id: "candidate-pool-agent",
    name: "Candidate Pool Agent",
    instructions: "Answer concisely from memory.",
    model: "stub-reader",
    memory: {
      enabled: true,
      scopes: ["user"],
      topK,
      ...(retrieval === undefined ? {} : { retrieval }),
      writeUserMessages: false,
      writeAssistantMessages: false
    }
  };
}

function makeContext(agent: AgentSpec): RuntimeContext {
  return { runId: "run-1", traceId: "trace-1", agent, sessionId: "sess-1", userId: "u1" };
}

describe("factResolveCandidateLimit and resolved citation promotion", () => {
  it("widens search to candidateLimit, calls extractor once, promotes newest current record into compact topK pack, and renders seq=", async () => {
    const store = new InMemoryMemoryStore({
      embedder: null,
      lexical: true,
      ingestSeq: true,
      clock: () => SAME_DAY
    });

    // 10 short older updates favored by BM25 length norm, plus 1 longer newest update that falls below topK=4.
    const olderCities = ["Oren", "Brava", "Seln", "Talis", "Lumen", "Kestrel", "Vaelor", "Nera", "Daro", "Mire"];
    for (const city of olderCities) {
      await store.put({
        scope: "user",
        ownerId: "u1",
        content: `Corin lives in ${city}.`,
        tags: [],
        importance: 0.5
      });
    }
    const newest = await store.put({
      scope: "user",
      ownerId: "u1",
      content: "Corin currently lives in North Upper Meridian Harbor District.",
      tags: [],
      importance: 0.5
    });
    // Add unrelated records so BM25 term rarity differentiates "Corin" from "lives".
    for (let i = 0; i < 20; i += 1) {
      await store.put({
        scope: "user",
        ownerId: "u1",
        content: `Resident ${i} lives in District ${i}.`,
        tags: [],
        importance: 0.5
      });
    }

    const extractor = vi.fn(({ records }: { readonly records: readonly { id: string; content: string }[] }) => ({
      model: "stub-t0",
      claims: records.flatMap((rec) => {
        if (!rec.content.startsWith("Corin ")) return [];
        const match = /lives in ([^.]+)\./.exec(rec.content);
        return match ? [{ recordId: rec.id, subject: "Corin", attribute: "city", value: match[1]!, cardinality: "single" as const }] : [];
      })
    }));

    const agent = makeAgent({ mode: "hybrid", termSpecificity: true }, 4);
    const searchSpy = vi.spyOn(store, "search");

    // Without factResolveCandidateLimit, topK=4 misses the newest record.
    const narrowPack = await assembleContextPack({
      memory: store,
      agent,
      context: makeContext(agent),
      input: { input: "Where does Corin live?", userId: "u1" },
      options: { factResolve: true, factResolveExtractor: extractor, answerFromRecalledEvidence: true }
    });
    expect(narrowPack.entries).toHaveLength(4);
    expect(narrowPack.entries.some((e) => e.record.id === newest.id)).toBe(false);
    expect(narrowPack.resolvedFacts).not.toContain("North Upper Meridian Harbor District");

    extractor.mockClear();
    searchSpy.mockClear();

    // With factResolveCandidateLimit=20, search widens to 20, extractor runs ONCE on all 11 records,
    // newest record is promoted into the compact 4-entry pack, and Resolved facts cites it.
    const widePack = await assembleContextPack({
      memory: store,
      agent,
      context: makeContext(agent),
      input: { input: "Where does Corin live?", userId: "u1" },
      options: {
        factResolve: true,
        factResolveExtractor: extractor,
        factResolveCandidateLimit: 20,
        answerFromRecalledEvidence: true
      }
    });

    expect(searchSpy).toHaveBeenCalledTimes(1);
    expect(searchSpy.mock.calls[0]![0].limit).toBe(20);
    // Assembly-only key must not reach the store query's retrieval policy.
    expect(Object.hasOwn(searchSpy.mock.calls[0]![0].retrieval ?? {}, "factResolveCandidateLimit")).toBe(false);
    expect(extractor).toHaveBeenCalledTimes(1);
    expect(extractor.mock.calls[0]![0].records).toHaveLength(20);

    // Pack stays compact at topK=4, with the promoted newest record at index 0.
    expect(widePack.entries).toHaveLength(4);
    expect(widePack.entries[0]!.record.id).toBe(newest.id);
    expect(widePack.resolvedFacts).toContain("current: North Upper Meridian Harbor District");
    expect(widePack.resolvedFacts).toContain(`[mem:${newest.id}]`);

    // Rendered pack includes seq= provenance on memory rows when resolvedFacts is attached.
    const rendered = renderContextPack(widePack);
    expect(rendered).toContain("seq=11");
  });

  it("re-projects deterministically without a second extractor call when tokenBudget trims entries and fails open with one call", async () => {
    const store = new InMemoryMemoryStore({ embedder: null, ingestSeq: true, clock: () => SAME_DAY });
    const r1 = await store.put({ scope: "user", ownerId: "u1", content: `Corin city is Oren. ${"padding ".repeat(35)}`, tags: [], importance: 0.5 });
    const r2 = await store.put({ scope: "user", ownerId: "u1", content: `Corin city is Brava. ${"padding ".repeat(35)}`, tags: [], importance: 0.5 });
    const r3 = await store.put({ scope: "user", ownerId: "u1", content: "Corin city is Port Lumen.", tags: [], importance: 0.5 });

    const extractor = vi.fn(() => ({
      claims: [
        { recordId: r1.id, subject: "Corin", attribute: "city", value: "Oren", cardinality: "single" as const },
        { recordId: r2.id, subject: "Corin", attribute: "city", value: "Brava", cardinality: "single" as const },
        { recordId: r3.id, subject: "Corin", attribute: "city", value: "Port Lumen", cardinality: "single" as const }
      ]
    }));

    const agent = makeAgent({ mode: "keyword" }, 2);
    const pack = await assembleContextPack({
      memory: store,
      agent,
      context: makeContext(agent),
      input: { input: "What is Corin's city?", userId: "u1" },
      options: {
        factResolve: true,
        factResolveExtractor: extractor,
        factResolveCandidateLimit: 10,
        tokenBudget: 160,
        answerFromRecalledEvidence: false
      }
    });

    // Extractor runs exactly once even when budget drops one of the superseded records.
    expect(extractor).toHaveBeenCalledTimes(1);
    expect(pack.entries.some((e) => e.record.id === r3.id)).toBe(true);
    if (pack.resolvedFacts !== undefined) {
      const survivingIds = new Set(pack.entries.map((e) => e.record.id));
      for (const match of pack.resolvedFacts.matchAll(/\[mem:([^\]]+)\]/g)) {
        expect(survivingIds.has(match[1]!)).toBe(true);
      }
    }

    // Extractor failure during pre-pack resolution fails open and is NOT retried in finish().
    const failing = vi.fn(() => { throw new Error("upstream unavailable"); });
    const failedPack = await assembleContextPack({
      memory: store,
      agent,
      context: makeContext(agent),
      input: { input: "What is Corin's city?", userId: "u1" },
      options: {
        factResolve: true,
        factResolveExtractor: failing,
        factResolveCandidateLimit: 10,
        answerFromRecalledEvidence: false
      }
    });
    expect(failing).toHaveBeenCalledTimes(1);
    expect(failedPack.resolvedFacts).toBeUndefined();
  });

  it("does not invoke throwing accessors on factResolveCandidateLimit, ingestSeqTieBreak or ingestSeqRecency", async () => {
    const store = new InMemoryMemoryStore({ embedder: null, ingestSeq: true, clock: () => SAME_DAY });
    await store.put({ scope: "user", ownerId: "u1", content: "Corin city is Oren.", tags: [], importance: 0.5 });

    const getterLimit = vi.fn(() => { throw new Error("limit getter ran"); });
    const getterTie = vi.fn(() => { throw new Error("tie getter ran"); });
    const getterRecency = vi.fn(() => { throw new Error("recency getter ran"); });
    const retrieval = { mode: "keyword" as const };
    Object.defineProperty(retrieval, "factResolveCandidateLimit", { get: getterLimit, enumerable: true });
    Object.defineProperty(retrieval, "ingestSeqTieBreak", { get: getterTie, enumerable: true });
    Object.defineProperty(retrieval, "ingestSeqRecency", { get: getterRecency, enumerable: true });

    const agent = makeAgent(retrieval, 4);
    const options = { factResolve: true, factResolveExtractor: () => ({ claims: [] }), answerFromRecalledEvidence: false };
    Object.defineProperty(options, "factResolveCandidateLimit", { get: getterLimit, enumerable: true });

    const pack = await assembleContextPack({
      memory: store,
      agent,
      context: makeContext(agent),
      input: { input: "What is Corin's city?", userId: "u1" },
      options
    });
    expect(pack.entries).toHaveLength(1);
    expect(getterLimit).not.toHaveBeenCalled();
    expect(getterTie).not.toHaveBeenCalled();
    expect(getterRecency).not.toHaveBeenCalled();
  });
});
