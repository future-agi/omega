// The paused run waits with its reason and metadata; resume replaces the input, records a checkpoint
// and dispatches at once. waitForInput and cancel change the record only; waitForInput refuses a running run.
import assert from "node:assert/strict";
import { test } from "node:test";
import { MODELS } from "../../../../_shared/models.ts";
import { replyExchange, withReplay } from "@omega/core/testing";
import { main } from "./lifecycle.ts";

test("paused submit, resume with new input, waitForInput, cancel, and a refused wait-for-input", async () => {
  const exchanges = [replyExchange(MODELS.openai, { text: "Order 88 is refunded." }, {
    userIncludes: ["Refund order 88: fraud check passed."]
  })];
  const { result, requests } = await withReplay({ exchanges }, main);
  assert.equal(requests.length, 1, "only the resumed run called the model");

  assert.equal(result.held.status, "paused");
  assert.deepEqual(result.held.checkpoints.map((c) => [c.status, c.reason]), [["paused", "Waiting for the fraud check."]]);
  assert.equal(result.held.metadata!.ticket, "T-88");

  assert.equal(result.released.status, "succeeded");
  assert.equal(result.released.input.input, "Refund order 88: fraud check passed.");
  assert.deepEqual(result.released.checkpoints.map((c) => [c.status, c.reason]), [
    ["paused", "Waiting for the fraud check."],
    ["queued", "Resumed by operator."]
  ]);
  assert.deepEqual(result.released.checkpoints[1]!.metadata, { checkedBy: "fraud-bot" });

  assert.equal(result.parked.status, "waiting_for_input");
  assert.equal(result.cancelled.status, "cancelled");
  assert.match(result.refused, /^Durable run durable_run_\S+ is running; wait-for-input applies to queued runs\. Pause it, cancel it or wait for it to finish\.$/);
});
