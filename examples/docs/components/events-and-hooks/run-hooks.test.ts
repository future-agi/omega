// The hooks fire in a fixed order around each model call and each tool call.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { main } from "./run-hooks.ts";
import { RECORDED, main as noKey } from "./run-hooks-no-key.ts";

const EXPECTED = [
  "turn 0  onModelResponse         tool calls: 1",
  "turn 0  onToolPlan              lookup_order",
  "turn 0  onToolExecutionStarted  lookup_order",
  "turn 0  onToolExecutionSettled  lookup_order ok=true",
  "turn 0  onToolResult            lookup_order (call_01)",
  "turn 0  onTurnCommitted         4 messages",
  "turn 1  onModelResponse         tool calls: 0"
];

test("each hook fires once per event, in this order", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result, requests } = await withReplay({ exchanges: RECORDED }, main);
  assert.deepEqual(result, EXPECTED);
  assert.equal(requests.length, 2);
});

test("the no-key runner prints the order", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await noKey();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), EXPECTED);
});
