// A failed bidder is never awarded; a bid below the reserve is listed but not awarded; the fallback
// runs the task, and without one the run throws AuctionSwarmError with code auction_no_award.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./no-award.ts";

test("reserve, fallback and the no-award error", async () => {
  assert.deepEqual(await main(), {
    withFallback: {
      winner: "generalist",
      fallback: true,
      text: "generalist handled it.",
      bids: [["cautious", 0.2]],
      failures: ["flaky"]
    },
    noAward: { code: "auction_no_award", bids: ["cautious"], failures: ["flaky"] }
  });
});
