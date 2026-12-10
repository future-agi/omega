import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FileMemoryStore, InMemoryMemoryStore, buildContextPack, renderContextPack } from "./stores/memory.js";
import type { MemorySelectionRequest } from "./memory-selection.js";
import type { MemoryQuery, MemoryRecord, MemoryRetrievalPolicy, MemorySearchResult } from "./types.js";

const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });
const ids = (rows: readonly MemorySearchResult[]) => rows.map((row) => row.record.id);
function input(content: string, speaker = "Ada", sourceSession = "source-a", turnIndex = 0): Omit<MemoryRecord, "id" | "createdAt" | "updatedAt"> {
  return { scope: "workspace", workspaceId: "w", content, tags: [], importance: 0,
    metadata: { source: { conversationId: "conversation", sessionId: sourceSession, turnIndex,
      turnId: `${sourceSession}-${turnIndex}`, speaker, timestamp: "2023-10-04T12:00:00Z" } } };
}
function query(text: string, retrieval: MemoryRetrievalPolicy = {}): MemoryQuery {
  return { text, scopes: ["workspace"], workspaceId: "w", limit: 10, now: "2026-01-01T00:00:00Z",
    retrieval: { strategy: "off", mode: "keyword", boundedQueryVariants: "fast", answerFromRecalledEvidence: true, ...retrieval } };
}
function assertBudget(rows: MemorySearchResult[]): void {
  expect(rows.length).toBeLessThanOrEqual(10);
  expect(new Set(ids(rows)).size).toBe(rows.length);
  for (const row of rows) for (const support of row.dialogueGroup?.recordIds ?? []) expect(ids(rows)).toContain(support);
  const pack = buildContextPack(rows, { answerFromRecalledEvidence: true, maxEntries: 10, tokenBudget: 1400, strictBudget: true });
  expect(pack.entries.length).toBeLessThanOrEqual(10);
  expect(pack.totalEstimatedTokens).toBeLessThanOrEqual(1400);
  expect(pack.totalEstimatedTokens).toBe(Math.ceil(renderContextPack(pack).length / 4));
  for (const entry of pack.entries) for (const support of entry.dialogueGroup?.recordIds ?? []) {
    expect(pack.entries.map((value) => value.record.id)).toContain(support);
  }
}

