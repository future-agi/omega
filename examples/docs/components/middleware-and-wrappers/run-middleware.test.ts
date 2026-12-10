// The tool runs with the edited id, the model never reads the internal note, and the run records
// which middleware changed what.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { main } from "./run-middleware.ts";
import { RECORDED, main as noKey } from "./run-middleware-no-key.ts";

test("the tool runs with the edited arguments", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result } = await withReplay({ exchanges: RECORDED }, main);
  const [call] = result.toolResults;
  assert.equal((call!.content as { orderId: string }).orderId, "A-1042");
  assert.deepEqual(call!.metadata?.["argumentsEditedBy"], ["normalize-order-ids"]);
});

test("the model never reads the field afterTool removed", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result, requests } = await withReplay({ exchanges: RECORDED }, main);
  assert.equal(requests.length, 2);
  assert.doesNotMatch(requests[1]!.view.toolResults[0]!.output, /manual review/);
  assert.deepEqual(result.toolResults[0]!.content, { orderId: "A-1042", status: "shipped" });
  assert.deepEqual(result.toolResults[0]!.metadata?.["resultEditedBy"], ["hide-internal-notes"]);
});

test("the transcript keeps the call the model made", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result } = await withReplay({ exchanges: RECORDED }, main);
  const assistant = result.messages.find((message) => message.toolCalls?.length);
  assert.deepEqual(assistant?.toolCalls?.[0]?.arguments, { orderId: " a-1042 " });
});

test("the no-key runner prints the result, who edited it and the answer", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await noKey();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    'tool result: {"orderId":"A-1042","status":"shipped"}',
    "arguments edited by: normalize-order-ids",
    "result edited by: hide-internal-notes",
    "answer: Order A-1042 has shipped."
  ]);
});
