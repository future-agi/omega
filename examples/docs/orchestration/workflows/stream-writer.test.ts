// getStreamWriter() in a tool node feeds custom mode; a list of modes names the path and node.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./stream-writer.ts";

test("a tool's getStreamWriter() writes reach custom mode with their path and node", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { chunks } = await main();
  assert.deepEqual(chunks, [
    { chunk: { done: 1, total: 2 }, path: [], nodeId: "load" },
    { chunk: { done: 2, total: 2 }, path: [], nodeId: "load" }
  ]);
  assert.deepEqual(log.mock.calls[0]?.arguments, [[], "load", { done: 1, total: 2 }]);
});
