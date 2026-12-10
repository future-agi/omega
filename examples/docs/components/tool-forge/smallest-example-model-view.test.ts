// Pins the Tool forge page's "What the model sees" block: forge_tool on every agent request,
// the new tool from the request after adoption, and the forge result the model read.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./smallest-example-model-view.ts";

test("the model view shows the tools offered on each request and the results sent back", async () => {
  const lines = await main();
  assert.equal(lines[0], "request 1 (the agent) offers: forge_tool");
  assert.equal(lines[1], "request 2 (the tool writer) offers: no tools");
  assert.equal(lines[2], "request 3 (the agent) offers: forge_tool, p95_latency");
  assert.ok(lines.includes("    adopted: true"));
  assert.ok(lines.some((line) => line.startsWith('    hint: "[TOOL-FORGE] Forged + adopted a new tool')));
  assert.deepEqual(lines.slice(-3), [
    "request 4 (the agent) offers: forge_tool, p95_latency",
    "  tool result call_02:",
    "    p95: 400"
  ]);
});
