// The paused run never runs the tool; the resumed run runs it once, from the saved turn, and asks the
// model only for the answer.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { main } from "./suspend-resume.ts";
import { RECORDED, main as noKey } from "./suspend-resume-no-key.ts";

const EXPECTED = [
  "paused: Waiting for a person to approve the refund.",
  "saved turn 0, refunds so far: 0",
  "resumed: Order A-1042 is refunded.",
  "refunds: A-1042"
];

test("the saved turn resumes without a second model call for the tool", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result, requests } = await withReplay({ exchanges: RECORDED }, main);
  assert.deepEqual(result.log, EXPECTED);
  assert.equal(requests.length, 2);
  assert.equal(requests[1]!.view.toolResults[0]!.callId, "call_01");
  assert.deepEqual(result.resumed.toolResults.map((call) => `${call.name}:${call.ok}`), ["refund_order:true"]);
});

test("the no-key runner prints the pause and the resume", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await noKey();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), EXPECTED);
});
