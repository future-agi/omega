// The defaults the page states: strategy auto, embedding leg on (when the process has an embedder),
// BM25 and fusion off, every splice knob off, and the leg weights.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./defaults.ts";

test("the retrieval defaults are the ones the page documents", async (t) => {
  t.mock.method(console, "log", () => {});
  const values = await main();
  assert.equal(values.DEFAULT_MEMORY_RETRIEVAL_STRATEGY, "auto");
  assert.equal(values.DEFAULT_MEMORY_EMBEDDING_LEG, true);
  assert.equal(values.DEFAULT_MEMORY_LEXICAL_LEG, false);
  assert.equal(values.DEFAULT_MEMORY_RANK_FUSION, false);
  assert.equal(values.DEFAULT_MEMORY_RANK_RESOLUTION, true);
  for (const knob of ["DEFAULT_MEMORY_TERM_SPECIFICITY", "DEFAULT_MEMORY_JOIN_COMPLETION",
    "DEFAULT_MEMORY_REPLY_PROMOTION", "DEFAULT_MEMORY_LEXICAL_ASSOCIATION", "DEFAULT_MEMORY_LEG_INTERLEAVE",
    "DEFAULT_MEMORY_GIST_RESCUE", "DEFAULT_MEMORY_ANSWER_TIME_SELECTION"] as const) {
    assert.equal(values[knob], false, knob);
  }
  assert.equal(values.DEFAULT_EMBEDDING_WEIGHT, 120);
  assert.equal(values.DEFAULT_GRAPH_WEIGHT, 4);
  assert.equal(values.DEFAULT_LEXICAL_WEIGHT, 4);
  assert.equal(values.DEFAULT_RRF_K, 60);
});
