import { describe, expect, it } from "vitest";
import {
  buildLongMemEvalCorpus, buildLongMemEvalDatasets, buildLongMemEvalDevLabels,
  type LongMemEvalRawQuestion
} from "./dataset-longmemeval.js";

function example(): LongMemEvalRawQuestion {
  return {
    question_id: "example-a", question_type: "multi-session", question: "Which towns were named?",
    answer: "Cedar and Birch", answer_session_ids: ["answer_a", "answer_b"],
    haystack_session_ids: ["answer_a", "answer_b", "noise"],
    haystack_sessions: [
      [{ role: "user", content: "Cedar", has_answer: true },
        { role: "assistant", content: "ASSISTANT MUST STAY OUT", has_answer: true },
        { role: "user", content: "Tea", has_answer: false }],
      [{ role: "user", content: "Birch", has_answer: true }],
      [{ role: "user", content: "Rain", has_answer: false }]
    ]
  };
}
const options = { source: "synthetic", split: "dev", granularity: "turn" as const };

describe("LongMemEval scoring-only DEV labels", () => {
  it("builds three distinct evidence units without changing the legacy user corpus", () => {
    const entry = example();
    const before = structuredClone(entry);
    const corpus = buildLongMemEvalCorpus(entry, "turn");
    const datasets = buildLongMemEvalDatasets([entry], options);
    const labels = buildLongMemEvalDevLabels(entry);
    expect(corpus.map((r) => r.id)).toEqual(["answer_a_1", "noans_a_3", "answer_b_1", "noise_1"]);
    expect(labels).toEqual({
      protocol: "longmemeval-user-turn-dev-v1",
      sources: [
        { scoringId: "answer_a_1", sessionId: "answer_a", turnIndex: 0, originalTurnId: "answer_a_1" },
        { scoringId: "noans_a_3", sessionId: "answer_a", turnIndex: 2, originalTurnId: "answer_a_3" },
        { scoringId: "answer_b_1", sessionId: "answer_b", turnIndex: 0, originalTurnId: "answer_b_1" },
        { scoringId: "noise_1", sessionId: "noise", turnIndex: 0, originalTurnId: "noise_1" }
      ],
      goldTurnIds: ["answer_a_1", "answer_b_1"], goldSessionIds: ["answer_a", "answer_b"],
      sessionLabelSource: "answer_session_ids",
      expandedGoldTurnIds: ["answer_a_1", "answer_a_2", "answer_a_3", "answer_b_1"],
      unretrievableExpandedGoldTurnCount: 1
    });
    expect(buildLongMemEvalCorpus(entry, "turn")).toEqual(corpus);
    expect(buildLongMemEvalDatasets([entry], options)).toEqual(datasets);
    expect(entry).toEqual(before);
  });

  it("keeps a non-answer user turn in session coverage but out of annotated gold", () => {
    const labels = buildLongMemEvalDevLabels(example());
    expect(labels.goldTurnIds).not.toContain("noans_a_3");
    expect(labels.sources[1]?.sessionId).toBe("answer_a");
    expect(labels.expandedGoldTurnIds).toContain("answer_a_3");
    expect(labels.expandedGoldTurnIds).toContain("answer_a_2");
    expect(labels.sources.some((s) => s.originalTurnId === "answer_a_2")).toBe(false);
    expect(buildLongMemEvalCorpus(example(), "turn").map((s) => s.text)).toEqual(["Cedar", "Tea", "Birch", "Rain"]);
  });

  it("keeps explicitly labelled assistant-only sessions without manufacturing a user answer", () => {
    const entry = { ...example(), question_type: "single-session-assistant",
      haystack_session_ids: ["answer_a"], answer_session_ids: ["answer_a"],
      haystack_sessions: [[{ role: "assistant", content: "ASSISTANT ONLY", has_answer: true }]] };
    expect(buildLongMemEvalCorpus(entry, "turn")).toEqual([]);
    expect(buildLongMemEvalDevLabels(entry)).toMatchObject({ sources: [], goldTurnIds: [],
      goldSessionIds: ["answer_a"], expandedGoldTurnIds: ["answer_a_1"], unretrievableExpandedGoldTurnCount: 1 });
  });

  it("labels omitted-session-list fallback and preserves an explicitly empty list", () => {
    const { answer_session_ids: _labels, ...entry } = example();
    expect(buildLongMemEvalDevLabels(entry)).toMatchObject({
      goldSessionIds: ["answer_a", "answer_b"], sessionLabelSource: "official-user-evidence-fallback"
    });
    expect(buildLongMemEvalDevLabels({ ...entry, answer_session_ids: [] })).toMatchObject({
      goldSessionIds: [], expandedGoldTurnIds: [], sessionLabelSource: "answer_session_ids"
    });
    expect(buildLongMemEvalDevLabels({ ...entry, answer_session_ids: ["answer_a", "answer_a"] }).goldSessionIds)
      .toEqual(["answer_a"]);
  });

  it("refuses dangling or ambiguous DEV bindings without silently reducing gold", () => {
    const bad: unknown[] = [null, [], { ...example(), question_id: " " }, { ...example(), question: 7 },
      { ...example(), question_type: "" }, { ...example(), haystack_sessions: {} },
      { ...example(), haystack_session_ids: ["answer_a"] },
      { ...example(), haystack_session_ids: ["answer_a", "answer_a", "noise"] },
      { ...example(), haystack_session_ids: ["", "answer_b", "noise"] },
      { ...example(), answer_session_ids: ["dangling"] }, { ...example(), answer_session_ids: [2] },
      { ...example(), haystack_dates: ["date"] }, { ...example(), haystack_dates: ["date", 2, "date"] },
      { ...example(), haystack_sessions: [null, [], []] },
      { ...example(), haystack_sessions: [[null], [], []] },
      { ...example(), haystack_sessions: [[{ content: "Cedar" }], [], []] },
      { ...example(), haystack_sessions: [[{ role: "user", content: 2 }], [], []] },
      { ...example(), haystack_sessions: [[{ role: "assistant", has_answer: "true" }], [], []] },
      { ...example(), answer_session_ids: [], haystack_session_ids: ["answer_a", "noans_a"],
        haystack_sessions: [[{ role: "user", content: "Tea", has_answer: false }], [{ role: "user", content: "Rain" }]] }
    ];
    for (const entry of bad) {
      expect(() => buildLongMemEvalDevLabels(entry as LongMemEvalRawQuestion)).toThrow(/LongMemEval DEV/);
      try { buildLongMemEvalDevLabels(entry as LongMemEvalRawQuestion); }
      catch (error) {
        expect(String(error)).not.toContain("Which towns were named?");
        expect(String(error)).not.toContain("Cedar and Birch");
      }
    }
    expect(() => buildLongMemEvalDevLabels(example())).not.toThrow();
    const dated = { ...example(), haystack_dates: ["unparseable", "date-b", "date-c"] };
    expect(() => buildLongMemEvalDevLabels(dated)).not.toThrow();
    expect(buildLongMemEvalCorpus(dated, "turn")[0]?.timestamp).toBe("unparseable");
  });

  it("keeps first-replace renaming, contains-answer evidence, dates and abstention unchanged", () => {
    const entry = { ...example(), question_id: "example_abs_suffix", question_date: "2026/01/01",
      question_type: "unmapped-modern-type", answer_session_ids: ["answer_answer"],
      haystack_session_ids: ["answer_answer"],
      haystack_sessions: [[{ role: "user", content: "Tea", has_answer: false }]] };
    const labels = buildLongMemEvalDevLabels(entry);
    // Legacy replaces only the first occurrence; the remaining substring still defines evidence.
    expect(labels.goldTurnIds).toEqual(["noans_answer_1"]);
    expect(labels.sources[0]?.originalTurnId).toBe("answer_answer_1");
    const dataset = buildLongMemEvalDatasets([entry], options)[0]!;
    expect(dataset.questions[0]).toMatchObject({ abstention: true, referenceDate: "2026/01/01",
      questionType: "unmapped-modern-type", evidenceIds: ["noans_answer_1"] });
    expect(dataset.excluded?.[0]?.reason).toMatch(/abstention/);
    expect(buildLongMemEvalCorpus(entry, "session").map((c) => [c.id, c.text])).toEqual([["noans_answer", "Tea"]]);
    // The legacy builder remains permissive; stricter DEV checks do not change its defaults.
    expect(buildLongMemEvalDatasets([{}], options)[0]?.questions[0]?.id).toBe("unknown");
  });
});
