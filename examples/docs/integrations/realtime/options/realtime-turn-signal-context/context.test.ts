import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./context.ts";

test("the context decides: pending input, the carried state, the mode and a running response", () => {
  const result = main();
  assert.deepEqual(result.commits, ["commit_turn"], "300 ms of speech, then 600 ms of silence, with one part pending");
  assert.deepEqual(result.nothingPending, [], "nothing pending: nothing commits");
  assert.deepEqual(result.noState, [], "without the state, the silence follows no speech");
  assert.deepEqual(result.manual, [], "no turnDetection means manual: silence commits nothing");
  assert.deepEqual(result.responding, [], "status responding counts as an active response: nothing commits");
  assert.deepEqual(result.interrupts, ["interrupt_response"], "speech while responding interrupts");
});
