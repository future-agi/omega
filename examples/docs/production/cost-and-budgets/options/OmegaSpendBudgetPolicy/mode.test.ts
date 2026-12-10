// mode: block refuses the call that would pass the limit; warn sends every call with no cap, records
// a model.spend_budget.warned event per overrun, and prices nothing.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { orderReplies } from "../../replies.ts";
import { main } from "./mode.ts";

test("block refuses; warn lets the calls through, uncapped and unpriced", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const exchanges = [...orderReplies("warn"), ...orderReplies("ok")];
  const { requests } = await withReplay({ exchanges }, main);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "block:                  refused before call 1: tokens, limit 400, projected 513",
    "warn:                   answered; no caps; 2 warnings; no cost",
    "warn, within the limit: answered; no caps; no cost"
  ]);
  assert.equal(requests.length, 4, "the block run sent nothing");
  assert.equal(requests.some((request) => "max_output_tokens" in request.body), false, "warn sends no output cap");
});
