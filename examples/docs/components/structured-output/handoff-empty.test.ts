// runJson with an agent that hands off: the handoff is routed and billing's contract checks the reply.
import assert from "node:assert/strict";
import { test } from "node:test";
import { replyExchange, withReplay } from "@omega/core/testing";
import { main } from "./handoff-empty.ts";
import { MODEL, reply } from "./replies.ts";

const handOff = (id: string) =>
  replyExchange(MODEL, {
    id,
    toolCalls: [{ id: `call_${id}`, name: "omega_handoff", arguments: { agent: "billing", reason: "double charge" } }]
  });
const BILLING_JSON = '{"refund":true,"reply":"Refunded the duplicate charge on order A-1042."}';

test("runJson routes triage to billing and checks billing's contract; with maxHandoffs: 0 it throws the empty-content error", async () => {
  const { result, requests } = await withReplay({ exchanges: [handOff("01"), reply(BILLING_JSON, "02"), handOff("03")] }, main);

  assert.deepEqual(result.value, { refund: true, reply: "Refunded the duplicate charge on order A-1042." });
  assert.deepEqual(result.chain, ["triage", "billing"]);
  assert.equal(result.thrown, "Structured output expected JSON, but the model returned empty content.");
  assert.equal(requests.length, 3, "triage, billing, then triage alone: maxHandoffs: 0 routes nothing");
  assert.ok(requests[0]!.view.system.startsWith("Hand billing questions"));
  assert.ok(requests[1]!.view.system.startsWith("Resolve billing requests."));
  assert.ok(requests[1]!.view.system.includes('"refund"'), "billing is shown its own output contract");
  assert.ok(requests[2]!.view.system.startsWith("Hand billing questions"));
});
