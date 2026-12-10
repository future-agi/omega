// toolCallBudget: one budget of 3 shared by two runs that plan 2 calls each. The first run spends
// 2, the second is admitted 1, and its other call fails without running.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { main } from "./tool-call-budget.ts";
import { RECORDED, main as noKey } from "./tool-call-budget-no-key.ts";

test("main runs three searches in total", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result } = await withReplay({ exchanges: RECORDED }, main);
  assert.equal(result.searched.length, 3);
});

test("two runs share one budget of three calls", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await noKey();
  assert.deepEqual(result.searched, ["lamps", "chairs", "desks"]);
  assert.deepEqual(result.second.toolResults.map((r) => r.ok), [true, false]);
  assert.equal(requests[3]!.body.tool_choice, "none", "after an unadmitted call, the next request allows no tools");
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    'search: {"query":"lamps","hits":1}',
    'search: {"query":"chairs","hits":1}',
    'search: {"query":"desks","hits":1}',
    "search: Tool call skipped: the shared tool-call budget was exhausted.",
    "ran: lamps, chairs, desks"
  ]);
});
