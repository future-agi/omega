// The consolidation group's effect: two tool outcomes reach the pressure of 2, the handles are
// called with them, and the trace records the receipt. The runtime stores no lesson itself.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { main } from "./consolidation.ts";
import { answer, readCall } from "./replies.ts";

test("episodes reach the distiller at the pressure threshold", async () => {
  const exchanges = [readCall("01", 1), readCall("02", 2), answer("03", "Pages 1 and 2 hold the figures.")];
  const { result } = await withReplay({ exchanges }, main);

  assert.deepEqual(result.events, ["turn 0: continue", "turn 1: consolidate", "turn 1: consolidated 2 episodes"]);
  // Each episode is "[ok] " or "[err] " and the JSON result, cut to perEpisodeChars.
  assert.deepEqual(result.seen, ['[ok] {"page":1,"text', '[ok] {"page":2,"text']);
  assert.deepEqual(result.receipt, { turn: 1, episodes: 2, consolidated: true, lessons: 1 });
  // Forgetting runs on every review, whatever the decision: two tool turns, two decays.
  assert.equal(result.decays, 2);
});
