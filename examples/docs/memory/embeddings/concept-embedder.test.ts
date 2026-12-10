// Without an embedder the only record with any signal is the wrong one (it shares "the"). With the
// concept embedder the invoice policy arrives at cosine 1 x 120, and the espresso record's score is
// unchanged: the embedding term is added, never substituted.
import assert from "node:assert/strict";
import { test } from "node:test";
import { conceptEmbedder, main } from "./concept-embedder.ts";

test("the embedding leg reaches a record that shares no content word with the question", async (t) => {
  t.mock.method(console, "log", () => {});
  assert.deepEqual(await main(), {
    "no embedder": ["2.80  The office espresso machine is descaled every March."],
    "concept-v1": [
      "121.20  Invoices above 50,000 USD need a second signature.",
      "2.80  The office espresso machine is descaled every March."
    ]
  });
  assert.deepEqual(conceptEmbedder.embed("who must sign the big bills"), [1, 1, 1, 0]);
});
