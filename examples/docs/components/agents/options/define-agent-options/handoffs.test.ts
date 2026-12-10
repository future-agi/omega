// `handoffs` and `handoffPolicies`: reported with maxHandoffs: 0, routed, blocked by requireApproval.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { answer, callTools } from "../../replies.ts";
import { main } from "./handoffs.ts";

const handOff = (id: string, agent: string, reason: string) =>
  callTools([{ id: `call_${id}`, name: "omega_handoff", arguments: { agent, reason } }], id);

test("a handoff is reported with maxHandoffs: 0, routed otherwise, and not routed without approveHandoff when its policy requires approval", async () => {
  const exchanges = [
    handOff("01", "billing", "double charge"),
    handOff("02", "billing", "double charge"),
    answer("Billing here: I refunded the duplicate charge.", "03"),
    handOff("04", "security", "account takeover")
  ];
  const { result, requests } = await withReplay({ exchanges }, main);

  assert.deepEqual(requests[0]!.view.tools, ["ask_agent", "ask_agent_result", "omega_handoff"], "an agent with `handoffs` is offered the handoff tool, after the ask tools of an app with other agents");
  const schema = JSON.stringify((requests[0]!.body.tools as { name: string; parameters: unknown }[]).find((tool) => tool.name === "omega_handoff")!.parameters);
  assert.match(schema, /"enum":\["billing","security"\]/, "the tool lists only the allowed targets");

  assert.deepEqual(result.reported.handoff, { toAgentId: "billing", reason: "double charge" });
  assert.equal(result.reported.agentId, "triage", "with maxHandoffs: 0 the request is only reported");

  assert.equal(result.routed.agentId, "billing");
  assert.equal(result.routed.content, "Billing here: I refunded the duplicate charge.");
  assert.deepEqual(result.routed.metadata?.handoffChain, ["triage", "billing"]);
  assert.equal(requests[2]!.view.system, "Resolve billing requests.");
  assert.deepEqual(requests[2]!.view.messages.map((m) => m.text), [
    "I was charged twice.",
    "Continue this task. Handoff context: double charge\n\nOriginal request: I was charged twice."
  ]);

  assert.equal(result.blocked.agentId, "triage");
  assert.deepEqual(result.blocked.metadata?.handoffBlocked, {
    toAgentId: "security",
    reason: "Handoff from triage to security requires approval (handoffPolicies requireApproval); app.run does not route it. Supply app.run's approveHandoff callback to review the request and return { approved: boolean }."
  });
  assert.equal(requests.length, 4, "the security agent never ran");
});
