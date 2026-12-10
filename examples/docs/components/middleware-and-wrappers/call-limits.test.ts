// toolCallLimits refuses the turn that would pass the limit before any of its calls runs;
// maxModelCalls refuses the request past the limit before it is sent.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { main } from "./call-limits.ts";
import { MODEL_LIMIT, TOOL_LIMIT, main as noKey } from "./call-limits-no-key.ts";

test("toolCallLimits: the third search is refused, and the run ends with OMEGA_TOOL_CALL_LIMIT", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result, requests } = await withReplay({ exchanges: TOOL_LIMIT }, () => main({ toolCallLimits: { search_flights: 2 } }));
  assert.deepEqual(result, { code: "OMEGA_TOOL_CALL_LIMIT", searches: 2 });
  assert.equal(requests.length, 3);
});

test("toolCallLimits['*']: the same limit on all tools together, reported with toolName '*'", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result, requests } = await withReplay({ exchanges: TOOL_LIMIT }, () => main({ toolCallLimits: { "*": 2 } }));
  assert.deepEqual(result, { code: "OMEGA_TOOL_CALL_LIMIT", searches: 2 });
  assert.equal(requests.length, 3);
});

test("maxModelCalls: the third request is never sent, and the run ends with OMEGA_MODEL_CALL_LIMIT", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result, requests } = await withReplay({ exchanges: MODEL_LIMIT }, () => main({ maxModelCalls: 2 }));
  assert.deepEqual(result, { code: "OMEGA_MODEL_CALL_LIMIT", searches: 2 });
  assert.equal(requests.length, 2);
});

test("the no-key runner prints each limit and its code", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await noKey();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "OMEGA_TOOL_CALL_LIMIT: limit 2 on search_flights, after 2 searches",
    "OMEGA_TOOL_CALL_LIMIT: limit 2 on *, after 2 searches",
    "OMEGA_MODEL_CALL_LIMIT: limit 2, after 2 searches"
  ]);
});
