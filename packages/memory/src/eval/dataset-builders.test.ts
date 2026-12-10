/** LoCoMo and LongMemEval dataset builders against hand-built raw fixtures in the upstream shapes. */
import { describe, expect, it } from "vitest";
import { buildLocomoDatasets, locomoCategory } from "./dataset-locomo.js";
import { buildLongMemEvalCorpus, buildLongMemEvalDatasets } from "./dataset-longmemeval.js";

describe("LoCoMo builder", () => {
  const sample = {
    sample_id: "conv-1",
    conversation: {
      speaker_a: "Ann",
      session_2: [{ speaker: "Bob", dia_id: "D2:1", text: "second session" }],
      session_2_date_time: "9:00 am on 2 May, 2023",
      session_1: [
        { speaker: "Ann", dia_id: "D1:1", text: "hello", blip_caption: "a red kite" },
        { speaker: "Bob", dia_id: "", text: "dropped: no dia_id" },
        { speaker: "Bob", dia_id: "D1:2", text: "hi" }
      ],
      session_1_date_time: "1:00 pm on 1 May, 2023"
    },
    qa: [
      { question: "What did Ann share?", answer: "a kite", evidence: ["D1:1"], category: 4 },
      { question: "Dangling?", answer: 7, evidence: ["D1:1", "D9:9"], category: 2 },
      { question: "", answer: "x", evidence: [], category: 1 },
      { question: "Adversarial?", adversarial_answer: "Not mentioned", answer: undefined, evidence: ["D2:1"], category: 5 },
      { question: "Weird cat", answer: "z", evidence: [], category: 9 }
    ]
  };
  const [ds] = buildLocomoDatasets([sample], { source: "unit" });

  it("orders sessions numerically, drops turns without dia_id, renders image captions and dates", () => {
    expect(ds?.corpus.map((c) => c.id)).toEqual(["D1:1", "D1:2", "D2:1"]);
    expect(ds?.corpus[0]).toMatchObject({ text: "Ann: hello [shared an image: a red kite]", sessionId: "D1", timestamp: "1:00 pm on 1 May, 2023", speaker: "Ann" });
    expect(ds?.corpus[2]?.sessionId).toBe("D2");
    expect(ds).toMatchObject({ benchmarkId: "locomo", split: "conv-1", granularity: "turn", corpusScopeKey: "conv-1" });
  });
  it("question ids, categories, numeric gold stringified, adversarial gold + abstention flag", () => {
    const qs = ds!.questions;
    expect(qs.map((q) => q.id)).toEqual(["conv-1:q0", "conv-1:q1", "conv-1:q3", "conv-1:q4"]);
    expect(qs.map((q) => q.questionType)).toEqual(["single-hop", "temporal", "adversarial", "category-9"]);
    expect(qs[1]?.goldAnswer).toBe("7");
    expect(qs[2]).toMatchObject({ goldAnswer: "Not mentioned", abstention: true });
    expect(locomoCategory(qs[2]!)).toBe(5);
  });
  it("M8: a question with dangling evidence is excluded from retrieval, with the reason ON the question", () => {
    const q = ds!.questions[1]!;
    expect(q.evidenceIds).toEqual(["D1:1"]);
    expect(q.retrievalExcludedReason).toMatch(/1 evidence reference\(s\) name a dia_id absent/);
    expect(ds!.excluded?.map((e) => e.questionId).sort()).toEqual(["conv-1:q1", "conv-1:q2"]);
    expect(ds!.questions[0]?.retrievalExcludedReason).toBeUndefined();
  });
});

describe("LongMemEval builder", () => {
  const entry = {
    question_id: "q1_abs",
    question_type: "single-session-user",
    question: "Where?",
    answer: "Paris",
    question_date: "2023/05/30",
    haystack_session_ids: ["s_a", "answer_x", "answer_y"],
    haystack_dates: ["d1", "d2", "d3"],
    haystack_sessions: [
      [{ role: "user", content: "filler" }, { role: "assistant", content: "ignored" }],
      [{ role: "user", content: "I live in Paris", has_answer: true }, { role: "user", content: "also noise", has_answer: false }],
      [{ role: "user", content: "no evidence", has_answer: false }]
    ]
  };
  it("turn granularity: user turns only; 'answer' ids survive only on has_answer turns (others become noans)", () => {
    const corpus = buildLongMemEvalCorpus(entry, "turn");
    expect(corpus.map((c) => c.id)).toEqual(["s_a_1", "answer_x_1", "noans_x_2", "noans_y_1"]);
    expect(corpus[0]).toMatchObject({ text: "filler", timestamp: "d1", speaker: "user" });
  });
  it("session granularity: user turns joined; a session with no has_answer turn is renamed noans", () => {
    const corpus = buildLongMemEvalCorpus(entry, "session");
    expect(corpus.map((c) => [c.id, c.text])).toEqual([
      ["s_a", "filler"],
      ["answer_x", "I live in Paris also noise"],
      ["noans_y", "no evidence"]
    ]);
  });
  it("dataset: evidence = ids containing 'answer'; _abs questions flagged abstention and dropped from retrieval", () => {
    const [ds] = buildLongMemEvalDatasets([entry], { source: "u", split: "s", granularity: "turn" });
    expect(ds?.questions[0]).toMatchObject({ id: "q1_abs", evidenceIds: ["answer_x_1"], abstention: true, referenceDate: "2023/05/30", goldAnswer: "Paris" });
    expect(ds?.excluded?.[0]?.reason).toMatch(/abstention/);
    const [plain] = buildLongMemEvalDatasets([{ ...entry, question_id: "q2" }], { source: "u", split: "s", granularity: "session" });
    expect(plain?.questions[0]?.abstention).toBeUndefined();
    expect(plain?.questions[0]?.evidenceIds).toEqual(["answer_x"]);
    expect(plain?.excluded).toBeUndefined();
  });
});
