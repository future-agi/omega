import assert from "node:assert/strict";
import { test } from "node:test";

import {
  ASSISTANTBENCH_FAMILY,
  ASSISTANTBENCH_SCORER_KIND,
  assistantBenchScorerAvailable,
  evaluateAssistantBenchAnswer,
  extractAssistantBenchAnswer,
  isAssistantBenchTask,
} from "./assistantbench-evaluator.mjs";

function task(gold) {
  return { id: "assistantbench-t", family: ASSISTANTBENCH_FAMILY, oracle: { goldAnswer: gold } };
}

test("isAssistantBenchTask discriminates the family", () => {
  assert.equal(isAssistantBenchTask({ family: ASSISTANTBENCH_FAMILY }), true);
  assert.equal(isAssistantBenchTask({ family: "spider2" }), false);
  assert.equal(isAssistantBenchTask(null), false);
});

test("extractAssistantBenchAnswer honours FINAL ANSWER marker", () => {
  assert.deepEqual(extractAssistantBenchAnswer("reasoning...\nFINAL ANSWER: 42"), {
    answer: "42",
    extractedVia: "final-answer-marker",
  });
  assert.deepEqual(extractAssistantBenchAnswer("  hi  "), { answer: "hi", extractedVia: "whole-answer" });
});

test("non-AssistantBench tasks return undefined (chainable)", () => {
  assert.equal(evaluateAssistantBenchAnswer({ family: "gaia" }, "x"), undefined);
});

test("missing operator-side gold fails closed", () => {
  const result = evaluateAssistantBenchAnswer({ id: "a", family: ASSISTANTBENCH_FAMILY, oracle: {} }, "x");
  assert.equal(result.kind, ASSISTANTBENCH_SCORER_KIND);
  assert.equal(result.pass, false);
  assert.match(result.error, /oracle\.goldAnswer/);
});

test("official scorer: exact answer passes, wrong answer fails, gold never echoed", { skip: !assistantBenchScorerAvailable() ? "official scorer venv not present" : false }, () => {
  const good = evaluateAssistantBenchAnswer(task("14.2"), "FINAL ANSWER: 14.2");
  assert.equal(good.pass, true);
  assert.equal(good.evidence.accuracy, 1);
  assert.equal(good.evidence.referenceValuesRedacted, true);
  // Gold is represented only by a hash; no raw gold field in the evidence.
  assert.equal(good.evidence.referenceSha256 !== undefined, true);
  assert.equal(Object.hasOwn(good.evidence, "goldAnswer"), false);

  const bad = evaluateAssistantBenchAnswer(task("14.2"), "99999");
  assert.equal(bad.pass, false);
  assert.ok(bad.evidence.accuracy < 1);

  // With a distinct multi-element gold, the un-predicted gold elements must not
  // be echoed anywhere in the result payload.
  const redacted = evaluateAssistantBenchAnswer(task("alpha\nbeta\ngamma"), "alpha");
  const serialized = JSON.stringify(redacted);
  assert.equal(serialized.includes("beta"), false);
  assert.equal(serialized.includes("gamma"), false);

  // A JSON-array prediction that exactly matches a list gold scores a perfect
  // DROP F1 == 1.0 under the official scorer (both sides parse to lists).
  const list = evaluateAssistantBenchAnswer(
    task("CrossFit East River\nAvea Pilates"),
    '["CrossFit East River", "Avea Pilates"]',
  );
  assert.equal(list.pass, true);
  assert.equal(list.evidence.accuracy, 1);
});

test("threshold controls pass/fail on partial matches", { skip: !assistantBenchScorerAvailable() ? "official scorer venv not present" : false }, () => {
  // A partial list overlap earns partial F1 (< 1.0): strict default fails, a low threshold passes.
  const strict = evaluateAssistantBenchAnswer(task("alpha\nbeta\ngamma"), "alpha");
  assert.equal(strict.pass, false);
  const lenient = evaluateAssistantBenchAnswer(task("alpha\nbeta\ngamma"), "alpha", { threshold: 0.1 });
  assert.equal(lenient.pass, true);
  assert.ok(lenient.evidence.accuracy > 0);
});
