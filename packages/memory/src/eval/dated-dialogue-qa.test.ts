import { expect, it, vi } from "vitest";
import { InMemoryMemoryStore } from "../stores/memory.js";
import { answerQuestion } from "./answering.js";
import { buildLongMemEvalDatasets, type LongMemEvalRawQuestion } from "./dataset-longmemeval.js";
import { ingestCorpus } from "./ingest.js";
import { memoryStoreRanker } from "./retrieval.js";
import type { MemoryEvalDataset } from "./types.js";

const granularities = ["turn", "session"] as const;
const stamp = "2023/05/08 (Monday) 13:56";
const referenceDate = "2023/06/01";
const title = "  The Left Hand of Darkness\nby Ursula K. Le Guin  ";
const qaOptions = (granularity: "turn" | "session") => ({
  source: "synthetic-dialogue", split: "fixture", granularity, datedDialogueQA: true
});

function dialogue(): LongMemEvalRawQuestion {
  return {
    question_id: "raw-answer-q", question_type: "assistant_previnfo", answer: "secret-gold",
    question: "What title did the assistant suggest?", question_date: referenceDate,
    haystack_session_ids: ["answer_a", "noise", "answer_b", "undated"],
    answer_session_ids: ["answer_a"], haystack_dates: [stamp, "ignored date", ""],
    haystack_sessions: [
      [{ role: "assistant", content: title, has_answer: true },
        { role: "tool", content: "unsupported", has_answer: true },
        { role: "user", content: "ok", has_answer: false }],
      [{ role: "system", content: "not dialogue" }, { content: "no role" }],
      [{ role: "assistant", content: "Another title" }, { role: "user" }],
      [{ role: "user", content: "undated reply" }]
    ]
  };
}

async function captureAnswer(dataset: MemoryEvalDataset, rankedIds: readonly string[]) {
  const complete = vi.fn(async (_input: { readonly system?: string; readonly prompt: string }) => "fixture response");
  const attempt = await answerQuestion(
    { id: "capturing-stub", complete }, dataset.questions[0]!, rankedIds, dataset.corpus,
    { contextK: dataset.corpus.length, typedResolutionBeforeRefusal: false }
  );
  expect(complete).toHaveBeenCalledTimes(1);
  expect(attempt.contextIds).toHaveLength(rankedIds.length);
  return complete.mock.calls[0]![0];
}

// Deterministic seam simulation, not a retrieval-quality or provider result. Each call gets a new
// isolated store; only search/completion are stubbed, not ingestion, the ranker or the answerer.
async function captureQA(dataset: MemoryEvalDataset) {
  const store = new InMemoryMemoryStore();
  const workspaceId = dataset.corpusScopeKey!;
  expect(await ingestCorpus(store, dataset.corpus, {
    scope: "workspace", workspaceId, runId: "qa-fixture"
  })).toMatchObject({ written: dataset.corpus.length, lost: [] });
  const records = await store.list("workspace");
  expect(records.map((record) => record.metadata?.evalItemId).sort())
    .toEqual(dataset.corpus.map((item) => item.id).sort());
  const byItem = new Map(records.map((record) => [record.metadata?.evalItemId, record]));
  const fixedResults = dataset.corpus.map((item) => ({ record: byItem.get(item.id)!, score: 1 }));
  const search = vi.spyOn(store, "search").mockImplementation(async (query) => fixedResults.slice(0, query.limit));
  const ranker = memoryStoreRanker(store, {
    label: "stubbed-search", headLimit: 1,
    query: { scopes: ["workspace"], workspaceId, retrieval: { strategy: "off", answerTimeSelection: true } }
  });
  // runRetrieval deliberately cannot serve unlabeled QA: it skips empty evidence before ranking.
  const ranked = await ranker.rank(dataset.questions[0]!, dataset);
  expect(ranked).toEqual(dataset.corpus.map((item) => item.id));
  expect(search.mock.calls).toEqual([
    [{ scopes: ["workspace"], workspaceId, retrieval: { strategy: "off", answerTimeSelection: true },
      text: dataset.questions[0]!.text, limit: Math.min(1, dataset.corpus.length) }],
    [{ scopes: ["workspace"], workspaceId, retrieval: { strategy: "off", answerTimeSelection: false },
      text: dataset.questions[0]!.text, limit: dataset.corpus.length }]
  ]);
  const completion = await captureAnswer(dataset, ranked);
  return { search: search.mock.calls, completion };
}

