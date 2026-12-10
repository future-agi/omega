// onReserve and onSettle: both run in order around the call, and a reservation hook that throws
// stops the call before it is sent.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { answerReplies } from "../../replies.ts";
import { main } from "./hooks.ts";

test("the journal records the reservation before the call and the settlement after it", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result, requests } = await withReplay({ exchanges: answerReplies(1) }, () => main(true));
  assert.deepEqual(result, [
    "reserve tenant-acme:attempt:1 $0.009995",
    "settle tenant-acme:attempt:1 completed $0.000540"
  ]);
  assert.equal(requests.length, 1);
  assert.equal(requests[0]!.body.max_output_tokens, 442);
});

test("a reservation hook that throws refuses the call: nothing is sent and the run fails", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result, requests } = await withReplay({ exchanges: [] }, () => main(false));
  assert.deepEqual(result, ["run failed: spend journal unavailable"]);
  assert.equal(requests.length, 0);
});
