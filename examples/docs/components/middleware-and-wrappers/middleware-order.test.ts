// Before-hooks in list order, after-hooks in reverse, for the model call and the tool call of every
// turn.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { main } from "./middleware-order.ts";
import { RECORDED, main as noKey } from "./middleware-order-no-key.ts";

test("before-hooks run in list order and after-hooks in reverse", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result } = await withReplay({ exchanges: RECORDED }, main);
  assert.deepEqual(result, [
    "turn 0 first.beforeModel",
    "turn 0 second.beforeModel",
    "turn 0 second.afterModel",
    "turn 0 first.afterModel",
    "turn 0 first.beforeTool",
    "turn 0 second.beforeTool",
    "turn 0 second.afterTool",
    "turn 0 first.afterTool",
    "turn 1 first.beforeModel",
    "turn 1 second.beforeModel",
    "turn 1 second.afterModel",
    "turn 1 first.afterModel"
  ]);
});

test("the no-key runner prints one line per hook call", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await noKey();
  assert.equal(log.mock.calls.length, 12);
  assert.equal(log.mock.calls[0]!.arguments[0], "turn 0 first.beforeModel");
});
