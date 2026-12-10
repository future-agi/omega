import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { FileMemoryStore, InMemoryMemoryStore, buildContextPack, renderContextPack, type ContextPackBlockEntry } from "./stores/memory.js";
import { nominateMemoryDialogueGroups, takeMemoryDialogueGroups } from "./memory-reply-promotion.js";
import { rerankMemoryCandidates } from "./memory-selection-rerank.js";
import { buildMemorySelectionPrompt, selectMemoryCandidates, type MemorySelectionRequest } from "./memory-selection.js";
import type { MemoryQuery, MemoryRecord, MemoryRetrievalPolicy, MemorySearchResult } from "./types.js";

type MemoryRecordInput = Omit<MemoryRecord, "id" | "createdAt" | "updatedAt">;

const directories: string[] = [];
afterEach(async () => { await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });
const source = (turnIndex: number, sessionId = "source-session", conversationId = "conversation") => ({
  conversationId, sessionId, turnIndex, turnId: `turn-${turnIndex}`, speaker: "Ada", timestamp: "2023-05-25T13:14:00.000Z"
});
function input(content: string, turnIndex: number, sessionId?: string): MemoryRecordInput {
  return { scope: "workspace", workspaceId: "w", content, tags: [], importance: 0.5,
    metadata: { source: source(turnIndex, sessionId) } };
}
function raw(id: string, content: string, turnIndex: number): MemoryRecord {
  return { ...input(content, turnIndex), id, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" };
}
const hit = (record: MemoryRecord, score = 1): MemorySearchResult => ({ record, score });
const ids = (rows: readonly MemorySearchResult[]) => rows.map((row) => row.record.id);
const query = (retrieval: MemoryRetrievalPolicy = {}): MemoryQuery => ({
  text: "cobalt expedition destination", scopes: ["workspace"], workspaceId: "w", limit: 10,
  retrieval: { mode: "keyword", strategy: "off", replyPromotion: true, answerFromRecalledEvidence: true, ...retrieval }
});
function completeGroups(rows: readonly MemorySearchResult[]): void {
  expect(new Set(ids(rows)).size).toBe(rows.length);
  for (const row of rows) {
    if (row.dialogueGroup === undefined) continue;
    expect(row.dialogueGroup.recordIds.length).toBeLessThanOrEqual(3);
    for (const id of row.dialogueGroup.recordIds) expect(ids(rows)).toContain(id);
  }
}

for (const backend of ["memory", "file"] as const) {
  describe(`${backend}: source-qualified dialogue support`, () => {
    async function store() {
      const options = { embedder: null, lexical: false, graph: false, selector: null } as const;
      if (backend === "memory") return new InMemoryMemoryStore({ ...options, selector: undefined });
      const dir = await mkdtemp(path.join(tmpdir(), "memory-dialogue-"));
      directories.push(dir);
      return new FileMemoryStore(path.join(dir, "memory.json"), { embedder: null, lexical: false, graph: false });
    }
    async function seed(s: InMemoryMemoryStore | FileMemoryStore) {
      // The answer is deliberately inserted before its question, and has zero lexical overlap.
      const answer = await s.put(input("Bora: Reykjavik.", 1));
      const ask = await s.put(input("Ada: Cobalt expedition destination?", 0));
      for (let index = 0; index < 14; index += 1) {
        await s.put(input(`Cobalt expedition field note ${index}.`, 20 + index, "unrelated"));
      }
      return { ask, answer };
    }
    it("fetches an unscored reply from the already-visible set, not insertion order", async () => {
      const s = await store(), { ask, answer } = await seed(s);
      const off = await s.search(query({ replyPromotion: false }));
      expect(ids(off)).not.toContain(answer.id);
      const on = await s.search(query());
      expect(ids(on).slice(0, 2)).toEqual([ask.id, answer.id]);
      expect(on.find((row) => row.record.id === answer.id)?.score).toBe(0);
      expect(on.length).toBeLessThanOrEqual(10);
      completeGroups(on);
    });
    it("retains the same bounded group through fixed50, model100 and missing-selector fallback", async () => {
      const s = await store(), { ask, answer } = await seed(s);
      const fixed = await s.search(query({ selectionRerank: "deterministic-v1", selectionRerankPool: 50, answerTimeSelection: false }));
      let seen: MemorySelectionRequest | undefined;
      const selector = { select: async (request: MemorySelectionRequest) => {
        seen = request;
        const chosen = request.candidates.find((candidate) => candidate.ref === answer.id);
        return { text: `[${chosen?.id}]` };
      } };
      const selected = await s.search(query({ answerTimeSelection: true, selectionPool: 100 }), { selector });
      const fallback = await s.search(query({ answerTimeSelection: true, selectionPool: 100 }));
      expect(seen?.candidates.length).toBeLessThanOrEqual(100);
      const question = seen?.candidates.find((candidate) => candidate.ref === ask.id);
      expect(question?.supportIds?.length).toBe(2);
      for (const result of [fixed, selected, fallback]) {
        expect(result.length).toBeLessThanOrEqual(10);
        expect(ids(result)).toContain(ask.id);
        expect(ids(result)).toContain(answer.id);
        completeGroups(result);
        const pack = buildContextPack(result, { answerFromRecalledEvidence: true, maxEntries: 10, tokenBudget: 2048, strictBudget: true });
        expect(pack.entries.map((entry) => entry.record.id)).toContain(answer.id);
        expect(pack.totalEstimatedTokens).toBe(Math.ceil(renderContextPack(pack).length / 4));
        expect(pack.totalEstimatedTokens).toBeLessThanOrEqual(2048);
      }
    });
    it("uses a preceding source turn for an anaphoric reply", async () => {
      const s = await store();
      const answer = await s.put(input("Ada: It was the cobalt expedition destination.", 4));
      const antecedent = await s.put(input("Bora: Reykjavik.", 3));
      const result = await s.search(query());
      expect(ids(result)).toEqual([antecedent.id, answer.id]);
      completeGroups(result);
    });
    it("does not cross source session, conversation, binding or exact-lookup boundaries", async () => {
      const s = await store();
      const ask = await s.put(input("Ada: Cobalt expedition destination?", 0));
      const otherSession = await s.put(input("Bora: Reykjavik.", 1, "other-session"));
      const otherConversation = await s.put({ ...input("Bora: Oslo.", 1), metadata: { source: source(1, "source-session", "other-conversation") } });
      const hidden = await s.put({ ...input("Bora: Bergen.", 1), workspaceId: "elsewhere" });
      const result = await s.search(query());
      expect(ids(result)).toEqual([ask.id]);
      expect(ids(result)).not.toContain(otherSession.id);
      expect(ids(result)).not.toContain(otherConversation.id);
      expect(ids(result)).not.toContain(hidden.id);
      expect(result[0]?.dialogueGroup).toBeUndefined();
      await s.put(input("Bora: Helsinki.", 1));
      const exact = await s.search({ ...query(), text: "Cobalt expedition destination?", retrieval: { mode: "exact", replyPromotion: true } });
      expect(ids(exact)).toEqual([ask.id]);
      expect(exact[0]?.dialogueGroup).toBeUndefined();
    });
    it("honors a positive score floor instead of admitting a zero-score support", async () => {
      const s = await store(), { answer } = await seed(s);
      expect(ids(await s.search(query({ minScore: 1 })))).not.toContain(answer.id);
    });
    it("shows source time and explicit event time separately, leaving undated candidates undated", async () => {
      const s = await store();
      const dated = await s.put({ ...input("Cobalt expedition destination was Reykjavik.", 0), metadata: {
        source: source(0),
        fact: { version: 1, eventTime: { value: "2022-12", granularity: "month" } }
      } });
      const undated = await s.put({ scope: "workspace", workspaceId: "w",
        content: "Cobalt expedition destination remains uncertain.", tags: [], importance: 0.5 });
      let seen: MemorySelectionRequest | undefined;
      await s.search({ ...query({ answerTimeSelection: true, selectionPool: 50, replyPromotion: false }), limit: 1 }, {
        selector: { select: async (request) => { seen = request; return { text: "" }; } }
      });
      expect(seen?.candidates).toHaveLength(2);
      expect(seen?.candidates.find((candidate) => candidate.ref === dated.id)).toMatchObject({
        timestamp: "2023-05-25T13:14:00.000Z", timestampKind: "said-at", eventTime: "2022-12", eventGranularity: "month"
      });
      const withoutSourceDate = seen?.candidates.find((candidate) => candidate.ref === undated.id);
      expect(withoutSourceDate).toBeDefined();
      expect(withoutSourceDate?.timestamp).toBeUndefined();
      expect(withoutSourceDate?.timestampKind).toBeUndefined();
      expect(withoutSourceDate?.eventTime).toBeUndefined();
    });
    for (const mutation of ["delete", "change"] as const) {
      it(`drops the entire group after a support ${mutation} during selection`, async () => {
        const s = await store(), { ask, answer } = await seed(s);
        let mutationApplied = false;
        const result = await s.search(query({ answerTimeSelection: true }), { selector: {
          select: async (request) => {
            if (mutation === "delete") await s.delete(answer.id);
            else await s.applyConsolidationWrite({ ...answer, metadata: { ...answer.metadata, source: source(1, "changed-source") } });
            mutationApplied = true;
            return { text: request.candidates.map((candidate) => `[${candidate.id}]`).join(" ") };
          }
        } });
        expect(mutationApplied).toBe(true);
        expect(ids(result)).not.toContain(answer.id);
        expect(ids(result)).not.toContain(ask.id);
        expect(result.length).toBeLessThanOrEqual(10);
        expect(result.length).toBeGreaterThan(0);
        completeGroups(result);
      });
    }
  });
}

describe("bounded atomic dialogue groups", () => {
  it("caps nomination at three strong anchors, six supports and three raw records per group", () => {
    const records = Array.from({ length: 4 }, (_, index) => [
      raw(`q${index}`, "Ada: Cobalt expedition destination?", index * 10),
      raw(`r${index}`, "Bora: Reykjavik.", index * 10 + 1),
      raw(`s${index}`, "Bora: Northern coast.", index * 10 + 2)
    ]).flat();
    const anchors = records.filter((record) => record.id.startsWith("q")).map((record) => hit(record));
    const nominated = nominateMemoryDialogueGroups(anchors, records, 2);
    expect(nominated.filter((row) => row.score === 0)).toHaveLength(6);
    expect(new Set(nominated.flatMap((row) => row.dialogueGroup === undefined ? [] : [row.dialogueGroup.anchorId])).size).toBe(3);
    completeGroups(nominated);
    const radius1 = nominateMemoryDialogueGroups(anchors, records, 1);
    expect(radius1.filter((row) => row.score === 0)).toHaveLength(3);
    const fixed = rerankMemoryCandidates(nominated, "cobalt expedition destination", 50);
    completeGroups(takeMemoryDialogueGroups(fixed, 10));
    expect(takeMemoryDialogueGroups(fixed, 10).length).toBeLessThanOrEqual(10);
  });
  it("does not guess between duplicate source ordinals or fetch a derived fact as a raw neighbor", () => {
    const q = raw("q", "Ada: Cobalt expedition destination?", 0);
    const a = raw("a", "Bora: Reykjavik.", 1), b = raw("b", "Bora: Oslo.", 1);
    expect(ids(nominateMemoryDialogueGroups([hit(q)], [q, a, b]))).toEqual(["q"]);
    const fact = { ...a, metadata: { ...a.metadata, fact: { version: 1, sourceRecordIds: ["q"] } } };
    expect(ids(nominateMemoryDialogueGroups([hit(q)], [q, fact]))).toEqual(["q"]);
  });
  it("drops an over-cut group as a whole and still considers later singletons", () => {
    const q = raw("q", "Ada: Destination?", 0), a = raw("a", "Bora: Reykjavik.", 1);
    const group = nominateMemoryDialogueGroups([hit(q)], [q, a]);
    const singleton = hit(raw("x", "Short standalone answer.", 9));
    expect(ids(takeMemoryDialogueGroups([...group, singleton], 1))).toEqual(["x"]);
    const reranked = rerankMemoryCandidates([singleton, ...group], "destination", 2);
    completeGroups(reranked);
    expect(new Set(ids(reranked))).toEqual(new Set(["x", "q", "a"]));
  });
  it("offers compact group labels to selection and enforces atomic live membership", async () => {
    const candidates = [
      { id: "m1", content: "Where?", supportIds: ["m1", "m2"], timestamp: "2023-05-25", eventTime: "2022-12-01" },
      { id: "m2", content: "Reykjavik.", supportIds: ["m1", "m2"] },
      { id: "m3", content: "Standalone answer." },
      { id: "m4", content: "Another answer." }
    ];
    const prompt = buildMemorySelectionPrompt({ query: "where", candidates, limit: 2 });
    expect(prompt).toContain('"supportIds":["m1","m2"]');
    expect(prompt).toContain('"eventTime":"2022-12-01"');
    expect(prompt).toContain("Every raw memory consumes one slot");
    const rows = candidates.map((candidate) => ({ id: candidate.id, candidate, row: candidate.id }));
    const selected = await selectMemoryCandidates({ select: async () => ({ text: "[m2]" }) },
      { query: "where", limit: 2 }, rows, (row) => row);
    expect(selected).toEqual(["m1", "m2"]);
    const changed = await selectMemoryCandidates({ select: async () => ({ text: "[m1] [m2]" }) },
      { query: "where", limit: 2 }, rows, (row) => row, { live: (row) => row !== "m2" });
    expect(changed).toEqual(["m3", "m4"]);
  });
});

describe("rendered-budget group packing", () => {
  function sharedBlock(id: string, content: string): ContextPackBlockEntry {
    return { citation: `block:${id}`, reason: "test shared block", estimatedTokens: 1, block: {
      id, label: "Shared context", content, scope: "workspace", workspaceId: "w", agentIds: [], tags: [],
      readOnly: true, version: 1, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z"
    } };
  }
  it.each([0, 1, 2, 3])("rounds the complete rendering once with suffix length %i", (suffixLength) => {
    const suffix = "x".repeat(suffixLength);
    for (const blocks of [[], [sharedBlock("a", `Shared context.${suffix}`), sharedBlock("b", "Second block.")]]) {
      for (const count of [0, 1, 4]) {
        const rows = Array.from({ length: count }, (_, i) => hit(raw(`round-${i}`, `Evidence ${i}.${suffix}`, i)));
        const pack = buildContextPack(rows, { answerFromRecalledEvidence: true, blocks, strictBudget: true });
        const expected = Math.ceil(renderContextPack(pack).length / 4);
        expect(pack.entries).toHaveLength(count);
        expect(pack.totalEstimatedTokens).toBe(expected);
        expect(pack.overflowTokens).toBe(0);
        const exact = buildContextPack(rows, { answerFromRecalledEvidence: true, blocks, strictBudget: true, tokenBudget: expected });
        expect(exact.entries).toHaveLength(count);
        expect(exact.totalEstimatedTokens).toBe(expected);
        expect(exact.overflowTokens).toBe(0);
      }
    }
  });
  it("reports mandatory-block overflow even with a strict empty record pack", () => {
    const block = sharedBlock("mandatory", "Required shared context.");
    const pack = buildContextPack([hit(raw("omitted", "Evidence.", 0))], { answerFromRecalledEvidence: true,
      blocks: [block], strictBudget: true, tokenBudget: 1
    });
    expect(pack.entries).toHaveLength(0);
    expect(pack.blocks).toHaveLength(1);
    expect(pack.omitted).toBe(1);
    // The omitted-memories notice follows the blocks and is outside the budget: the reported size leaves it out.
    const text = renderContextPack({ ...pack, omitted: 0 });
    expect(text).toBe("Memory context:\nShared core memory:\n- [block:mandatory] [workspace/Shared context] (read-only) Required shared context.");
    expect(renderContextPack(pack)).toBe(`${text}\nOmitted memories due to budget: 1`);
    expect(pack.totalEstimatedTokens).toBe(Math.ceil(text.length / 4));
    expect(pack.overflowTokens).toBe(pack.totalEstimatedTokens - 1);
  });
  it("keeps a fitting atomic group after an oversized group when blocks consume budget", () => {
    const blocks = [sharedBlock("a", "Shared context.")];
    const first = hit(raw("first", "First answer.", 20));
    const bigQuestion = raw("big-q", "Ada: Destination?", 0), bigAnswer = raw("big-a", "Bora: " + "x".repeat(5000), 1);
    const oversized = nominateMemoryDialogueGroups([hit(bigQuestion)], [bigQuestion, bigAnswer]);
    const question = raw("small-q", "Ada: Destination?", 30), answer = raw("small-a", "Bora: Reykjavik.", 31);
    const later = nominateMemoryDialogueGroups([hit(question)], [question, answer]);
    const expected = buildContextPack([first, ...later], { answerFromRecalledEvidence: true, blocks, strictBudget: true });
    const packed = buildContextPack([first, ...oversized, ...later], { answerFromRecalledEvidence: true,
      blocks, strictBudget: true, tokenBudget: expected.totalEstimatedTokens, maxEntries: 10
    });
    expect(packed.entries.map((entry) => entry.record.id)).toEqual(["first", "small-q", "small-a"]);
    // Same kept rows; the packed context also ends with the omitted-memories notice, which is outside the budget.
    expect(renderContextPack(packed)).toBe(`${renderContextPack(expected)}\nOmitted memories due to budget: 2`);
    expect(packed.totalEstimatedTokens).toBe(Math.ceil(renderContextPack({ ...packed, omitted: 0 }).length / 4));
    expect(packed.omitted).toBe(2);
    expect(packed.overflowTokens).toBe(0);
  });
  it("does not reread earlier accepted content while considering later entries", () => {
    const reads = Array<number>(12).fill(0);
    const rows = reads.map((_, index) => {
      const record = raw(`read-${index}`, "Same content.", index);
      Object.defineProperty(record, "content", { enumerable: true, get: () => {
        reads[index] = reads[index]! + 1;
        return "Same content.";
      } });
      return hit(record);
    });
    const pack = buildContextPack(rows, { answerFromRecalledEvidence: true });
    expect(pack.entries).toHaveLength(rows.length);
    expect(reads[0]).toBeGreaterThan(0);
    // Fingerprinting may also read each entry; it must not depend on position in the pack.
    expect(new Set(reads).size).toBe(1);
    expect(pack.totalEstimatedTokens).toBe(Math.ceil(renderContextPack(pack).length / 4));
  });
  it("does not rerender shared blocks for every candidate", () => {
    function blockReads(recordCount: number): number {
      let reads = 0;
      const block = sharedBlock("shared", "Same content.");
      Object.defineProperty(block.block, "content", { enumerable: true, get: () => {
        reads += 1;
        return "Same content.";
      } });
      const rows = Array.from({ length: recordCount }, (_, index) => hit(raw(`row-${index}`, "Evidence.", index)));
      const pack = buildContextPack(rows, { answerFromRecalledEvidence: true, blocks: [block] });
      expect(pack.entries).toHaveLength(recordCount);
      return reads;
    }
    const empty = blockReads(0);
    expect(empty).toBeGreaterThan(0);
    expect(blockReads(12)).toBe(empty);
  });
  it("skips an oversized noninitial group without hiding a later fitting answer", () => {
    const first = hit(raw("first", "First answer.", 20));
    const q = raw("q", "Ada: Destination?", 0), a = raw("a", "Bora: " + "x".repeat(5000), 1);
    const group = nominateMemoryDialogueGroups([hit(q)], [q, a]);
    const last = hit(raw("last", "Later useful answer.", 30));
    const budget = buildContextPack([first, last], { answerFromRecalledEvidence: true, strictBudget: true }).totalEstimatedTokens;
    const pack = buildContextPack([first, ...group, last], { answerFromRecalledEvidence: true, tokenBudget: budget, strictBudget: true });
    expect(pack.entries.map((entry) => entry.record.id)).toEqual(["first", "last"]);
    expect(pack.omitted).toBe(2);
    expect(pack.overflowTokens).toBe(0);
    expect(pack.totalEstimatedTokens).toBe(Math.ceil(renderContextPack({ ...pack, omitted: 0 }).length / 4));
  });
  it("reports the legacy first-group overflow and offers a strict-budget control", () => {
    const q = raw("q", "Ada: Destination?", 0), a = raw("a", "Bora: " + "x".repeat(500), 1);
    const group = nominateMemoryDialogueGroups([hit(q)], [q, a]);
    const fallback = buildContextPack(group, { answerFromRecalledEvidence: true, tokenBudget: 1 });
    expect(fallback.entries).toHaveLength(2);
    expect(fallback.overflowTokens).toBe(fallback.totalEstimatedTokens - 1);
    const strict = buildContextPack(group, { answerFromRecalledEvidence: true, tokenBudget: 1, strictBudget: true });
    expect(strict.entries).toHaveLength(0);
    expect(strict.overflowTokens).toBe(0);
    // Nothing fits, yet the context still says how many memories the budget omitted; the notice is outside the budget.
    expect(renderContextPack(strict)).toBe("Memory context:\nOmitted memories due to budget: 2");
    expect(strict.totalEstimatedTokens).toBe(0);
  });
  it("includes citations, source timing and the full header in its estimate", () => {
    const row = hit(raw("citation-with-long-identity", "Yesterday.", 0));
    const measured = buildContextPack([row], { answerFromRecalledEvidence: true, strictBudget: true });
    expect(measured.totalEstimatedTokens).toBe(Math.ceil(renderContextPack(measured).length / 4));
    expect(measured.totalEstimatedTokens).toBeGreaterThan(Math.ceil(row.record.content.length / 4));
    const short = buildContextPack([row], { answerFromRecalledEvidence: true, strictBudget: true, tokenBudget: measured.totalEstimatedTokens - 1 });
    expect(short.entries).toHaveLength(0);
  });
});