for (const backend of ["memory", "file"] as const) {
  describe(`${backend}: bounded fact/raw/variant recall`, () => {
    async function store() {
      const options = { embedder: null, lexical: false, graph: false } as const;
      if (backend === "memory") return new InMemoryMemoryStore(options);
      const dir = await mkdtemp(path.join(tmpdir(), "memory-candidate-union-"));
      dirs.push(dir);
      return new FileMemoryStore(path.join(dir, "records.json"), options);
    }
    it("retains two requested subjects from different source sessions at final ten", async () => {
      const s = await store();
      for (let i = 0; i < 60; i += 1) await s.put({ ...input(`Ada hobbies painting pottery note ${i}`, "Ada", "source-a", i), importance: 0.05 });
      const other = await s.put(input("Bora hobbies hiking pottery", "Bora", "source-b"));
      const q = query("What hobbies do Ada and Bora share?");
      expect(ids(await s.search({ ...q, limit: 50, retrieval: { ...q.retrieval, boundedQueryVariants: "off" } }))).not.toContain(other.id);
      const rows = await s.search(q);
      expect(rows.some((row) => row.record.content.startsWith("Ada"))).toBe(true);
      expect(ids(rows)).toContain(other.id);
      assertBudget(rows);
    });
    it("softly nominates a source-relative date absent from the first ordinary pool", async () => {
      const s = await store();
      for (let i = 0; i < 65; i += 1) await s.put({ ...input(`Ada museum visit 2023-10-03 research note ${i}`, "Ada", "noise", i), metadata: {} });
      const event = await s.put(input("Ada: I visited the museum yesterday."));
      const q = query("Which museum did Ada visit on 2023-10-03?", {
        selectionRerank: "deterministic-v1", selectionRerankPool: 50, answerTimeSelection: false
      });
      const before = JSON.stringify(q);
      const baseline = await s.search({ ...q, retrieval: { ...q.retrieval, boundedQueryVariants: "off" } });
      expect(ids(baseline)).not.toContain(event.id);
      const rows = await s.search(q);
      expect(ids(rows)).toContain(event.id);
      expect(rows.find((row) => row.record.id === event.id)?.signals?.boundedVariant).toMatchObject({
        dateMatch: 1, legs: expect.arrayContaining(["event-date"])
      });
      const pack = buildContextPack(rows, { answerFromRecalledEvidence: true, maxEntries: 10, tokenBudget: 1400, strictBudget: true });
      expect(pack.entries.map((entry) => entry.record.id)).toContain(event.id);
      expect(renderContextPack(pack)).toContain('[dates: "yesterday" = 3 October 2023]');
      expect(JSON.stringify(q)).toBe(before);
      expect(q.asOf).toBeUndefined();
      assertBudget(rows);
    });
    it("keeps raw and fact evidence complementary, suppresses duplicates, preserves distinct dated events", async () => {
      const s = await store();
      const rawTurn = await s.put(input("Ada museum visit included a late-night workshop."));
      const base = { ...input("Ada visited the museum."), kind: "semantic" as const, metadata: { fact: {
        version: "conversation-fact/v1", subjectId: "person:ada", assertionStatus: "asserted", sourceRecordIds: [rawTurn.id],
        sourceTurnIds: ["source-a-0"], sourceSpans: [], eventTime: { value: "2023-10-03", granularity: "day" }
      } } };
      const first = await s.put(base);
      const duplicate = await s.put(base);
      const second = await s.put({ ...base, metadata: { fact: { ...base.metadata.fact, eventTime: { value: "2023-10-04", granularity: "day" } } } });
      const rows = await s.search(query("How many museum visits did Ada make?"));
      expect(ids(rows)).toContain(rawTurn.id);
      expect(ids(rows)).toContain(second.id);
      expect(rows.filter((row) => row.record.id === first.id || row.record.id === duplicate.id)).toHaveLength(1);
      expect(rows.filter((row) => row.record.metadata?.fact !== undefined).every((row) => row.dialogueGroup === undefined)).toBe(true);
      assertBudget(rows);
    });
    it("does not automatically force redundant provenance into a fact's final group", async () => {
      const s = await store();
      const redundant = await s.put(input("I did that."));
      const fact = await s.put({ ...input("Ada visited the museum."), kind: "semantic", metadata: { fact: {
        version: "conversation-fact/v1", subjectId: "person:ada", assertionStatus: "asserted", sourceRecordIds: [redundant.id], sourceTurnIds: [], sourceSpans: []
      } } });
      const rows = await s.search({ ...query("How many museum visits did Ada make?"), limit: 1 });
      expect(ids(rows)).toContain(fact.id);
      expect(ids(rows)).not.toContain(redundant.id);
      expect(rows.find((row) => row.record.id === fact.id)?.dialogueGroup).toBeUndefined();
    });
    it("keeps a needed linked antecedent with an incomplete fact within the same slots", async () => {
      const s = await store();
      const support = await s.put(input("Ada: My pottery course was at the museum."));
      const f = await s.put({ ...input("It started yesterday."), kind: "semantic", metadata: { fact: {
        version: "conversation-fact/v1", subjectId: "person:ada", assertionStatus: "asserted", sourceRecordIds: [support.id], sourceTurnIds: [], sourceSpans: []
      } } });
      const rows = await s.search(query("When did Ada start the pottery course?", { replyPromotion: true }));
      // An incomplete fact can only be brought in when its referenced visible source supplies
      // the requested antecedent. The source remains an ordinary counted result.
      expect(ids(rows)).toContain(support.id);
      expect(ids(rows)).toContain(f.id);
      expect(rows.find((row) => row.record.id === f.id)?.dialogueGroup?.recordIds).toContain(support.id);
      assertBudget(rows);
    });
    it("uses the same bounded pool through model selection and retains complete raw dialogue groups", async () => {
      const s = await store();
      const ask = await s.put(input("Ada: When did the pottery course start?", "Ada", "dialogue", 0));
      const reply = await s.put(input("Bora: Yesterday.", "Bora", "dialogue", 1));
      for (let i = 0; i < 125; i += 1) await s.put(input(`Ada pottery course note ${i}`, "Ada", "noise", i));
      let seen: MemorySelectionRequest | undefined;
      const rows = await s.search(query("When did Ada start the pottery course?", {
        replyPromotion: true, boundedQueryVariants: "quality", answerTimeSelection: true, selectionPool: 37
      }), { selector: { select: async (request) => {
        seen = request;
        const answer = request.candidates.find((row) => row.ref === reply.id);
        return { text: answer === undefined ? "" : `[${answer.id}]` };
      } } });
      expect(seen).toBeDefined();
      expect(seen!.candidates.length).toBeLessThanOrEqual(37);
      expect(ids(rows)).toContain(ask.id);
      expect(ids(rows)).toContain(reply.id);
      assertBudget(rows);
    });
    it("keeps exact, quoted and opaque lookup behavior identical with the option on", async () => {
      const s = await store();
      await s.put(input("What hobbies do Ada and Bora share?"));
      await s.put(input("opaque_83a9"));
      for (const [text, mode] of [["What hobbies do Ada and Bora share?", "exact"], ['"Ada and Bora"', "keyword"], ["opaque_83a9", "keyword"]] as const) {
        const q = query(text, { mode });
        expect(await s.search(q)).toEqual(await s.search({ ...q, retrieval: { ...q.retrieval, boundedQueryVariants: "off" } }));
      }
    });
    for (const text of ["When did TASK-QZ19 start?", "How many tasks did TASK-QZ19 finish?"]) {
      it(`preserves on/off parity for the non-hexadecimal hyphenated ID in ${text}`, async () => {
        const s = await store();
        const duplicateInput = { ...input("TASK-QZ19 start finish tasks."), kind: "semantic" as const,
          metadata: { fact: { version: "conversation-fact/v1", subjectId: "task:QZ19", assertionStatus: "asserted",
            sourceRecordIds: ["source-task"], sourceTurnIds: ["turn-task"], sourceSpans: [],
            eventTime: { value: "2023-10-03", granularity: "day" } } } };
        const first = await s.put(duplicateInput);
        const second = await s.put(duplicateInput);
        const off = query(text, { boundedQueryVariants: "off" });
        const baseline = await s.search(off);
        // An accidentally active candidate union deduplicates these exact facts; bypass must not.
        expect(ids(baseline)).toEqual(expect.arrayContaining([first.id, second.id]));
        for (const mode of ["fast", "quality"] as const) {
          const on = query(text, { boundedQueryVariants: mode });
          const before = JSON.stringify(on);
          const rows = await s.search(on);
          expect(rows).toEqual(baseline);
          expect(rows.every((row) => row.signals?.boundedVariant === undefined)).toBe(true);
          expect(JSON.stringify(on)).toBe(before);
          assertBudget(rows);
        }
      });
    }
    it("does not nominate hidden binding, scope, expired, superseded or positive-floor failures", async () => {
      const s = await store();
      const visible = await s.put(input("Ada pottery course started yesterday."));
      const hidden = await s.put({ ...input("Bora pottery course started yesterday."), workspaceId: "other" });
      const foreignAgent = await s.put({ ...input("Bora pottery course started yesterday."), agentId: "other-agent" });
      const expiring = input("Bora pottery course started yesterday.");
      const expired = await s.put({ ...expiring, metadata: { ...expiring.metadata, expiresAt: "2020-01-01T00:00:00Z" } });
      const superseded = await s.put(input("Bora pottery course started yesterday."));
      await s.put({ ...input("Bora pottery course was cancelled."), metadata: { supersedes: [superseded.id] } });
      const expiredFact = await s.put({ ...expiring, kind: "semantic", metadata: {
        ...expiring.metadata, expiresAt: "2020-01-01T00:00:00Z",
        fact: { version: "conversation-fact/v1", subjectId: "person:bora", assertionStatus: "asserted",
          sourceRecordIds: [expired.id], sourceSpans: [{ recordId: expired.id }] }
      } });
      for (const boundedQueryVariants of ["off", "fast", "quality"] as const) {
        const rows = await s.search({ ...query("When did Ada and Bora start the pottery course?", { boundedQueryVariants }), agentId: "this-agent" });
        expect(ids(rows), boundedQueryVariants).toContain(visible.id);
        for (const record of [hidden, foreignAgent, expired, expiredFact, superseded]) expect(ids(rows), boundedQueryVariants).not.toContain(record.id);
        expect(await s.search(query("When did Ada start pottery?", { boundedQueryVariants, minScore: 10000 }))).toEqual([]);
        assertBudget(rows);
      }
    });
    it("keeps async deletion authoritative after candidate union", async () => {
      const s = await store();
      const target = await s.put(input("Ada pottery course started yesterday."));
      await s.put(input("Ada pottery course finished today.", "Ada", "source-b"));
      let called = false;
      const rows = await s.search({ ...query("When did Ada start and finish the pottery course?", { answerTimeSelection: true }), limit: 1 }, {
        selector: { select: async (request) => {
          called = true;
          await s.delete(target.id);
          return { text: request.candidates.map((row) => `[${row.id}]`).join(" ") };
        } }
      });
      expect(called).toBe(true);
      expect(ids(rows)).not.toContain(target.id);
    });
  });
}
