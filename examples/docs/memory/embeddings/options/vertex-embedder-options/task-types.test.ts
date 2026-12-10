// By default each side gets its task_type and a text with no side gets none; `false` sends none and
// drops `+task_type` from the embedder id, which keys vector caches.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./task-types.ts";

test("taskTypes sets the task_type per side and the embedder id", async () => {
  const { sent, ids } = await main();
  assert.deepEqual(sent, {
    default: ["RETRIEVAL_DOCUMENT", "RETRIEVAL_QUERY", undefined],
    custom: ["SEMANTIC_SIMILARITY", "SEMANTIC_SIMILARITY", undefined],
    off: [undefined, undefined, undefined]
  });
  assert.deepEqual(ids, {
    default: "vertex-embedder:text-embedding-004+task_type",
    custom: "vertex-embedder:text-embedding-004+task_type",
    off: "vertex-embedder:text-embedding-004"
  });
});
