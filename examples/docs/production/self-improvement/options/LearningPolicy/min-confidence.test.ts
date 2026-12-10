// minConfidence: tool successes (0.62) and failures (0.72) are dropped below the floor.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { twoToolReplies } from "../../replies.ts";
import { main } from "./min-confidence.ts";

test("raising the floor drops successes first, then failures", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await withReplay({ exchanges: ["1", "2", "3"].flatMap(twoToolReplies) }, main);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "default (0.55)              failure candidate (agent), success candidate (agent); 0 memory records",
    "0.7                         failure candidate (agent); 0 memory records",
    "0.8                         no items; 0 memory records"
  ]);
});
