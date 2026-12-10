// stream() on an entrypoint yields each finished task as { path, nodeId, output }, then the return with the entrypoint name as nodeId.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./entrypoint-stream.ts";

test("an entrypoint stream yields tagged updates and custom progress in order", async (t) => {
  t.mock.method(console, "log", () => {});
  const chunks = await main();
  assert.deepEqual(chunks, [
    { mode: "custom", chunk: "loading" },
    { mode: "updates", chunk: { path: ["report"], nodeId: "load", output: { rows: 3 } } },
    { mode: "updates", chunk: { path: ["report"], nodeId: "summarize", output: { summary: "3 rows" } } },
    { mode: "updates", chunk: { path: ["report"], nodeId: "report", output: { summary: "3 rows" } } }
  ]);
});
