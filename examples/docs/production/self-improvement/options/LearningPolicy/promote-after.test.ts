// promoteAfter: under 10 one run's lessons wait, approved, with no memory written; a spec file with a
// value below 1 fails validation.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { twoToolReplies } from "../../replies.ts";
import { main } from "./promote-after.ts";

test("1 promotes on the first evidence, 10 waits; 0 is refused by validateAgentSpec", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await withReplay({ exchanges: ["1", "2"].flatMap(twoToolReplies) }, main);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "automatic, promoteAfter 1   failure promoted (agent), success promoted (agent); 2 memory records",
    "automatic, promoteAfter 10  failure approved (agent), success approved (agent); 0 memory records",
    "promoteAfter 0 in a spec file: $.learning.promoteAfter must be a positive integer."
  ]);
});
