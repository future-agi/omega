import { describe, expect, it } from "vitest";
import { buildAnswerPrompt, type MemoryEvalDataset } from "@omega/core/harness-os-memory-eval";
import { runLongMemEvalAnswerLane } from "./memory-eval-cli.js";
import { armFlags, armFlagUsage } from "./memory-eval-flags.js";
import { evalRetrievalPolicy, systemUnderTest, type RunOptions } from "./memory-eval-run.js";

describe("recalled-evidence arm exposure", () => {
  it("is absent when omitted and serializes explicit on and off without losing the value", () => {
    expect(armFlags([])).not.toHaveProperty("answerFromRecalledEvidence");
    for (const [value, enabled] of [["on", true], ["off", false]] as const) {
      const flags = armFlags(["--answer-from-recalled-evidence", value]);
      expect(JSON.parse(JSON.stringify(flags))).toMatchObject({ answerFromRecalledEvidence: enabled });
      const options: RunOptions = {
        datasetRoot: "", cutoffs: [10], graph: false, retrievalMode: "keyword", embedder: "off",
        judgeRuns: 1, contextK: 10, concurrency: 1, runId: "answer-option", ...flags
      };
      expect(evalRetrievalPolicy(options).answerFromRecalledEvidence).toBe(enabled);
      expect(systemUnderTest(options)).toContain(`answerFromRecalledEvidence=${value}`);
    }
    expect(armFlagUsage()).toContain("--answer-from-recalled-evidence <on|off>");
  });

  it.each([undefined, "off", "on"] as const)("forwards %s into live answering and the no-memory control", async (value) => {
    const corpus: MemoryEvalDataset["corpus"] = Array.from({ length: 40 }, (_, i) => ({
      id: `memory-${i}`, text: `I had a visit with doctor number ${i}.`, sessionId: "source", timestamp: "2026-11-05T12:00:00Z"
    }));
    // Each memory shares the question's subject word ("visit"), so the 913b subject gate (answer-support-gate.ts) routes
    // the "on" arm to the planned evidence window. This test is about the flag reaching live answering, not the gate.
    const question: MemoryEvalDataset["questions"][number] = {
      id: "count", text: "How many different doctors did I visit?", goldAnswer: "40",
      questionType: "multi-session", evidenceIds: ["memory-0"], referenceDate: "2026-11-09"
    };
    const dataset: MemoryEvalDataset = {
      benchmarkId: "longmemeval", split: "s", source: "fixture", granularity: "turn", corpus, questions: [question]
    };
    const flags = armFlags(value === undefined ? [] : ["--answer-from-recalled-evidence", value]);
    const options: RunOptions = {
      datasetRoot: "", cutoffs: [10], graph: false, retrievalMode: "keyword", embedder: "off",
      judgeRuns: 1, contextK: 10, concurrency: 1, runId: "answer-option", answerControls: true, ...flags
    };
    const ranked = corpus.map(({ id }) => id).reverse();
    const prompts: string[] = [];
    const model = { id: "scripted", complete: async ({ prompt }: { prompt: string }) => {
      if (prompt.endsWith("\nAnswer:")) { prompts.push(prompt); return "40"; }
      return "yes";
    } };
    await runLongMemEvalAnswerLane([dataset], new Map([[question.id, ranked]]), options, model, model.id, "s");
    const expected = [ranked, corpus.map(({ id }) => id)].map((ids) => buildAnswerPrompt(question, ids, corpus, {
      contextK: options.contextK, ...flags, referenceDate: question.referenceDate!
    }));
    expect(prompts).toEqual(expected.map(({ prompt }) => prompt));
    for (const built of expected) expect(built.contextIds).toHaveLength(value === "on" ? 30 : 10);
  });

  it("rejects a bare flag or a non-boolean arm value", () => {
    expect(() => armFlags(["--answer-from-recalled-evidence"])).toThrow();
    expect(() => armFlags(["--answer-from-recalled-evidence", "yes"])).toThrow();
  });
});
