import { describe, expect, it, vi } from "vitest";
import { explainMemoryRecall } from "./memory-explain.js";
import { ingestMemoryDocument } from "./ingest/index.js";
import { memoryAnswerBasis } from "./memory-answer-contract.js";
import { resolveRecalledFacts } from "./memory-fact-resolve.js";
import { InMemoryMemoryStore, renderContextPack, buildContextPack } from "./stores/memory.js";
import { planMemoryRetrieval } from "./strategy/index.js";
import type { MemoryQuery, MemoryRetrievalPolicy } from "./types.js";

const CLOCK_ISO = "2026-11-30T12:00:00.000Z";
const SAME_DAY_EARLY = "2026-11-30T08:00:00.000Z";

describe("ingestSeqRecency (opt-in, intent-gated, tenant-isolated)", () => {
  it("breaks same-day BM25 length bias and RRF ties in favor of newer updates while preserving early-only facts", async () => {
    const store = new InMemoryMemoryStore({
      embedder: null,
      lexical: true,
      ingestSeq: true,
      clock: () => SAME_DAY_EARLY
    });

    // Early-only fact at seq=1 for an entity that is not updated again.
    const earlyOnly = await store.put({
      scope: "user",
      ownerId: "u1",
      content: "Perrin lives in Solari.",
      tags: [],
      importance: 0.5
    });

    // Crowded entity updated 8 times; older values are short (favored by BM25 length norm),
    // newest value has a longer multi-word city name.
    const olderCities = ["Oren", "Brava", "Seln", "Talis", "Lumen", "Kestrel", "Vaelor"];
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
      content: "Corin currently lives in North Upper Meridian Harbor.",
      tags: [],
      importance: 0.5
    });

    // Late-stream distractors mentioning other people.
    for (let i = 0; i < 40; i += 1) {
      await store.put({
        scope: "user",
        ownerId: "u1",
        content: `Resident ${i} lives in District ${i}.`,
        tags: [],
        importance: 0.5
      });
    }

    const baseRetrieval: MemoryRetrievalPolicy = {
      mode: "hybrid",
      termSpecificity: true,
      rankFusion: "rrf",
      ingestSeqTieBreak: true
    };
    const offHits = await store.search({
      text: "Where does Corin live?",
      scopes: ["user"],
      ownerId: "u1",
      now: CLOCK_ISO,
      limit: 10,
      retrieval: baseRetrieval
    });
    const onHits = await store.search({
      text: "Where does Corin live?",
      scopes: ["user"],
      ownerId: "u1",
      now: CLOCK_ISO,
      limit: 10,
      retrieval: { ...baseRetrieval, ingestSeqRecency: true }
    });

    // With ingestSeqRecency off, shorter older cities push the longer newest city to dead last (index 7).
    const offIdx = offHits.findIndex((h) => h.record.id === newest.id);
    const onIdx = onHits.findIndex((h) => h.record.id === newest.id);
    expect(offIdx).toBe(olderCities.length);
    // With ingestSeqRecency on, the newest update breaks the RRF lexical tie and climbs into the top half.
    expect(onIdx).toBeLessThan(offIdx);
    expect(onIdx).toBeLessThanOrEqual(3);

    // Without BM25 length penalty (default store lexical: false) under RRF + cosine jitter,
    // ingestSeqRecency lifts the newest update to rank 1 even when an older update has higher cosine.
    const jitterEmbedder = {
      embed: (text: string): number[] => {
        if (text.includes("Where does Corin")) return [1, 0];
        if (text.includes("Oren")) return [0.99, 0.14];
        if (text.includes("Brava")) return [0.98, 0.2];
        if (text.includes("Port Lumen")) return [0.96, 0.28];
        return [0.1, 0.99];
      }
    };
    const embStore = new InMemoryMemoryStore({
      embedder: jitterEmbedder,
      ingestSeq: true,
      clock: () => SAME_DAY_EARLY
    });
    const embOld = await embStore.put({ scope: "user", ownerId: "u1", content: "Corin lives in Oren.", tags: [], importance: 0.5 });
    await embStore.put({ scope: "user", ownerId: "u1", content: "Corin lives in Brava.", tags: [], importance: 0.5 });
    const embNew = await embStore.put({ scope: "user", ownerId: "u1", content: "Corin lives in Port Lumen.", tags: [], importance: 0.5 });
    const embOff = await embStore.search({
      text: "Where does Corin live?",
      scopes: ["user"],
      ownerId: "u1",
      now: CLOCK_ISO,
      limit: 5,
      retrieval: baseRetrieval
    });
    const embOn = await embStore.search({
      text: "Where does Corin live?",
      scopes: ["user"],
      ownerId: "u1",
      now: CLOCK_ISO,
      limit: 5,
      retrieval: { ...baseRetrieval, ingestSeqRecency: true }
    });
    expect(embOff[0]?.record.id).toBe(embOld.id);
    expect(embOn[0]?.record.id).toBe(embNew.id);

    // Early-only fact at seq=1 still ranks 1 against late distractors at seq=49.
    const earlyHits = await store.search({
      text: "Where does Perrin live?",
      scopes: ["user"],
      ownerId: "u1",
      now: CLOCK_ISO,
      limit: 5,
      retrieval: { ...baseRetrieval, ingestSeqRecency: true }
    });
    expect(earlyHits[0]?.record.id).toBe(earlyOnly.id);
  });

  it("automatically abstains on history, aggregate and asOf queries", async () => {
    const store = new InMemoryMemoryStore({ embedder: null, ingestSeq: true, clock: () => SAME_DAY_EARLY });
    await store.put({ scope: "user", ownerId: "u1", content: "Corin worked in Oren.", tags: [], importance: 0.5 });
    await store.put({ scope: "user", ownerId: "u1", content: "Corin worked in Brava.", tags: [], importance: 0.5 });
    await store.put({ scope: "user", ownerId: "u1", content: "Corin worked in Port Lumen Harbor.", tags: [], importance: 0.5 });

    const base: MemoryRetrievalPolicy = { mode: "hybrid", termSpecificity: true };
    for (const query of [
      { text: "Where did Corin previously work?", scopes: ["user"] as const, ownerId: "u1", now: CLOCK_ISO, limit: 5 },
      { text: "List all cities where Corin worked", scopes: ["user"] as const, ownerId: "u1", now: CLOCK_ISO, limit: 5 },
      { text: "Where does Corin work?", scopes: ["user"] as const, ownerId: "u1", now: CLOCK_ISO, asOf: { validTime: CLOCK_ISO }, limit: 5 }
    ]) {
      const off = await store.search({ ...query, retrieval: base });
      const on = await store.search({ ...query, retrieval: { ...base, ingestSeqRecency: true } });
      expect(on.map((r) => [r.record.id, r.score])).toEqual(off.map((r) => [r.record.id, r.score]));
    }
  });

  it("preserves cross-day monotonicity while ordering within each day by ingestSeq", async () => {
    let clockValue = "2026-11-28T10:00:00.000Z";
    const store = new InMemoryMemoryStore({ embedder: null, ingestSeq: true, clock: () => clockValue });
    const d1Early = await store.put({ scope: "user", ownerId: "u1", content: "Corin role is Analyst.", tags: [], importance: 0.5 });
    const d1Late = await store.put({ scope: "user", ownerId: "u1", content: "Corin role is Lead.", tags: [], importance: 0.5 });
    clockValue = "2026-11-30T10:00:00.000Z";
    const d2Early = await store.put({ scope: "user", ownerId: "u1", content: "Corin role is Director.", tags: [], importance: 0.5 });
    const d2Late = await store.put({ scope: "user", ownerId: "u1", content: "Corin role is Principal.", tags: [], importance: 0.5 });

    const hits = await store.search({
      text: "What is Corin's role?",
      scopes: ["user"],
      ownerId: "u1",
      now: CLOCK_ISO,
      limit: 10,
      retrieval: { mode: "keyword", ingestSeqRecency: true }
    });
    expect(hits.map((h) => h.record.id)).toEqual([d2Late.id, d2Early.id, d1Late.id, d1Early.id]);
    expect(hits[0]!.score).toBeGreaterThan(hits[1]!.score);
    expect(hits[1]!.score).toBeGreaterThan(hits[2]!.score);
    expect(hits[2]!.score).toBeGreaterThan(hits[3]!.score);
  });

  it("isolates sequence normalization strictly to the admitted tenant", async () => {
    const solo = new InMemoryMemoryStore({ embedder: null, ingestSeq: true, clock: () => SAME_DAY_EARLY });
    const shared = new InMemoryMemoryStore({ embedder: null, ingestSeq: true, clock: () => SAME_DAY_EARLY });

    for (const store of [solo, shared]) {
      await store.put({ scope: "user", ownerId: "tenant-a", content: "Corin city is Oren.", tags: [], importance: 0.5 });
      await store.put({ scope: "user", ownerId: "tenant-a", content: "Corin city is Brava.", tags: [], importance: 0.5 });
      await store.put({ scope: "user", ownerId: "tenant-a", content: "Corin city is Seln.", tags: [], importance: 0.5 });
    }
    // Flood tenant-b in `shared` with high ingestSeq values.
    for (let i = 0; i < 50; i += 1) {
      await shared.put({ scope: "user", ownerId: "tenant-b", content: `Other tenant note ${i}.`, tags: [], importance: 0.5 });
    }

    const query: MemoryQuery = {
      text: "What is Corin's city?",
      scopes: ["user"],
      ownerId: "tenant-a",
      now: CLOCK_ISO,
      limit: 10,
      retrieval: { mode: "hybrid", ingestSeqRecency: true, includeDiagnostics: true }
    };
    const soloHits = await solo.search(query);
    const sharedHits = await shared.search(query);
    expect(sharedHits.map((h) => [h.record.content, h.score])).toEqual(soloHits.map((h) => [h.record.content, h.score]));
  });

  it("reads ingestSeqRecency by own data descriptor only and agrees between search, planner and explain", async () => {
    const store = new InMemoryMemoryStore({ embedder: null, ingestSeq: true, clock: () => SAME_DAY_EARLY });
    const r1 = await store.put({ scope: "user", ownerId: "u1", content: "Corin office is Oren.", tags: [], importance: 0.5 });
    const r2 = await store.put({ scope: "user", ownerId: "u1", content: "Corin office is Brava.", tags: [], importance: 0.5 });
    const base = { mode: "keyword" } as const;
    const queryOf = (retrieval: object): MemoryQuery => ({
      text: "What is Corin's office?",
      scopes: ["user"],
      ownerId: "u1",
      now: CLOCK_ISO,
      limit: 10,
      retrieval: retrieval as MemoryRetrievalPolicy
    });

    const getter = vi.fn(() => { throw new Error("ingestSeqRecency getter ran"); });
    const accessor = Object.defineProperty({ ...base }, "ingestSeqRecency", { get: getter, enumerable: true, configurable: true });
    expect(() => planMemoryRetrieval("What is Corin's office?", accessor as MemoryRetrievalPolicy, "auto")).not.toThrow();
    const omitted = await store.search(queryOf(base));
    expect((await store.search(queryOf(accessor))).map((r) => [r.record.id, r.score])).toEqual(omitted.map((r) => [r.record.id, r.score]));
    await explainMemoryRecall(store, queryOf(accessor), { now: () => CLOCK_ISO });
    expect(getter).not.toHaveBeenCalled();

    const hidden = Object.defineProperty({ ...base }, "ingestSeqRecency", { value: true, enumerable: false, writable: true, configurable: true });
    const searched = await store.search(queryOf(hidden));
    expect(searched.map((r) => r.record.id)).toEqual([r2.id, r1.id]);
    const explained = await explainMemoryRecall(store, queryOf(hidden), { now: () => CLOCK_ISO });
    expect(explained.surfaced.map((s) => s.recordId)).toEqual(searched.map((r) => r.record.id));
  });
});

