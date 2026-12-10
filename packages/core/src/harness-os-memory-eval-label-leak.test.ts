import { describe, expect, it } from "vitest";

import { InMemoryMemoryStore } from "@omega/memory/stores";
import { memoryRecordEmbeddingText } from "@omega/memory/machinery";
import {
  buildLongMemEvalCorpus,
  buildLongMemEvalDatasets,
  ingestCorpus
} from "./harness-os-memory-eval.js";

/**
 * THE LONGMEMEVAL CORPUS ID *IS* THE GOLD LABEL, AND IT MUST NEVER REACH A SCORED CHANNEL.
 *
 * `harness-os-memory-eval-harness.test.ts` already pins the tag half of `da993c53`: ingest writes
 * `tags: []`, and a hand-written tag provably scores. This file pins the half that bisect
 * `RANK1-2026-07-29.md` found, which is sharper and is specific to this benchmark:
 *
 *   - `dataset-longmemeval.ts:119-120` derives `evidenceIds` as *every corpus id containing the
 *     substring `"answer"`*. That is upstream's rule and it is correct.
 *   - `dataset-longmemeval.ts:47-53` (`turnCorpusId`) therefore renames a non-evidence turn inside an
 *     evidence session from `answer…` to `noans…`, so the id separates gold from distractor by
 *     construction.
 *   - So on LongMemEval the corpus id is not bookkeeping that happens to be retrievable. It is the
 *     grader's own label function, pre-evaluated. Measured on `longmemeval_s`, turn granularity:
 *     **832 of 832 gold evidence ids across 419 questions begin with `answer`.**
 *
 * Before `da993c53` that id was written into `record.tags`, and `memoryRecordEmbeddingText` below
 * appends `tags` to the content *before the text is embedded*. The bisect attributed the whole
 * published-vs-shipping residual on this benchmark to exactly that: at `97a9e335` the leaked tree put
 * an `answer…`-prefixed record at rank 1 on **18 of 25** of the questions whose head moved, against
 * **7 of 25** de-leaked; with the embedding leg switched off the two trees agree at **11 of 25 vs 11
 * of 25**, i.e. the gap closes completely. The dense channel was the carrier, and no lexical channel
 * could have been — **0 of the 419 queries contain the token `answer` or `noans`.**
 *
 * `assertNoHarnessTags` does not cover this. It inspects `tags`, so it is blind to an id that arrives
 * in `content`, or to a future benchmark adapter whose ids encode their own labels. What has to be
 * true is a property of the TEXT THAT GETS EMBEDDED, and that is what these tests assert.
 */

/** One evidence session and one distractor session, in upstream's shape and naming. */
const RAW_ENTRY = {
  question_id: "label_leak_probe",
  question_type: "single-session-user",
  question: "Which guitar did I say I was saving up for?",
  answer: "a Telecaster",
  haystack_session_ids: ["answer_deadbeef", "5f9dd782"],
  haystack_dates: ["2026/01/02 (Fri) 09:00", "2026/01/03 (Sat) 09:00"],
  haystack_sessions: [
    [
      { role: "user", content: "I have been saving up for a Telecaster.", has_answer: true },
      { role: "assistant", content: "Nice choice." },
      { role: "user", content: "The weather has been miserable all week." }
    ],
    [{ role: "user", content: "I also play a little piano." }]
  ]
} as const;

describe("the LongMemEval corpus id is the gold label", () => {
  it("the grader's label function is a substring match on the id, so gold and distractor are separable from the id alone", () => {
    const [dataset] = buildLongMemEvalDatasets([RAW_ENTRY], {
      source: "label-leak-probe",
      split: "s",
      granularity: "turn"
    });
    expect(dataset).toBeDefined();
    const corpusIds = dataset?.corpus.map((item) => item.id) ?? [];
    const evidenceIds = dataset?.questions[0]?.evidenceIds ?? [];

    // The label really is derivable from the id — otherwise the rest of this file pins nothing.
    expect(evidenceIds.length).toBeGreaterThan(0);
    expect(evidenceIds.every((id) => id.includes("answer"))).toBe(true);
    // And the distractor turn inside the SAME evidence session has been renamed away from "answer".
    const distractors = corpusIds.filter((id) => !evidenceIds.includes(id));
    expect(distractors.length).toBeGreaterThan(0);
    expect(distractors.some((id) => id.includes("noans"))).toBe(true);
    expect(distractors.every((id) => !id.includes("answer"))).toBe(true);
  });

  it("ingest keeps the id out of the text that gets EMBEDDED, which is the channel the bisect blamed", async () => {
    const corpus = buildLongMemEvalCorpus(RAW_ENTRY, "turn");
    const store = new InMemoryMemoryStore({ graph: true });
    await ingestCorpus(store, corpus, {
      scope: "workspace",
      workspaceId: "label-leak",
      runId: "label-leak-test"
    });
    const records = await store.list("workspace");
    expect(records.length).toBe(corpus.length);

    const ids = corpus.map((item) => item.id);
    const sessionIds = [...new Set(corpus.map((item) => item.sessionId))];
    for (const record of records) {
      const embedded = memoryRecordEmbeddingText(record);
      // The invariant, stated on the text rather than on the carrier it happens to arrive through.
      expect(embedded).toBe(record.content);
      for (const id of ids) {
        expect(embedded).not.toContain(id);
      }
      for (const sessionId of sessionIds) {
        expect(embedded).not.toContain(sessionId);
      }
    }
    // The bookkeeping still travels, on the carrier no scorer reads.
    expect(records.every((record) => typeof record.metadata?.evalItemId === "string")).toBe(true);
  });

  /**
   * THE OTHER HALF. The assertion above would pass just as happily if `memoryRecordEmbeddingText` had
   * stopped reading `tags` at all, and would then be pinning nothing. This writes the label through
   * the same `put` and shows it lands in the embedded text — so the channel is open, and the test
   * above is measuring a decision rather than an impossibility.
   */
  it("proves the channel WOULD have carried the label: a hand-written id tag lands in the embedded text", async () => {
    const store = new InMemoryMemoryStore({ graph: true, embedder: null });
    await store.put({
      scope: "workspace",
      workspaceId: "label-leak-open",
      content: "I have been saving up for a Telecaster.",
      tags: ["eval-item:answer_deadbeef_1", "eval-session:answer_deadbeef"],
      importance: 0.5
    });
    const [record] = await store.list("workspace");
    expect(record).toBeDefined();
    const embedded = memoryRecordEmbeddingText(record!);
    expect(embedded).not.toBe(record!.content);
    expect(embedded).toContain("answer_deadbeef_1");
    expect(embedded).toContain("answer");
  });
});
