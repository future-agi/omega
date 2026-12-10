// Tests what each CreateModelGradedEvaluatorOptions field does, as the options block on "Write a
// model-graded judge" prints it, and that createModelGradedEvaluator takes the same options.
import assert from "node:assert/strict";
import { test } from "node:test";
import { OMEGA_WEAK_TASK_DATASET_ROW_PROTOCOL, createModelGradedEvaluator, runModelGradedEval } from "@omega/core";
import { main } from "./what-happens.ts";

test("what happens under each setting", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const lines = await main();
  assert.deepEqual(lines, [
    "no options: pass rate 0",
    '  window: "" 0.00 fail',
    '  timing: "" 0.00 fail',
    "outputs: pass rate 0.5",
    '  window: "refunds within 30  days." 1.00 pass',
    '  timing: "five business days" 0.50 fail',
    "passThreshold: 0.5: pass rate 1",
    '  window: "refunds within 30  days." 1.00 pass',
    '  timing: "five business days" 0.50 pass',
    "outputs for window only, outputProvider: pass rate 1",
    '  window: "Refunds within 30 days." 1.00 pass',
    '  timing: "Five business days." 1.00 pass',
    "  outputProvider asked for: timing",
    "scorer: 1.4 or NaN: pass rate 0.5",
    '  window: "refunds within 30  days." 1.00 pass',
    '  timing: "five business days" 0.00 fail'
  ]);
  assert.equal(log.mock.calls.length, lines.length);
});

const row = {
  protocol: OMEGA_WEAK_TASK_DATASET_ROW_PROTOCOL, rowId: "r1", correction: "Yes.", taskInput: "Is it?",
  fingerprint: "r1", createdAt: "2026-09-25T00:00:00.000Z", capability: "c", judgeKind: "k",
  failedJudge: { kind: "k", reason: "r" }, evidenceRefs: [], sourceExperienceId: "r1"
} as const;

test("outputProvider gets the row and the model id; outputs keyed by another model id are not used", async () => {
  const asked: string[] = [];
  const result = await runModelGradedEval([row], "candidate", {
    outputs: { baseline: { r1: "Yes." } },
    outputProvider: (item, modelId) => {
      asked.push(`${modelId}/${item.rowId}/${item.taskInput}`);
      return "No.";
    }
  });
  assert.deepEqual(asked, ["candidate/r1/Is it?"]);
  assert.equal(result.rowResults[0]!.actualOutput, "No.");
  assert.equal(result.passCount, 0);
});

test("createModelGradedEvaluator takes the same options and returns scores by row id", async () => {
  const evaluate = createModelGradedEvaluator({ outputs: { m: { r1: "yes." } }, passThreshold: 1 });
  assert.deepEqual(await evaluate([row], "m"), { r1: { passed: true, score: 1 } });
});
