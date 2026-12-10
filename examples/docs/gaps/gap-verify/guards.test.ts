// The loop guards' settings and their effects; the tracker's thresholds; a guard that is off is inert.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  TOOL_REPETITION_EXACT_CALL_STAGNATION_AT,
  TOOL_REPETITION_FINALIZE_AT,
  TOOL_REPETITION_RESOURCE_ADVISE_AT,
  TOOL_REPETITION_WINDOW,
  ExplorationController,
  createAntiThrashGuard,
  createToolRepetitionTracker,
  failureSignature
} from "@omega/core";
import { main } from "./guards.ts";

export const EXPECTED = [
  "anti-thrash off:        continue continue continue",
  "anti-thrash on:         continue continue escalate",
  "anti-thrash 2 repeats:  continue escalate escalate",
  "anti-thrash varied:     continue continue continue",
  "anti-thrash threshold:  continue continue escalate",
  "route: retry revoke_and_reroute revoke_and_reroute exhausted exhausted",
  "explore: refine explore refine refine",
  "regressing: abandon, restore best true",
  "switching routes: refine a",
  "same call x3: - - same_call_stagnation",
  "after reset: 0 calls in the window"
];

test("each setting changes the decision as documented", async (t) => {
  t.mock.method(console, "log", () => {});
  assert.deepEqual(await main(), EXPECTED);
});

test("signatures ignore paths and numbers; confidence climbs to 1 at the escalation", () => {
  assert.deepEqual([...failureSignature("assert failed at /a/b.py:42")], ["assert", "failed"]);
  const guard = createAntiThrashGuard({ enabled: true });
  const scores = [1, 2, 3].map(() => guard.record("disk quota exceeded").convergenceConfidence);
  assert.deepEqual(scores, [0, 0.5, 1]);
  assert.equal(guard.enabled, true);
});

test("the tracker's published thresholds, and a new outer turn clears it", () => {
  assert.equal(TOOL_REPETITION_WINDOW, 16);
  assert.equal(TOOL_REPETITION_EXACT_CALL_STAGNATION_AT, 3);
  assert.deepEqual([...TOOL_REPETITION_RESOURCE_ADVISE_AT], [3, 5, 8]);
  assert.equal(TOOL_REPETITION_FINALIZE_AT, 8);
  const tracker = createToolRepetitionTracker();
  const call = { id: "1", name: "web_fetch", arguments: { url: "https://a.example/x" } };
  tracker.record({ call, result: { id: "1", name: "web_fetch", ok: true, content: {} }, outerTurnId: 1 });
  assert.equal(tracker.snapshot().rollingCallCount, 1);
  tracker.record({ call, result: { id: "2", name: "web_fetch", ok: true, content: {} }, outerTurnId: 2 });
  assert.equal(tracker.snapshot().rollingCallCount, 1, "a new outer turn starts from zero");
  assert.equal(tracker.record({ call: 42, result: "nonsense" }).action, "continue");
});

test("exploration decisions read errorDistance and the approach ids, not proven, signals or cost", () => {
  const run = (extra: (index: number) => { proven: boolean; signals?: string[]; cost?: number }) => {
    const controller = new ExplorationController({ deadRouteThreshold: 2 });
    return [0.5, 0.5, 0.5, 0.5].map((errorDistance, index) => {
      controller.observe({ approachId: "a", errorDistance, ...extra(index) });
      return controller.decide("a").kind;
    });
  };
  const bare = run(() => ({ proven: false }));
  assert.deepEqual(bare, ["refine", "explore", "refine", "explore"]);
  assert.deepEqual(run((index) => ({ proven: true, signals: [`new-error-${index}`], cost: index * 100 })), bare);
});
