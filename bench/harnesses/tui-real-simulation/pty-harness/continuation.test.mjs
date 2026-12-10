import assert from "node:assert/strict";
import { dirname, resolve } from "node:path";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  CONTINUATION_ENABLED_ENV,
  CONTINUATION_HARD_CAP,
  CONTINUATION_MAX_ENV,
  CONTINUATION_PROMPT,
  DEFAULT_MAX_CONTINUATIONS,
  answerIsEmpty,
  continuationPrompt,
  evaluateContinuation,
  oracleGradeableComplete,
  resolveContinuationConfig,
} from "./continuation.mjs";

const here = dirname(fileURLToPath(import.meta.url));

test("resolveContinuationConfig defaults to enabled with a small N", () => {
  const config = resolveContinuationConfig({});
  assert.equal(config.max, DEFAULT_MAX_CONTINUATIONS);
  assert.equal(config.enabled, true);
  assert.ok(config.max <= CONTINUATION_HARD_CAP);
});

test("resolveContinuationConfig reads N from the env and clamps it", () => {
  assert.deepEqual(resolveContinuationConfig({ [CONTINUATION_MAX_ENV]: "5" }), { enabled: true, max: 5 });
  assert.deepEqual(resolveContinuationConfig({ [CONTINUATION_MAX_ENV]: "0" }), { enabled: false, max: 0 });
  assert.deepEqual(resolveContinuationConfig({ [CONTINUATION_MAX_ENV]: "999" }), { enabled: true, max: CONTINUATION_HARD_CAP });
  assert.deepEqual(resolveContinuationConfig({ [CONTINUATION_MAX_ENV]: "-4" }), { enabled: false, max: 0 });
  assert.deepEqual(resolveContinuationConfig({ [CONTINUATION_MAX_ENV]: "nonsense" }), { enabled: false, max: 0 });
});

test("resolveContinuationConfig honors an explicit enable override", () => {
  assert.equal(resolveContinuationConfig({ [CONTINUATION_ENABLED_ENV]: "off" }).enabled, false);
  assert.equal(resolveContinuationConfig({ [CONTINUATION_ENABLED_ENV]: "false", [CONTINUATION_MAX_ENV]: "3" }).enabled, false);
  assert.equal(resolveContinuationConfig({ [CONTINUATION_ENABLED_ENV]: "on", [CONTINUATION_MAX_ENV]: "2" }).enabled, true);
  // An explicit enable with max=0 still cannot continue (nothing to spend).
  assert.equal(resolveContinuationConfig({ [CONTINUATION_ENABLED_ENV]: "on", [CONTINUATION_MAX_ENV]: "0" }).enabled, false);
});

test("answerIsEmpty treats whitespace-only as empty", () => {
  assert.equal(answerIsEmpty(""), true);
  assert.equal(answerIsEmpty("   \n\t "), true);
  assert.equal(answerIsEmpty(undefined), true);
  assert.equal(answerIsEmpty("42"), false);
  assert.equal(answerIsEmpty("  done  "), false);
});

test("oracleGradeableComplete only reports a pass the evaluator already produced", () => {
  assert.equal(oracleGradeableComplete(undefined), false);
  assert.equal(oracleGradeableComplete(null), false);
  assert.equal(oracleGradeableComplete({ required: true, pass: false }), false);
  assert.equal(oracleGradeableComplete({ required: true, pass: true }), true);
  assert.equal(oracleGradeableComplete({ reward: 1 }), true);
  assert.equal(oracleGradeableComplete({ reward: 0 }), false);
});

test("settled-empty + not-complete triggers a continuation up to N times", () => {
  const config = resolveContinuationConfig({ [CONTINUATION_MAX_ENV]: "3" });
  let issued = 0;
  // Simulate a driver loop that keeps settling with an empty answer.
  for (let settle = 0; settle < 10; settle += 1) {
    const decision = evaluateContinuation({
      config,
      continuationsUsed: issued,
      answerEmpty: true,
      oracleComplete: false,
      remainingBudgetMs: 60000,
    });
    if (!decision.continue) {
      assert.equal(decision.reason, "max-continuations-reached");
      break;
    }
    issued += 1;
  }
  assert.equal(issued, 3);
});

test("a settle WITH a real answer does NOT continue", () => {
  const config = resolveContinuationConfig({});
  const decision = evaluateContinuation({
    config,
    continuationsUsed: 0,
    answerEmpty: false,
    oracleComplete: false,
    remainingBudgetMs: 60000,
  });
  assert.equal(decision.continue, false);
  assert.equal(decision.reason, "answer-present");
});

test("a settle with a passing oracle does NOT continue (even with an empty answer)", () => {
  const config = resolveContinuationConfig({});
  const decision = evaluateContinuation({
    config,
    continuationsUsed: 0,
    answerEmpty: true,
    oracleComplete: true,
    remainingBudgetMs: 60000,
  });
  assert.equal(decision.continue, false);
  assert.equal(decision.reason, "oracle-complete");
});

test("continuation stops when the wall-clock budget is exhausted", () => {
  const config = resolveContinuationConfig({});
  const decision = evaluateContinuation({
    config,
    continuationsUsed: 0,
    answerEmpty: true,
    oracleComplete: false,
    remainingBudgetMs: 0,
  });
  assert.equal(decision.continue, false);
  assert.equal(decision.reason, "budget-exhausted");
});

test("continuation is a no-op when disabled", () => {
  const config = resolveContinuationConfig({ [CONTINUATION_MAX_ENV]: "0" });
  const decision = evaluateContinuation({ config, continuationsUsed: 0, answerEmpty: true, oracleComplete: false });
  assert.equal(decision.continue, false);
  assert.equal(decision.reason, "disabled");
});

test("the continuation prompt carries no task-specific content", () => {
  // The prompt is a fixed constant and continuationPrompt() takes no arguments,
  // so it is structurally impossible to inject a task answer/key/value/name.
  assert.equal(continuationPrompt.length, 0);
  assert.equal(continuationPrompt(), CONTINUATION_PROMPT);
  assert.equal(typeof CONTINUATION_PROMPT, "string");
  assert.ok(CONTINUATION_PROMPT.length > 0);
  // Generic mechanism words only; no interpolation placeholders of any kind.
  assert.ok(/not finished|not complete|keep working/i.test(CONTINUATION_PROMPT));
  assert.doesNotMatch(CONTINUATION_PROMPT, /\$\{|%s|\{\{|\{[0-9]\}|<[a-z_]+>/i);
});

test("run-task wires the shared continuation module (no bespoke re-implementation)", () => {
  const source = readFileSync(resolve(here, "run-task.mjs"), "utf8");
  assert.match(source, /from "\.\/continuation\.mjs"/);
  assert.match(source, /evaluateContinuation/);
  assert.match(source, /continuationPrompt\(\)/);
  // The empty-answer signal is read from the same durable store batch-drive grades.
  assert.match(source, /durableFinalAssistantAnswer/);
});