it("retains assistant-only titles and a short user reply at both granularities", async () => {
  for (const granularity of granularities) {
    // A structurally compatible variable keeps the RED test runnable with the old public signature.
    const options = qaOptions(granularity);
    const datasets = buildLongMemEvalDatasets([dialogue()], options);
    expect(datasets).toHaveLength(1);
    const dataset = datasets[0]!;
    const turnCorpus = [
      { id: "qa-q1:s1:t1", text: `Assistant: ${title}`, sessionId: "qa-q1:s1", timestamp: stamp, speaker: "assistant", kind: "episodic" },
      { id: "qa-q1:s1:t3", text: "User: ok", sessionId: "qa-q1:s1", timestamp: stamp, speaker: "user", kind: "episodic" },
      { id: "qa-q1:s3:t1", text: "Assistant: Another title", sessionId: "qa-q1:s3", timestamp: "", speaker: "assistant", kind: "episodic" },
      { id: "qa-q1:s3:t2", text: "User: ", sessionId: "qa-q1:s3", timestamp: "", speaker: "user", kind: "episodic" },
      { id: "qa-q1:s4:t1", text: "User: undated reply", sessionId: "qa-q1:s4", speaker: "user", kind: "episodic" }
    ];
    const sessionCorpus = [
      { id: "qa-q1:s1", text: `Assistant: ${title}\nUser: ok`, sessionId: "qa-q1:s1", timestamp: stamp, kind: "episodic" },
      { id: "qa-q1:s3", text: "Assistant: Another title\nUser: ", sessionId: "qa-q1:s3", timestamp: "", kind: "episodic" },
      { id: "qa-q1:s4", text: "User: undated reply", sessionId: "qa-q1:s4", kind: "episodic" }
    ];
    expect(dataset).toStrictEqual({
      benchmarkId: "longmemeval-dated-dialogue-qa-v1", source: options.source, split: options.split,
      granularity, corpus: granularity === "turn" ? turnCorpus : sessionCorpus,
      questions: [{ id: "qa-q1", text: "What title did the assistant suggest?", goldAnswer: "",
        questionType: "unlabeled", evidenceIds: [], referenceDate }], corpusScopeKey: "qa-q1"
    });
    // Reversing retrieval is intentional: source turn order is not a reader tie-breaking promise.
    const { prompt } = await captureAnswer(dataset, dataset.corpus.map((item) => item.id).reverse());
    expect(prompt).toContain(`(${stamp}) Assistant: ${title}`);
    expect(prompt).toContain("User: ok");
    expect(prompt).toContain(`Today's date for this question is ${referenceDate}.`);
    expect(prompt).not.toContain("unsupported");
    if (granularity === "session") expect(prompt).toContain(`Assistant: ${title}\nUser: ok`);
  }
});

