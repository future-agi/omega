// isMemoryConnector tells a connector from a plain store; a connector's projection draws the block
// with its scope and agent nodes, and its log holds the create and the attach.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./connector-surface.ts";

test("a connector exposes blocks, projections and the log; the vector store does not", async () => {
  assert.deepEqual(await main(), {
    inMemory: "nodes block:tone, scope:global, agent:trip-helper; log block.create, block.attach",
    vector: "MemoryStore only: no blocks, links or log"
  });
});
