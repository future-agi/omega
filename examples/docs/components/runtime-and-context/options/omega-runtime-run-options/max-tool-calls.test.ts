// maxToolCalls: 1 admits the first planned call only. The second never runs; the model reads a
// content-free failure for it, and the next request has tool calls turned off.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { main } from "./max-tool-calls.ts";
import { RECORDED, main as noKey } from "./max-tool-calls-no-key.ts";

test("only one call runs, and the model is told why the other did not", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result, requests } = await withReplay({ exchanges: RECORDED }, main);
  assert.deepEqual(result.toolResults.map((r) => r.ok), [true, false]);
  assert.equal(requests[1]!.body.tool_choice, "none");
  assert.equal(
    requests[1]!.view.toolResults[1]!.output,
    '{"ok":false,"error":"runtime tool call budget exhausted","maxToolCalls":1}'
  );
});

test("the no-key runner prints both results and the one side effect", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await noKey();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    'charge_card: {"charged":20}',
    "charge_card: Tool call skipped: this run reached its maximum of 1 planned tool calls.",
    "side effects: charged 20"
  ]);
});