it("serves identical opaque QA inputs after every answer label and answer-bearing source ID changes", async () => {
  const entries: LongMemEvalRawQuestion[] = [dialogue(), {
    question: "What was said only here?", haystack_sessions: [[{ role: "assistant", content: "ISOLATED second row" }]]
  }, { question_id: "empty_abs", question: "What was never said?", haystack_sessions: [] }];
  const mutated = entries.map((entry, q) => ({
    ...entry, question_id: q === 0 ? "changed_abs" : `changed-${q}`, question_type: "changed-type",
    answer: "changed-secret-gold", answer_session_ids: ["changed-answer-session"],
    haystack_session_ids: (entry.haystack_sessions ?? []).map((_, s) => `changed-answer-${s}`),
    haystack_sessions: (entry.haystack_sessions ?? []).map((session) => session.map((turn) => ({
      ...turn, has_answer: turn.has_answer !== true
    })))
  }));
  const forbidden = ["question_id", "question_type", "answer", "answer_session_ids", "haystack_session_ids"];
  const poison = vi.fn(() => { throw new Error("forbidden label read"); });
  const poisoned = entries.map((entry) => {
    const copy = { ...entry, haystack_sessions: (entry.haystack_sessions ?? []).map((session) => session.map((turn) => {
      const copiedTurn = { ...turn };
      Object.defineProperty(copiedTurn, "has_answer", { get: poison, enumerable: true });
      if (turn.role !== "user" && turn.role !== "assistant") {
        Object.defineProperty(copiedTurn, "content", { get: poison, enumerable: true });
      }
      return copiedTurn;
    })) };
    for (const field of forbidden) Object.defineProperty(copy, field, { get: poison, enumerable: true });
    return copy;
  });
  for (const granularity of granularities) {
    const options = qaOptions(granularity);
    const baseline = buildLongMemEvalDatasets(entries, options);
    const changed = buildLongMemEvalDatasets(mutated, options);
    expect(JSON.stringify(changed)).toBe(JSON.stringify(baseline));
    const trapped = buildLongMemEvalDatasets(poisoned, options);
    expect(JSON.stringify(trapped)).toBe(JSON.stringify(baseline));
    expect(poison).not.toHaveBeenCalled();
    expect(baseline.map((dataset) => dataset.corpusScopeKey)).toEqual(["qa-q1", "qa-q2", "qa-q3"]);
    for (const [q, dataset] of baseline.entries()) {
      expect(dataset.questions).toStrictEqual([{
        id: `qa-q${q + 1}`, text: entries[q]!.question, goldAnswer: "", questionType: "unlabeled", evidenceIds: [],
        ...(q === 0 ? { referenceDate } : {})
      }]);
      expect(Object.keys(dataset).sort()).toEqual(["benchmarkId", "corpus", "corpusScopeKey", "granularity", "questions", "source", "split"]);
      expect(dataset.corpus.every((item) => item.id.startsWith(`qa-q${q + 1}:`))).toBe(true);
      const originalInputs = await captureQA(dataset);
      expect(JSON.stringify(await captureQA(changed[q]!))).toBe(JSON.stringify(originalInputs));
      expect(JSON.stringify(await captureQA(trapped[q]!))).toBe(JSON.stringify(originalInputs));
      if (q === 0) {
        expect(originalInputs.completion.prompt).toContain(`Assistant: ${title}`);
        expect(originalInputs.completion.prompt).not.toContain("ISOLATED second row");
      } else if (q === 1) {
        expect(dataset.corpus).toHaveLength(1);
        expect(originalInputs.completion.prompt).toContain("Assistant: ISOLATED second row");
        expect(originalInputs.completion.prompt).not.toContain(title);
      } else {
        expect(dataset.corpus).toStrictEqual([]);
        expect(originalInputs.completion.prompt).toContain("(No relevant memories were recalled.)");
        expect(originalInputs.completion.prompt).not.toContain(title);
      }
    }
  }
});

// Independently hand-pinned complete JSON, not output generated by the builder under test.
// Covers first-occurrence renames, original turn gaps, session joining, absent dates, labels,
// abstention exclusion, defaults, source/split, and serialized property order in both OFF arms.
const legacySerialized = {
  turn: '[{"benchmarkId":"longmemeval","split":"legacy-split","source":"legacy-source","granularity":"turn","corpus":[{"id":"answer_a_2","text":"Paris","sessionId":"answer_a","timestamp":"raw-date","speaker":"user","kind":"episodic"},{"id":"noans_a_3","text":"noise","sessionId":"answer_a","timestamp":"raw-date","speaker":"user","kind":"episodic"},{"id":"noans_answer_1","text":"repeat","sessionId":"answer_answer","speaker":"user","kind":"episodic"}],"questions":[{"id":"legacy-q","text":"Where?","goldAnswer":"Paris","questionType":"single_hop","evidenceIds":["answer_a_2","noans_answer_1"],"referenceDate":"raw-reference","meta":{"sessionCount":3}}],"corpusScopeKey":"legacy-q"},{"benchmarkId":"longmemeval","split":"legacy-split","source":"legacy-source","granularity":"turn","corpus":[{"id":"noans_b_1","text":"abs noise","sessionId":"answer_b","speaker":"user","kind":"episodic"}],"questions":[{"id":"legacy_abs","text":"Absent?","goldAnswer":"not known","questionType":"unknown","evidenceIds":[],"abstention":true,"meta":{"sessionCount":1}}],"excluded":[{"questionId":"legacy_abs","reason":"retrieval-only: abstention question, upstream drops \'_abs\' ids from retrieval metrics"}],"corpusScopeKey":"legacy_abs"},{"benchmarkId":"longmemeval","split":"legacy-split","source":"legacy-source","granularity":"turn","corpus":[],"questions":[{"id":"unknown","text":"","goldAnswer":"","questionType":"unknown","evidenceIds":[],"meta":{"sessionCount":0}}],"corpusScopeKey":"unknown"}]',
  session: '[{"benchmarkId":"longmemeval","split":"legacy-split","source":"legacy-source","granularity":"session","corpus":[{"id":"answer_a","text":"Paris noise","sessionId":"answer_a","timestamp":"raw-date","kind":"episodic"},{"id":"noans_answer","text":"repeat","sessionId":"answer_answer","kind":"episodic"},{"id":"session_2","text":"","sessionId":"session_2","kind":"episodic"}],"questions":[{"id":"legacy-q","text":"Where?","goldAnswer":"Paris","questionType":"single_hop","evidenceIds":["answer_a","noans_answer"],"referenceDate":"raw-reference","meta":{"sessionCount":3}}],"corpusScopeKey":"legacy-q"},{"benchmarkId":"longmemeval","split":"legacy-split","source":"legacy-source","granularity":"session","corpus":[{"id":"noans_b","text":"abs noise","sessionId":"answer_b","kind":"episodic"}],"questions":[{"id":"legacy_abs","text":"Absent?","goldAnswer":"not known","questionType":"unknown","evidenceIds":[],"abstention":true,"meta":{"sessionCount":1}}],"excluded":[{"questionId":"legacy_abs","reason":"retrieval-only: abstention question, upstream drops \'_abs\' ids from retrieval metrics"}],"corpusScopeKey":"legacy_abs"},{"benchmarkId":"longmemeval","split":"legacy-split","source":"legacy-source","granularity":"session","corpus":[],"questions":[{"id":"unknown","text":"","goldAnswer":"","questionType":"unknown","evidenceIds":[],"meta":{"sessionCount":0}}],"corpusScopeKey":"unknown"}]'
};

