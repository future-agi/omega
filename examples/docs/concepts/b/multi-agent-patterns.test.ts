// Multi-agent patterns page: the model asks for the handoff, and the run's maxHandoffs decides whether
// the app follows it. With 0 the request is only reported; with 1 the billing agent
// runs next, given the conversation so far.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { main } from "./multi-agent-patterns.ts";
import {
  BILLING_ANSWER,
  BILLING_INSTRUCTIONS,
  HANDOFF_EXCHANGES,
  QUESTION,
  REASON
} from "./multi-agent-patterns-replies.ts";

test("a handoff is the model's request; maxHandoffs decides whether the app routes it", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await withReplay({ exchanges: HANDOFF_EXCHANGES }, main);
  const [reported, routed] = result;

  // maxHandoffs 0: one model call, the request is surfaced on result.handoff, nothing is routed.
  assert.equal(reported?.handoff?.toAgentId, "billing");
  assert.equal(reported?.handoff?.reason, REASON);
  assert.equal(reported?.metadata?.handoffChain, undefined);

  // maxHandoffs 1: the billing agent ran next and its answer is the result.
  assert.deepEqual(routed?.metadata?.handoffChain, ["triage", "billing"]);
  assert.equal(routed?.content, BILLING_ANSWER);
  assert.equal(routed?.handoff, undefined);

  // Three model calls in all: triage, triage, then billing.
  assert.equal(requests.length, 3);
  // Only triage declares handoffs, so only triage is offered omega_handoff, limited to its list; both are offered the ask tools.
  assert.deepEqual(requests[0]!.view.tools, ["ask_agent", "ask_agent_result", "omega_handoff"]);
  const tools = requests[0]!.body.tools as { name?: string; parameters?: unknown }[];
  const schema = tools.find((tool) => tool.name === "omega_handoff")?.parameters as {
    properties: { agent: { enum: string[] } };
  };
  assert.deepEqual(schema.properties.agent.enum, ["billing"]);
  // The billing agent gets its own instructions, no handoff tool, and the conversation so far.
  assert.equal(requests[2]!.view.system, BILLING_INSTRUCTIONS);
  assert.deepEqual(requests[2]!.view.tools, ["ask_agent", "ask_agent_result"]);
  assert.ok(requests[2]!.view.messages.some((message) => message.text.includes(QUESTION)));

  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "maxHandoffs 0: triage, asked for billing",
    "maxHandoffs 1: triage -> billing"
  ]);
});
