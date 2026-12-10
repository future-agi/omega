// The call-level options: a different endpoint, extra headers, the clock, a deadline and the poll method.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./overrides.ts";
import { main as output } from "./overrides-output.ts";

test("each option changes the call as documented", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, primary, standby } = await output();
  assert.equal(result.moved.invocation.metadata?.dispatch && (result.moved.invocation.metadata.dispatch as { endpoint: string }).endpoint, `${standby.url}/invoke`);
  assert.equal(result.late.invocation.status, "timed_out");
  assert.equal(primary.requests.length, 1, "the primary received the job and never answered");
  assert.equal(standby.requests[1]!.body.invocationId, "job-1", "a POST poll sends the packet as its body");
  assert.equal(typeof main, "function");
  assert.deepEqual(log.mock.calls.map((call) => String(call.arguments[0])), [
    "standby: accepted, started 2026-09-25T09:00:00.000Z",
    "primary with a 200 ms deadline: timed_out",
    "poll by POST: succeeded",
    "standby got x-request-id req-77; poll POST /status/job-1"
  ]);
});
