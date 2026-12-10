// maxHandoffs' effect: with 0 the handoff is only surfaced; with 1 the target runs next,
// in the same session.
import assert from "node:assert/strict";
import { test } from "node:test";
import { MODELS } from "../../../../_shared/models.ts";
import { replyExchange, withReplay } from "@omega/core/testing";
import { main } from "./handoffs.ts";

const handoff = (n: string) =>
  replyExchange(MODELS.openai, {
    id: n,
    toolCalls: [{ id: `call_${n}`, name: "omega_handoff", arguments: { agent: "billing", reason: "double charge" } }]
  }, { tools: ["ask_agent", "ask_agent_result", "omega_handoff"] });

test("maxHandoffs routes the handoff inside the session run", async () => {
  const exchanges = [
    handoff("01"),
    handoff("02"),
    replyExchange(MODELS.openai, { id: "03", text: "I have refunded the second charge." }, {
      system: "Answer billing questions.",
      userIncludes: ["Handoff context: double charge"]
    })
  ];
  const { result, requests } = await withReplay({ exchanges }, main);

  assert.equal(result.surfaced.agentId, "triage");
  assert.equal(result.surfaced.handoff?.toAgentId, "billing");
  assert.equal(result.routed.agentId, "billing");
  assert.equal(result.routed.content, "I have refunded the second charge.");
  assert.deepEqual(result.routed.metadata?.handoffChain, ["triage", "billing"]);
  assert.equal(result.routed.sessionId, "desk-7");
  assert.equal(requests.length, 3);
});
