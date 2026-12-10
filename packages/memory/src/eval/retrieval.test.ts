/** Retrieval runner: skip rules, oracle/shuffle baselines, a real store ranker, and the aggregations. */
import { describe, expect, it, vi } from "vitest";
import { InMemoryMemoryStore } from "../stores/memory.js";
import type { MemoryRetrievalPolicy } from "../types.js";
import { answerAll } from "./answering.js";
import { ingestCorpus } from "./ingest.js";
import { aggregate, aggregateByStrategy, aggregateByType, memoryStoreRanker, oracleRanker, runRetrieval, shuffleRanker } from "./retrieval.js";
import type { MemoryEvalDataset } from "./types.js";

const corpus = ["alpha", "bravo", "charlie", "delta", "echo", "foxtrot"].map((w, i) => ({
  id: `D1:${i + 1}`,
  text: `The ${w} team shipped the ${w} release in zone ${w}.`,
  sessionId: "D1"
}));
const dataset: MemoryEvalDataset = {
  benchmarkId: "t",
  split: "s",
  source: "u",
  granularity: "turn",
  corpus,
  questions: [
    { id: "q1", text: "Which team shipped the charlie release?", goldAnswer: "charlie", questionType: "single-hop", evidenceIds: ["D1:3"] },
    { id: "q2", text: "Who shipped alpha and echo?", goldAnswer: "x", questionType: "multi-hop", evidenceIds: ["D1:1", "D1:5"] },
    { id: "abs", text: "Never asked?", goldAnswer: "", questionType: "adversarial", evidenceIds: [], abstention: true },
    { id: "noev", text: "No labels?", goldAnswer: "x", questionType: "single-hop", evidenceIds: [] },
    { id: "excl", text: "Dangling?", goldAnswer: "x", questionType: "temporal", evidenceIds: ["D1:2"], retrievalExcludedReason: "retrieval-only: dangling" }
  ]
};

describe("runRetrieval", () => {
  it("skips abstention, unlabeled and adapter-excluded questions, each with its reason", async () => {
    const out = await runRetrieval(oracleRanker(), dataset, { cutoffs: [1, 3] });
    expect(out.results.map((r) => r.questionId)).toEqual(["q1", "q2"]);
    expect(out.skipped.map((s) => [s.questionId, s.reason.slice(0, 20)])).toEqual([
      ["abs", "abstention question "],
      ["noev", "no usable evidence l"],
      ["excl", "retrieval-only: dang"]
    ]);
  });
  it("oracle ranks evidence first: recallAll@1 is 1 for the single-evidence question and 0 for two-evidence; @3 both 1", async () => {
    const out = await runRetrieval(oracleRanker(), dataset, { cutoffs: [1, 3] });
    const at = (q: string, k: number) => out.results.find((r) => r.questionId === q)?.metrics.find((m) => m.k === k);
    expect(at("q1", 1)).toMatchObject({ recallAll: 1, ndcgAny: 1, reciprocalRank: 1 });
    expect(at("q2", 1)).toMatchObject({ recallAny: 1, recallAll: 0 });
    expect(at("q2", 3)).toMatchObject({ recallAll: 1 });
    expect(aggregate(out.results, "turn", 3, "recallAll")).toEqual({ value: 1, n: 2 });
    expect(aggregate(out.results, "turn", 1, "recallAll")).toEqual({ value: 0.5, n: 2 });
    expect(aggregateByType(out.results, "turn", 1, "recallAll")).toEqual(
      expect.arrayContaining([
        { type: "single-hop", value: 1, n: 1 },
        { type: "multi-hop", value: 0, n: 1 }
      ])
    );
    expect(aggregateByStrategy(out.results, "turn", 1, "recallAny").reduce((s, r) => s + r.n, 0)).toBe(2);
    expect(out.rankings[0]?.rankedIds).toHaveLength(corpus.length);
  });
  it("a partial ranker is padded with the rest of the corpus in natural order, and returnedCount records what it really returned", async () => {
    const half = { label: "half", rank: async () => ["D1:6"] };
    const out = await runRetrieval(half, dataset, { cutoffs: [1] });
    expect(out.rankings[0]).toMatchObject({ returnedCount: 1, rankedIds: ["D1:6", "D1:1", "D1:2", "D1:3", "D1:4", "D1:5"] });
  });
  it("session rollup adds a session-granularity result per question", async () => {
    const out = await runRetrieval(oracleRanker(), dataset, { cutoffs: [1], sessionRollup: true });
    expect(out.results.filter((r) => r.granularity === "session")).toHaveLength(2);
    expect(aggregate(out.results, "session", 1, "recallAny").n).toBe(2);
    expect(aggregate(out.results, "turn", 99, "recallAny")).toEqual({ value: 0, n: 0 });
  });
});

