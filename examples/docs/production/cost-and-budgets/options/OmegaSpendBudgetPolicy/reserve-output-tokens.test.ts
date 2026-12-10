// reserveOutputTokens: the output cap each call is sent with, and how it trades against a token
// limit. Zero or a fraction is refused before any call.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { orderReplies } from "../../replies.ts";
import { main } from "./reserve-output-tokens.ts";
import { PRICES, runUnder } from "./run-under.ts";

test("the reserve is the cap each call is sent with, lowered only when the budget cannot pay for it", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const exchanges = ["1", "2", "3", "4"].flatMap((id) => orderReplies(id));
  const { requests } = await withReplay({ exchanges }, main);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "$0.05, default (1024): answered; caps 1024, 1024; cost $0.000900",
    "$0.05, 256:            answered; caps 256, 256; cost $0.000900",
    "1600 tokens, default:  answered; caps 1024, 765; cost $0.000900",
    "1600 tokens, 256:      answered; caps 256, 256; cost $0.000900"
  ]);
  assert.deepEqual(requests.map((request) => request.body.max_output_tokens), [1024, 1024, 256, 256, 1024, 765, 256, 256]);
});

test("a reserve of 0 is refused before any request, with a RangeError", async () => {
  const { requests } = await withReplay({ exchanges: [] }, () =>
    assert.rejects(
      runUnder({ maxRunUsd: 0.05, reserveOutputTokens: 0, priceTable: PRICES }),
      (error: Error) => error instanceof RangeError && /reserveOutputTokens must be a positive safe integer/.test(error.message)
    )
  );
  assert.equal(requests.length, 0);
});
