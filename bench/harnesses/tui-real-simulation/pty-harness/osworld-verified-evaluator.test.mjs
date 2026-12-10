import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";

import {
  OSWORLD_RESULT_NOT_FOUND,
  OSWORLD_STATE_CHECK_KIND,
  defaultOsworldMetricsPython,
  evaluateOsworldStateCheck,
  normalizeOsworldEvaluatorConfig,
  officialMetricBridge,
  officialRuleExpected,
  resolveOfficialMetricModule,
  resolveOsworldRepoRoot,
  syntheticStateProvider,
} from "./osworld-verified-evaluator.mjs";

const RULE_EXPECTED = { type: "rule", rules: { expected: "reference-value-abc" } };

function exactMatchStub(funcName, resultState, expectedState) {
  assert.equal(funcName, "exact_match");
  return resultState === expectedState?.expected ? 1 : 0;
}

function provider(results, metricRunner = exactMatchStub, extra = {}) {
  return syntheticStateProvider({ results, metricRunner, ...extra });
}

test("normalize enforces official shape invariants", () => {
  const single = normalizeOsworldEvaluatorConfig({ func: "exact_match", result: { type: "x" }, expected: RULE_EXPECTED });
  assert.deepEqual(single.funcs, ["exact_match"]);
  assert.equal(single.conj, "and");
  assert.equal(single.infeasible, false);

  const infeasible = normalizeOsworldEvaluatorConfig({ func: "infeasible" });
  assert.equal(infeasible.infeasible, true);

  assert.throws(() => normalizeOsworldEvaluatorConfig({ func: ["a", "b"], result: [{ type: "x" }] }), /equal length/u);
  assert.throws(() => normalizeOsworldEvaluatorConfig({ func: "x", conj: "xor" }), /conj/u);
  assert.throws(() => normalizeOsworldEvaluatorConfig({}), /no func/u);
});

test("infeasible tasks pass only on an explicit FAIL answer", () => {
  const evaluator = { func: "infeasible" };
  const pass = evaluateOsworldStateCheck({ evaluator, actionHistory: ["click", "FAIL"] });
  assert.equal(pass.kind, OSWORLD_STATE_CHECK_KIND);
  assert.equal(pass.pass, true);
  assert.equal(pass.score, 1);
  const failDict = evaluateOsworldStateCheck({ evaluator, actionHistory: [{ action_type: "FAIL" }] });
  assert.equal(failDict.pass, true);
  const noFail = evaluateOsworldStateCheck({ evaluator, actionHistory: ["click", "DONE"] });
  assert.equal(noFail.pass, false);
  assert.equal(noFail.score, 0);
});

test("a FAIL answer on a feasible task scores 0 without touching getters", () => {
  const evaluator = { func: "exact_match", result: { type: "x" }, expected: RULE_EXPECTED };
  const outcome = evaluateOsworldStateCheck({
    evaluator,
    actionHistory: ["FAIL"],
    provider: provider({}, () => {
      throw new Error("metric must not run");
    }),
  });
  assert.equal(outcome.pass, false);
  assert.equal(outcome.score, 0);
});

test("single metric uses the official rule expected getter and passes only on full reward", () => {
  const evaluator = { func: "exact_match", result: { type: "state" }, expected: RULE_EXPECTED };
  const good = evaluateOsworldStateCheck({
    evaluator,
    actionHistory: ["DONE"],
    provider: provider({ state: "reference-value-abc" }),
  });
  assert.equal(good.pass, true);
  assert.equal(good.score, 1);
  const bad = evaluateOsworldStateCheck({
    evaluator,
    actionHistory: ["DONE"],
    provider: provider({ state: "something-else" }),
  });
  assert.equal(bad.pass, false);
  assert.equal(bad.score, 0);
});

test("conj and: short-circuits on 0, averages otherwise, fractional average does not pass", () => {
  const evaluator = {
    func: ["m", "m"],
    conj: "and",
    result: [{ type: "a" }, { type: "b" }],
    expected: [null, null],
  };
  const scores = { a: 0.5, b: 1 };
  const fractional = evaluateOsworldStateCheck({
    evaluator,
    actionHistory: ["DONE"],
    provider: provider({ a: "a", b: "b" }, (_name, result) => scores[result]),
  });
  assert.equal(fractional.score, 0.75);
  assert.equal(fractional.pass, false);

  const shortCircuit = evaluateOsworldStateCheck({
    evaluator,
    actionHistory: ["DONE"],
    provider: provider({ a: "a", b: "b" }, (_name, result) => (result === "a" ? 0 : 1)),
  });
  assert.equal(shortCircuit.score, 0);
  assert.equal(shortCircuit.pass, false);
});

test("conj or: short-circuits on 1 and takes the max", () => {
  const evaluator = {
    func: ["m", "m"],
    conj: "or",
    result: [{ type: "a" }, { type: "b" }],
    expected: [null, null],
  };
  const pass = evaluateOsworldStateCheck({
    evaluator,
    actionHistory: ["DONE"],
    provider: provider({ a: "a", b: "b" }, (_name, result) => (result === "a" ? 0 : 1)),
  });
  assert.equal(pass.pass, true);
  assert.equal(pass.score, 1);
  const fail = evaluateOsworldStateCheck({
    evaluator,
    actionHistory: ["DONE"],
    provider: provider({ a: "a", b: "b" }, () => 0),
  });
  assert.equal(fail.pass, false);
  assert.equal(fail.score, 0);
});

