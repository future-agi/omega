// A spend budget with no price for a vendor model refuses the first call before it is sent; with a
// price table, the same run goes through.
import assert from "node:assert/strict";
import { test } from "node:test";
import { MODELS } from "../../../../_shared/models.ts";
import { installReplayFetch, replyExchange, withReplay } from "@omega/core/testing";
import { main } from "./budget.ts";
import { runUnpriced } from "./what-you-see.ts";

test("unpriced: refused before dispatch, with dimension usd, and no request is sent", async () => {
  const replay = installReplayFetch({ exchanges: [] });
  try {
    await assert.rejects(runUnpriced(), { name: "OmegaSpendBudgetExceededError", dimension: "usd" });
  } finally {
    replay.restore();
  }
  assert.equal(replay.requests.length, 0);
});

test("priced: the call goes out with an output cap the budget can pay for, and the run answers", async () => {
  const answer = "Lisbon is the capital of Portugal.";
  const { result, requests } = await withReplay({ exchanges: [replyExchange(MODELS.openai, { text: answer })] }, () => main());
  assert.equal(result, answer);
  assert.equal(typeof requests[0]!.body.max_output_tokens, "number");
});