describe("multi-chunk same-actor resolution, superseded cap and ingestSeq provenance echo", () => {
  it("resolves sequential multi-chunk ingests by the same actor newest-wins and caps superseded preview at 3", async () => {
    const store = new InMemoryMemoryStore({ embedder: null, ingestSeq: true, clock: () => SAME_DAY_EARLY });
    const values = ["Oren", "Brava", "Seln", "Talis", "Lumen", "Kestrel"];
    for (let i = 0; i < values.length; i += 1) {
      await ingestMemoryDocument(
        {
          id: `chunk-${i}`,
          text: `Vaelor Observatory headquarters is ${values[i]}.`,
          binding: { scope: "user", ownerId: "u1" },
          provenance: { sourceUri: `stream://batch/chunk-${i}`, channel: "import", actor: "importer" }
        },
        { store, atomicRecords: true, autoEventTime: false, writeGate: false }
      );
    }

    const records = await store.list("user");
    expect(records).toHaveLength(6);

    const resolved = await resolveRecalledFacts({
      query: "What is Vaelor Observatory's headquarters?",
      records,
      extractor: ({ records: recs }) => ({
        claims: recs.map((r) => ({
          recordId: r.id,
          subject: "Vaelor Observatory",
          attribute: "headquarters",
          value: /is ([A-Za-z]+)\./.exec(r.content)?.[1] ?? "",
          cardinality: "single" as const
        }))
      })
    });

    expect(resolved).toBeDefined();
    expect(resolved!.groups[0]!.contested).toBe(false);
    expect(resolved!.groups[0]!.current?.value).toBe("Kestrel");
    expect(resolved!.groups[0]!.superseded.map((c) => c.value)).toEqual(["Lumen", "Talis", "Seln", "Brava", "Oren"]);
    expect(resolved!.text).toContain("current: Kestrel");
    expect(resolved!.text).toContain("(+2 earlier)");
    // Primary citation (current) comes first in citedRecordIds, followed by only the 3 rendered superseded records.
    expect(resolved!.citedRecordIds).toHaveLength(4);
    expect(resolved!.citedRecordIds[0]).toBe(resolved!.groups[0]!.current!.recordId);

    // Distinct actors on the same day still flag honestly as cross-source conflict.
    const actorA = await store.put({
      scope: "user",
      ownerId: "u1",
      content: "Meridian status is Active.",
      tags: [],
      importance: 0.5,
      metadata: { ingest: { sourceUri: "doc://a", actor: "auditor-a" } }
    });
    const actorB = await store.put({
      scope: "user",
      ownerId: "u1",
      content: "Meridian status is Paused.",
      tags: [],
      importance: 0.5,
      metadata: { ingest: { sourceUri: "doc://b", actor: "auditor-b" } }
    });
    const conflict = await resolveRecalledFacts({
      query: "What is Meridian's status?",
      records: [actorA, actorB],
      extractor: () => ({
        claims: [
          { recordId: actorA.id, subject: "Meridian", attribute: "status", value: "Active", cardinality: "single" as const },
          { recordId: actorB.id, subject: "Meridian", attribute: "status", value: "Paused", cardinality: "single" as const }
        ]
      })
    });
    expect(conflict?.groups[0]?.contested).toBe(true);
    expect(conflict?.text).toContain("conflicting (cross-source)");
  });

  it("echoes ingestSeq in memoryAnswerBasis and on resolved context-pack memory rows only when opted in", async () => {
    const seqStore = new InMemoryMemoryStore({ embedder: null, ingestSeq: true, clock: () => SAME_DAY_EARLY });
    const legacyStore = new InMemoryMemoryStore({ embedder: null, clock: () => SAME_DAY_EARLY });

    const seqRec = await seqStore.put({ scope: "user", ownerId: "u1", content: "Corin city is Port Lumen.", tags: [], importance: 0.5 });
    const legacyRec = await legacyStore.put({ scope: "user", ownerId: "u1", content: "Corin city is Port Lumen.", tags: [], importance: 0.5 });

    expect(memoryAnswerBasis(seqRec).ingestSeq).toBe(1);
    expect(Object.hasOwn(memoryAnswerBasis(legacyRec), "ingestSeq")).toBe(false);

    const plainPack = buildContextPack([{ record: seqRec, score: 1 }], {
      query: "Where does Corin live?",
      answerFromRecalledEvidence: true
    });
    expect(renderContextPack(plainPack)).not.toContain("seq=1");

    const resolvedPack = buildContextPack([{ record: seqRec, score: 1 }], {
      query: "Where does Corin live?",
      answerFromRecalledEvidence: true,
      resolvedFacts: "Resolved facts:\n- Corin | city — current: Port Lumen (newest; [mem:1], seq=1)"
    });
    expect(renderContextPack(resolvedPack)).toContain("seq=1");
  });
});