test("missing result state mirrors official FileNotFoundError semantics", () => {
  const andEvaluator = { func: "exact_match", result: { type: "absent" }, expected: RULE_EXPECTED };
  const andOutcome = evaluateOsworldStateCheck({
    evaluator: andEvaluator,
    actionHistory: ["DONE"],
    provider: provider({}),
  });
  assert.equal(andOutcome.pass, false);
  assert.equal(andOutcome.score, 0);

  const orEvaluator = {
    func: ["m", "m"],
    conj: "or",
    result: [{ type: "absent" }, { type: "b" }],
    expected: [null, null],
  };
  const orOutcome = evaluateOsworldStateCheck({
    evaluator: orEvaluator,
    actionHistory: ["DONE"],
    provider: provider({ b: "b" }, () => 1),
  });
  assert.equal(orOutcome.pass, true);
});

test("postconfig steps require a provider hook and are forwarded when present", () => {
  const evaluator = {
    postconfig: [{ type: "launch", parameters: { command: ["pkill", "chrome"] } }],
    func: "exact_match",
    result: { type: "state" },
    expected: RULE_EXPECTED,
  };
  const noHookProvider = provider({ state: "reference-value-abc" });
  delete noHookProvider.runPostconfig;
  const blocked = evaluateOsworldStateCheck({ evaluator, actionHistory: ["DONE"], provider: noHookProvider });
  assert.equal(blocked.pass, false);
  assert.match(blocked.error, /runPostconfig/u);

  const seen = [];
  const outcome = evaluateOsworldStateCheck({
    evaluator,
    actionHistory: ["DONE"],
    provider: provider({ state: "reference-value-abc" }, exactMatchStub, { onPostconfig: (steps) => seen.push(steps) }),
  });
  assert.equal(outcome.pass, true);
  assert.equal(outcome.evidence.postconfigExecuted, true);
  assert.deepEqual(seen, [evaluator.postconfig]);
});

test("evidence redacts reference values", () => {
  const evaluator = { func: "exact_match", result: { type: "state" }, expected: RULE_EXPECTED };
  const outcome = evaluateOsworldStateCheck({
    evaluator,
    actionHistory: ["DONE"],
    provider: provider({ state: "reference-value-abc" }),
  });
  const serialized = JSON.stringify(outcome);
  assert.equal(outcome.evidence.referenceValuesRedacted, true);
  assert.ok(!serialized.includes("reference-value-abc"), "expected reference value leaked into the evaluation result");
});

test("out-of-range metric scores fail loud instead of grading", () => {
  const evaluator = { func: "m", result: { type: "state" }, expected: RULE_EXPECTED };
  const outcome = evaluateOsworldStateCheck({
    evaluator,
    actionHistory: ["DONE"],
    provider: provider({ state: "x" }, () => 2),
  });
  assert.equal(outcome.pass, false);
  assert.match(outcome.error, /non-\[0,1\]/u);
});

test("missing provider on a feasible task is an honest failure, never a pass", () => {
  const outcome = evaluateOsworldStateCheck({
    evaluator: { func: "exact_match", result: { type: "state" }, expected: RULE_EXPECTED },
    actionHistory: ["DONE"],
  });
  assert.equal(outcome.pass, false);
  assert.match(outcome.error, /GUI-desktop VM interface not wired/u);
});

test("officialRuleExpected mirrors getters/misc.py get_rule", () => {
  assert.deepEqual(officialRuleExpected(RULE_EXPECTED), RULE_EXPECTED.rules);
  assert.throws(() => officialRuleExpected({ type: "rule" }), /rules object/u);
});

test("synthetic provider raises the official not-found code for absent states", () => {
  const stateProvider = provider({});
  try {
    stateProvider.getResult({ type: "absent" }, 0);
    assert.fail("expected a not-found error");
  } catch (error) {
    assert.equal(error.code, OSWORLD_RESULT_NOT_FOUND);
  }
});

test("resolveOfficialMetricModule locates pinned metric sources", (t) => {
  const repoRoot = resolveOsworldRepoRoot();
  if (!existsSync(resolve(repoRoot, "desktop_env", "evaluators", "metrics"))) {
    t.skip("pinned OSWorld checkout unavailable");
    return;
  }
  const moduleFile = resolveOfficialMetricModule(repoRoot, "exact_match");
  assert.ok(moduleFile.endsWith("general.py"));
  assert.throws(() => resolveOfficialMetricModule(repoRoot, "definitely_not_a_metric"), /no official/u);
  assert.throws(() => resolveOfficialMetricModule(repoRoot, "rm -rf"), /invalid/u);
});

test("official metric bridge runs the pinned exact_match (grader path, not an agent run)", (t) => {
  const repoRoot = resolveOsworldRepoRoot();
  const bridge = officialMetricBridge({ repoRoot });
  if (!bridge.available || !existsSync(resolve(repoRoot, "desktop_env"))) {
    t.skip(`official metric bridge prerequisites missing (python: ${defaultOsworldMetricsPython()})`);
    return;
  }
  const evaluator = { func: "exact_match", result: { type: "state" }, expected: RULE_EXPECTED };
  const good = evaluateOsworldStateCheck({
    evaluator,
    actionHistory: ["DONE"],
    provider: syntheticStateProvider({ results: { state: "reference-value-abc" }, metricRunner: bridge.runMetric }),
  });
  assert.equal(good.pass, true);
  const bad = evaluateOsworldStateCheck({
    evaluator,
    actionHistory: ["DONE"],
    provider: syntheticStateProvider({ results: { state: "wrong" }, metricRunner: bridge.runMetric }),
  });
  assert.equal(bad.pass, false);
});