describe("shuffleRanker", () => {
  it("is a deterministic permutation, differs between questions and seeds", async () => {
    const [q1, q2] = dataset.questions as [(typeof dataset.questions)[number], (typeof dataset.questions)[number]];
    const a = await shuffleRanker(7).rank(q1, dataset);
    expect(await shuffleRanker(7).rank(q1, dataset)).toEqual(a);
    expect([...a].sort()).toEqual(corpus.map((c) => c.id).sort());
    expect(await shuffleRanker(7).rank(q2, dataset)).not.toEqual(a);
    expect(await shuffleRanker(8).rank(q1, dataset)).not.toEqual(a);
    expect(shuffleRanker(7).label).toBe("seeded-shuffle(7)");
  });
  it("is near chance: over many questions the mean recallAny@1 sits near evidence/corpus", async () => {
    const many: MemoryEvalDataset = {
      ...dataset,
      questions: Array.from({ length: 300 }, (_, i) => ({ id: `s${i}`, text: "x", goldAnswer: "x", questionType: "t", evidenceIds: ["D1:1"] }))
    };
    const out = await runRetrieval(shuffleRanker(1), many, { cutoffs: [1] });
    const r = aggregate(out.results, "turn", 1, "recallAny").value;
    expect(r).toBeGreaterThan(1 / 6 - 0.08);
    expect(r).toBeLessThan(1 / 6 + 0.08);
  });
});

