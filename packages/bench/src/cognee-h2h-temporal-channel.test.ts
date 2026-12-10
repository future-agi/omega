/**
 * The export's TEMPORAL CHANNEL, tested, because its absence was an unfairness we shipped.
 *
 * Until 2026-07-30 `exportableQuestions` wrote `{id, text, sessionId}` per corpus item. Our answerer
 * renders `(<timestamp>) <text>` and sorts oldest-first (`memory-eval/answering.ts:68,78`), so every
 * competitor driven from this export was answering dated questions about undated text. Temporal is 320
 * of the 1527 LoCoMo questions; cognee scored 0.0077 on them, and the re-settle found that subgroup was
 * the entire apparent answering advantage.
 *
 * These tests are the standing guard on the channel: one asserts the date leaves the building, one
 * asserts corpus IDENTITY did not change with it (the corpus hash both drivers group by is over
 * `id` and `text` only, and every recorded per-corpus artifact would be orphaned if that moved), and
 * one asserts the question-level date is exported too, since that is the second temporal channel and
 * the cognee driver refuses to run when it is present and unequalised.
 */

import { describe, expect, it } from "vitest";

import { exportableQuestions } from "./cognee-h2h-export.js";

const dataset = {
  benchmarkId: "locomo",
  split: "test",
  source: "fixture",
  granularity: "turn" as const,
  corpus: [
    { id: "D1:1", text: "Caroline: I adopted a dog.", sessionId: "D1", timestamp: "1:56 pm on 8 May, 2023", speaker: "Caroline" },
    { id: "D2:1", text: "Melanie: Congratulations!", sessionId: "D2" }
  ],
  questions: [
    {
      id: "conv-1:q0",
      text: "When did Caroline adopt a dog?",
      goldAnswer: "8 May 2023",
      questionType: "temporal-reasoning",
      evidenceIds: ["D1:1"],
      referenceDate: "2023-06-01"
    },
    {
      id: "conv-1:q1",
      text: "Who congratulated her?",
      goldAnswer: "Melanie",
      questionType: "single-hop",
      evidenceIds: ["D2:1"]
    }
  ]
};

describe("cognee h2h export: the temporal channel", () => {
  it("exports the item timestamp our answerer prints, and omits it where the source has none", () => {
    const { exported } = exportableQuestions([dataset as never]);
    expect(exported).toHaveLength(2);
    const corpus = exported[0]?.corpus ?? [];
    expect(corpus[0]?.timestamp).toBe("1:56 pm on 8 May, 2023");
    // Absent, not empty-string or null: the driver branches on `is None` to decide whether to prefix,
    // and an empty string would produce `"() text"` on every undated item.
    expect(corpus[1]).not.toHaveProperty("timestamp");
  });

  it("exports the question-level reference date when the benchmark has one", () => {
    const { exported } = exportableQuestions([dataset as never]);
    expect(exported[0]?.referenceDate).toBe("2023-06-01");
    expect(exported[1]).not.toHaveProperty("referenceDate");
  });

  it("does not change corpus identity, which every recorded per-corpus artifact is keyed by", () => {
    const { exported } = exportableQuestions([dataset as never]);
    // Both drivers group corpora by sha256 over `id` + `text` only. If the export ever folds the date
    // INTO `text`, this hash moves, every recorded `altfull.<i>` / `dated.<i>` file stops describing
    // the corpus its index names, and the paired comparison silently re-pairs.
    expect((exported[0]?.corpus ?? []).map((item) => [item.id, item.text])).toEqual([
      ["D1:1", "Caroline: I adopted a dog."],
      ["D2:1", "Melanie: Congratulations!"]
    ]);
  });

  it("does not leak the speaker field as a separate channel", () => {
    // `speaker` is already inside `text` for LoCoMo (`renderTurn` emits `"<speaker>: <body>"`), so both
    // sides receive it. Exporting it AGAIN as its own field would hand a driver a labelled channel our
    // own retriever does not score, which is the same defect as the missing dates, reversed.
    const { exported } = exportableQuestions([dataset as never]);
    expect(exported[0]?.corpus?.[0]).not.toHaveProperty("speaker");
    expect(exported[0]?.corpus?.[0]?.text).toContain("Caroline:");
  });
});
