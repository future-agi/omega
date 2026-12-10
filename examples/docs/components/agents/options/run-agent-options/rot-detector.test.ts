// `rotDetector`: an empty successful result stops an unattended run before the next model turn.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { callTools } from "../../replies.ts";
import { main } from "./rot-detector.ts";

test("the empty search result is flagged and the run halts for review instead of calling the model again", async () => {
  const exchanges = [callTools([{ id: "call_01", name: "search_orders", arguments: { email: "ana@example.com" } }])];
  const { result, requests } = await withReplay({ exchanges }, main);

  assert.equal(requests.length, 1, "no second model call");
  assert.equal(result.content, "");
  assert.deepEqual(
    result.contextRot?.map((signal) => [signal.kind, signal.toolName, signal.disposition]),
    [["empty_result_consumed", "search_orders", "halt_needs_review"]]
  );
});