describe("memoryStoreRanker over a real in-memory store", () => {
  it("lexical search finds the labelled evidence at rank 1 and maps records back to corpus ids", async () => {
    const store = new InMemoryMemoryStore({ lexical: true });
    const res = await ingestCorpus(store, corpus, { scope: "workspace", workspaceId: "w", runId: "r" });
    expect(res).toMatchObject({ written: 6, lost: [] });
    const ranker = memoryStoreRanker(store, { label: "mem", query: { scopes: ["workspace"], workspaceId: "w" } });
    const out = await runRetrieval(ranker, dataset, { cutoffs: [1] });
    const q1 = out.results.find((r) => r.questionId === "q1");
    expect(q1?.metrics[0]).toMatchObject({ recallAll: 1, reciprocalRank: 1 });
    expect(out.rankings.find((r) => r.questionId === "q1")?.returnedCount).toBeGreaterThan(0);
  });

  it("preserves sparse answer IDs through retrieval without shortening the metrics ranking", async () => {
    const select = vi.fn(async () => ({ text: "[m2]" }));
    const store = new InMemoryMemoryStore({ embedder: null, lexical: true, selector: { select } });
    await ingestCorpus(store, corpus, { scope: "workspace", workspaceId: "w", runId: "r" });
    const query = { scopes: ["workspace" as const], workspaceId: "w", now: "2030-01-01T00:00:00Z" };
    const raw = await memoryStoreRanker(store, { label: "raw", query }).rank(dataset.questions[0]!, dataset);
    expect([...raw].sort()).toEqual(corpus.map(item => item.id));
    const full = [raw[1]!, raw[0]!, ...raw.slice(2)]; // m2 is named; m1 is the protected retrieval head.
    const question = { ...dataset.questions[0]!, evidenceIds: [full[5]!] }; // score evidence outside the answer window
    const run = async (retrieval: MemoryRetrievalPolicy) => {
      select.mockClear();
      const ranker = memoryStoreRanker(store, { label: "mem", query: { ...query, retrieval }, headLimit: 4 });
      const out = await runRetrieval(ranker, { ...dataset, questions: [question] }, { cutoffs: [4, 6] });
      expect(select).toHaveBeenCalledTimes(1);
      const ranking = out.rankings[0]!;
      expect(ranking).toMatchObject({ rankedIds: full, returnedCount: 6 });
      expect(out.results[0]!.metrics.map(m => m.recallAny)).toEqual([0, 1]);

      // The benchmark hands this answer-only stream to answerAll; metrics still use the full stream.
      const rankedIds = ranking.answerIds ?? ranking.rankedIds;
      const complete = vi.fn(async (_request: { prompt: string }) => "Answer: charlie");
      const [attempt] = await answerAll({ id: "scripted", complete }, [{ question, rankedIds, corpus }], { contextK: 4 });
      expect(complete).toHaveBeenCalledTimes(1);
      return { ranking, attempt, prompt: complete.mock.calls[0]![0].prompt };
    };

    const base = { answerTimeSelection: true, selectionPool: 6 };
    const control = await run(base);
    expect(control.ranking).not.toHaveProperty("answerIds");
    expect(control.attempt?.contextIds).toEqual(full.slice(0, 4));
    const getter = vi.fn(() => true);
    for (const off of [
      { ...base, selectionNoPad: false },
      Object.assign(Object.create({ selectionNoPad: true }), base),
      Object.defineProperty({ ...base }, "selectionNoPad", { enumerable: true, get: getter })
    ]) {
      const result = await run(off);
      expect(result.ranking).not.toHaveProperty("answerIds");
      expect(result.prompt).toBe(control.prompt);
      expect(result.attempt).toStrictEqual(control.attempt);
    }
    expect(getter).not.toHaveBeenCalled();

    const on = await run(Object.defineProperty({ ...base }, "selectionNoPad", { value: true }));
    expect(on.attempt?.contextIds).toEqual(full.slice(0, 2));
    expect(on.ranking.answerIds).toEqual(full.slice(0, 2));
    for (const item of corpus) {
      expect(on.prompt.includes(item.text)).toBe(full.slice(0, 2).includes(item.id));
    }
  });

  it("with answer-time selection on and a head budget, the head is the selector's pick and the tail is the full ranking", async () => {
    let calls = 0;
    // The selector names the last pool label first, so the head order differs from retrieval order.
    const selector = {
      id: "scripted",
      async select(request: { readonly candidates: readonly { readonly id: string }[] }) {
        calls += 1;
        return { text: [...request.candidates].reverse().map((c) => c.id).join(", ") };
      }
    };
    const store = new InMemoryMemoryStore({ lexical: true, selector });
    await ingestCorpus(store, corpus, { scope: "workspace", workspaceId: "w", runId: "r" });
    const query = { scopes: ["workspace" as const], workspaceId: "w", retrieval: { answerTimeSelection: true, selectionPool: 6 } };
    const selecting = memoryStoreRanker(store, { label: "s", query, headLimit: 2 });
    const ranked = await selecting.rank(dataset.questions[0]!, dataset);
    expect(calls).toBe(1);
    expect(ranked).toHaveLength(corpus.length);
    expect(new Set(ranked).size).toBe(corpus.length);
    const noHead = memoryStoreRanker(store, { label: "s", query });
    const before = calls;
    await noHead.rank(dataset.questions[0]!, dataset);
    expect(calls).toBe(before);
  });
});

describe("memoryTimestampMs", () => {
  it("turns a LoCoMo session stamp into the instant it names", async () => {
    const { memoryTimestampMs } = await import("./ingest.js");
    expect(new Date(memoryTimestampMs("1:56 pm on 8 May, 2023")!).toISOString()).toBe("2023-05-08T13:56:00.000Z");
    expect(new Date(memoryTimestampMs("12:05 am on 31 December, 2023")!).toISOString()).toBe("2023-12-31T00:05:00.000Z");
    expect(memoryTimestampMs("not a date")).toBeUndefined();
    expect(memoryTimestampMs(undefined)).toBeUndefined();
  });
});

