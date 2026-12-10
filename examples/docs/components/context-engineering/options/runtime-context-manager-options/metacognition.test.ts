// The metacognition group's effect: which reviews consult the judge, and what happens when it is
// slower than the timeout. Every run reads page 1 twice (a repeat), then answers.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { main } from "./metacognition.ts";
import { answer, readCall } from "./replies.ts";

test("the judge is consulted on trouble by default, per the trigger policy, or always", async () => {
  const run = () => [readCall("01", 1), readCall("02", 1), answer("03", "Page 1 lists revenue.")];
  const { result } = await withReplay({ exchanges: [...run(), ...run(), ...run(), ...run()] }, main);

  // Default trigger: the second identical call (repeat 2) is trouble, so turn 1 asks the judge.
  assert.deepEqual(result.onTrouble, ["turn 0: continue", "turn 1: continue (confidence from model)"]);
  // repeatCount 3: two identical calls are not trouble yet; no review asks the judge.
  assert.deepEqual(result.raised, ["turn 0: continue", "turn 1: continue"]);
  // "always": every review asks.
  assert.deepEqual(result.always, [
    "turn 0: continue (confidence from model)",
    "turn 1: continue (confidence from model)"
  ]);
  // A judge slower than metacognitionTimeoutMs: each review gives up and uses the proxy estimate.
  assert.deepEqual(result.timedOut, [
    "turn 0: continue (confidence from timeout)",
    "turn 1: continue (confidence from timeout)"
  ]);
});
