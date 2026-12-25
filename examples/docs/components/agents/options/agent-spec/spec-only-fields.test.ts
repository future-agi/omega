// AgentSpec-only fields: temperature on the wire; fail_fast stops the run at a failed tool.
import assert from "node:assert/strict";
import { test } from "node:test";
import { replyExchange, withReplay } from "@omega/core/testing";
import { MODELS } from "../../../../_shared/models.ts";
import { main } from "./spec-only-fields.ts";

test("temperature is sent to the model, and fail_fast halts where forgiving lets the model recover", async () => {
  const charge = (id: string, reply: string) => replyExchange(MODELS.anthropic, { id: reply, toolCalls: [{ id, name: "charge_card", arguments: { amountUsd: 20 } }] });
  const exchanges = [charge("call_01", "01"), charge("call_02", "02"), replyExchange(MODELS.anthropic, { id: "03", text: "The card was declined." })];
  const { result, requests } = await withReplay({ exchanges }, main);

  assert.equal(requests[0]!.body.temperature, 0.2);
  assert.equal(requests[1]!.body.temperature, undefined, "the agent() spec sets no temperature");

  assert.deepEqual(result.strict.reliabilitySignals, [
    { protocol: "omega-reliability-policy/v0", toolCallId: "call_01", toolName: "charge_card", turn: 0, disposition: "fail_fast", error: "card declined" }
  ]);
  assert.equal(result.strict.content, "", "the run stopped after the failed tool, with no answer");
  assert.equal(result.forgiving.content, "The card was declined.");
  assert.equal(result.forgiving.reliabilitySignals, undefined);
  assert.equal(requests.length, 3, "one call for the strict run, two for the forgiving one");
});