it("keeps the evidence gate grounded when only the unselected metrics tail names the subject", async () => {
  const { DIRECT_ANSWERER_PROMPT_EVIDENCE, DIRECT_ANSWERER_PROMPT_GROUNDED } = await import("./answer-format.js");
  const rows = [
    { id: "head", text: "Shipping label: parcel color pending." },
    { id: "pick", text: "Unmarked parcel with blank shipping label." },
    { id: "subject", text: "Mira marked her parcel blue." },
    { id: "other", text: "Spare parcel." }
  ].map(row => ({ ...row, sessionId: "s" }));
  const question = { id: "gate", text: "What color did Mira choose for the shipping label on the parcel?",
    questionType: "single-hop", goldAnswer: "blue", evidenceIds: ["subject"] };
  const fixture = { ...dataset, corpus: rows, questions: [question] };
  // Distinct keyword overlap (4, 3, 2, 1) fixes the raw order without relying on ties or a provider.
  const select = vi.fn(async () => ({ text: "[m2]" }));
  const store = new InMemoryMemoryStore({ lexical: false, embedder: null, selector: { select } });
  await ingestCorpus(store, rows, { scope: "workspace", workspaceId: "w", runId: "gate" });
  const base: MemoryRetrievalPolicy = { mode: "keyword", strategy: "off", answerTimeSelection: true, selectionPool: 4 };
  const run = async (retrieval: MemoryRetrievalPolicy) => {
    const ranker = memoryStoreRanker(store, { label: "gate", headLimit: 3, query: { scopes: ["workspace"], workspaceId: "w", retrieval } });
    const out = await runRetrieval(ranker, fixture, { cutoffs: [2, 4] });
    const ranking = out.rankings[0]!;
    expect(ranking).toMatchObject({ rankedIds: ["pick", "head", "subject", "other"], returnedCount: 4 });
    expect(out.results[0]!.metrics).toEqual([
      { k: 2, recallAny: 0, recallAll: 0, ndcgAny: 0, reciprocalRank: 0 },
      // The sole gold item is rank 3: LongMemEval's dcg divides by log2(rank), not textbook log2(rank + 1); ideal DCG is 1.
      { k: 4, recallAny: 1, recallAll: 1, ndcgAny: 1 / Math.log2(3), reciprocalRank: 1 / 3 }
    ]);
    const complete = vi.fn(async (_request: { prompt: string }) => "no information available");
    const [attempt] = await answerAll({ id: "scripted", complete },
      [{ question, rankedIds: ranking.answerIds ?? ranking.rankedIds, corpus: rows }],
      { contextK: 3, answerFromRecalledEvidence: true });
    expect(complete).toHaveBeenCalledTimes(1);
    return { ranking, attempt, prompt: complete.mock.calls[0]![0].prompt };
  };

  const off = await run(base);
  expect(off.ranking).not.toHaveProperty("answerIds");
  expect(off.attempt).toMatchObject({ contextIds: ["pick", "head", "subject"], evidenceGate: "evidence" });
  expect(off.prompt.startsWith(DIRECT_ANSWERER_PROMPT_EVIDENCE)).toBe(true);
  expect(off.prompt).toContain(rows[2]!.text);

  const on = await run({ ...base, selectionNoPad: true });
  expect(select).toHaveBeenCalledTimes(2);
  expect(on.ranking.answerIds).toEqual(["pick", "head"]);
  expect(on.attempt).toMatchObject({ contextIds: ["pick", "head"], evidenceGate: "grounded-no-support" });
  expect(on.prompt.startsWith(DIRECT_ANSWERER_PROMPT_GROUNDED)).toBe(true);
  expect(on.prompt).not.toContain(rows[2]!.text);
});
