// ToolOutcomeInput: a "missing" defect gives an argument hint, correctedArgs become learned values
// with a constraint, and injectedId names the hints; injectedEmbedder decides which scenarios merge.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./outcomes.ts";

test("defect, correctedArgs and the embedder shape what is learned", async (t) => {
  t.mock.method(console, "log", () => {});
  assert.deepEqual(await main(), [
    'hint: [TOOL-SKILL] "search_orders" tends to FAIL on args `status` (success ~50% over 4 calls)',
    "top highlight: hint-1 (argument_prior) ARGUMENT PRIOR: When calling 'search_orders' in scenario " +
      "'open orders', the following args FAILED: {\"status\":\"OPEN\"} (reason: status must be lowercase). " +
      "The corrected args that SUCCEEDED: {\"status\":\"open\"}.",
    'learned values: {"status":{"samples":["open","closed"],"constraint":"corrected after \'missing\' defect"}}',
    "highlights with the default embedder: 2",
    "highlights when every scenario embeds the same: 1"
  ]);
});
