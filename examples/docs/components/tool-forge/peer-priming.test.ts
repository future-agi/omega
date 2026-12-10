// The forge's skill library: from the second forge on, the code writer sees the tools this forge
// already adopted, most similar first; the embedder decides the order.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main, peersSeen } from "./peer-priming.ts";

test("each writer call sees the earlier tools, ranked by the embedder", async (t) => {
  t.mock.method(console, "log", () => {});
  assert.deepEqual(await main(), [
    "default embedder: p99_latency's writer saw human_bytes, p95_latency",
    "topic embedder: p99_latency's writer saw p95_latency, human_bytes"
  ]);
  // The first forge had no peers; the second saw the first.
  assert.deepEqual(peersSeen.slice(0, 2), [[], ["human_bytes"]]);
});
