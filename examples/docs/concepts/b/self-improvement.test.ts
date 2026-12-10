// Self-improvement page: a proposal changes one spec field only after the gate says promote; a
// regression on a task that used to pass is refused even when the net gain is positive; rollback
// returns the exact prior spec.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createOmegaAdaptationPromotionGate } from "@omega/core";
import { main } from "./self-improvement.ts";

test("the gate applies a change only when it wins without forgetting", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { proposal, fixesThree, breaksOne, restored } = await main();

  // The proposal names one field and the measured signal that crossed the threshold.
  assert.equal(proposal.changes.length, 1);
  assert.equal(proposal.changes[0]?.field, "tools");
  assert.equal(proposal.changes[0]?.observed, 3);
  assert.equal(proposal.changes[0]?.threshold, 2);

  assert.equal(fixesThree.decision, "promote");
  assert.deepEqual(fixesThree.spec.tools, ["search_kb", "search_faq_cache"]);
  assert.deepEqual(fixesThree.gate.improved, ["q2", "q3", "q4"]);

  // Net +2, still refused: the regression on q1 is not offset by the wins.
  assert.equal(breaksOne.decision, "reject");
  assert.equal(breaksOne.gate.netImprovement, 2);
  assert.deepEqual(breaksOne.gate.regressed, ["q1"]);
  assert.deepEqual(breaksOne.spec.tools, ["search_kb"]);

  assert.deepEqual(restored, fixesThree.rollback.priorSpec);
  assert.deepEqual(restored.tools, ["search_kb"]);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "proposal: add_fallback_tool on tools",
    "fixes three: promote, tools search_kb + search_faq_cache",
    "breaks q1: reject, 1 regressions exceed the 0 allowed (anti-forgetting)",
    "rollback restores tools search_kb"
  ]);
});

test("the gate's defaults: no regression allowed, and at least one net improvement", () => {
  const gate = createOmegaAdaptationPromotionGate({ baseline: { a: { passed: true } }, candidate: { a: { passed: true } } });
  assert.equal(gate.maxRegressions, 0);
  assert.equal(gate.minNetImprovement, 1);
  assert.equal(gate.decision, "reject");
});