it("selects QA only for own data true and reproduces the legacy retrieval fixture otherwise", () => {
  const entries: LongMemEvalRawQuestion[] = [{
    question_id: "legacy-q", question: "Where?", question_type: "single_hop", answer: "Paris",
    question_date: "raw-reference", haystack_dates: ["raw-date"],
    haystack_session_ids: ["answer_a", "answer_answer"], answer_session_ids: ["answer_a"],
    haystack_sessions: [
      [{ role: "assistant", content: "assistant-only" }, { role: "user", content: "Paris", has_answer: true },
        { role: "user", content: "noise", has_answer: false }],
      [{ role: "user", content: "repeat", has_answer: false }],
      [{ role: "assistant", content: "fallback session" }]
    ]
  }, {
    question_id: "legacy_abs", question: "Absent?", answer: "not known", haystack_session_ids: ["answer_b"],
    haystack_sessions: [[{ role: "user", content: "abs noise", has_answer: false }]]
  }, {}];
  for (const granularity of granularities) {
    const base = { source: "legacy-source", split: "legacy-split", granularity };
    const getter = vi.fn(() => { throw new Error("option getter must not run"); });
    const inherited = Object.assign(Object.create({ datedDialogueQA: true }), base);
    const accessor = Object.defineProperty({ ...base }, "datedDialogueQA", { get: getter, enumerable: true });
    const off = [base, { ...base, datedDialogueQA: false }, { ...base, datedDialogueQA: "true" },
      { ...base, datedDialogueQA: 1 }, inherited, accessor];
    for (const options of off) {
      expect(JSON.stringify(buildLongMemEvalDatasets(entries, options))).toBe(legacySerialized[granularity]);
    }
    expect(getter).not.toHaveBeenCalled();
    const on = { ...base, datedDialogueQA: true };
    const qa = buildLongMemEvalDatasets(entries, on);
    expect(JSON.stringify(qa)).not.toBe(legacySerialized[granularity]);
    expect(qa.map((dataset) => dataset.benchmarkId)).toEqual(Array(3).fill("longmemeval-dated-dialogue-qa-v1"));
    expect(qa[2]!.questions).toStrictEqual([{ id: "qa-q3", text: "", goldAnswer: "", questionType: "unlabeled", evidenceIds: [] }]);
    const nonenumerable = Object.defineProperty({ ...base }, "datedDialogueQA", { value: true });
    // Any spread/forward of options would invoke this unrelated getter.
    Object.defineProperty(nonenumerable, "unrelated", { get: getter, enumerable: true });
    let descriptorReads = 0;
    const observed = new Proxy(nonenumerable, {
      getOwnPropertyDescriptor(target, key) {
        if (key === "datedDialogueQA") descriptorReads += 1;
        return Reflect.getOwnPropertyDescriptor(target, key);
      }
    });
    expect(JSON.stringify(buildLongMemEvalDatasets(entries, observed))).toBe(JSON.stringify(qa));
    expect(descriptorReads).toBe(1);
    expect(getter).not.toHaveBeenCalled();
  }
});
