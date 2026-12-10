// "Hand off between agents": triage is offered only omega_handoff, limited to its two specialists;
// app.run routes the billing handoff with the conversation so far; the security route is refused
// until the approver says yes, and then only your code runs security.
import assert from "node:assert/strict";
import { test } from "node:test";
import { agent, createOmega, createProviderFromModel } from "@omega/core";
import { replyExchange, withReplay } from "@omega/core/testing";
import { billing, security, triage } from "./hand-off-between-agents.ts";
import {
  converse,
  main as check,
  REFUND,
  REFUND_QUESTION,
  TAKEOVER,
  TAKEOVER_APPROVED,
  TAKEOVER_QUESTION
} from "./hand-off-between-agents-check.ts";

const REFUSED = "Handoff from triage to security requires approval (handoffPolicies requireApproval); app.run does not route it. Supply app.run's approveHandoff callback to review the request and return { approved: boolean }.";

test("steps 1 and 2: only triage can hand off, to the two specialists", () => {
  assert.deepEqual(triage.spec.handoffs, ["billing", "security"]);
  assert.deepEqual(triage.spec.handoffPolicies, [{ toAgentId: "security", requireApproval: true }]);
  for (const specialist of [billing, security]) {
    assert.deepEqual(specialist.spec.tools, []);
    assert.equal(specialist.spec.handoffs, undefined);
  }
});

test("step 3: the billing handoff is routed, with the conversation so far", async () => {
  const { result, asked, requests } = await converse("refund", REFUND_QUESTION, REFUND, false);
  assert.deepEqual(result.metadata?.handoffChain, ["triage", "billing"]);
  assert.equal(result.metadata?.handoffBlocked, undefined);
  assert.equal(asked.length, 0, "a route without requireApproval never reaches the approver");

  const offered = requests[0]!.body.tools as { name: string; parameters: { properties: { agent: { enum: string[] } } } }[];
  assert.deepEqual(offered.map((tool) => tool.name), ["ask_agent", "ask_agent_result", "omega_handoff"]);
  assert.deepEqual(offered.find((tool) => tool.name === "omega_handoff")!.parameters.properties.agent.enum, ["billing", "security"]);

  const hop = requests[1]!.view;
  assert.equal(hop.system, billing.spec.instructions);
  assert.deepEqual(hop.tools, ["ask_agent", "ask_agent_result"]); // no registered tools, only the ask tools
  assert.deepEqual(hop.messages.filter((m) => m.role === "user").map((m) => m.text), [
    REFUND_QUESTION,
    `Continue this task. Handoff context: Duplicate charge on the May invoice.\n\nOriginal request: ${REFUND_QUESTION}`
  ]);
  assert.match(hop.toolResults[0]!.output, /"toAgentId":"billing"/);
});

test("step 4: the security route waits for the approver", async () => {
  const declined = await converse("no", TAKEOVER_QUESTION, TAKEOVER, false);
  assert.equal(declined.requests.length, 1, "security's model is never called");
  assert.equal(declined.result.agentId, "triage");
  assert.equal(declined.result.handoff?.toAgentId, "security");
  assert.deepEqual(declined.result.metadata?.handoffBlocked, { toAgentId: "security", reason: REFUSED });
  assert.deepEqual(declined.asked, [{ toAgentId: "security", reason: REFUSED }]);

  const approved = await converse("yes", TAKEOVER_QUESTION, TAKEOVER_APPROVED, true);
  assert.equal(approved.result.agentId, "security");
  assert.equal(approved.result.metadata?.handoffChain, undefined, "your own run is not a routed hop");
  const hop = approved.requests[1]!.view;
  assert.equal(hop.system, security.spec.instructions);
  assert.ok(hop.messages.some((m) => m.role === "user" && m.text === TAKEOVER_QUESTION), "the conversation is carried");
});

test("without requireApproval, app.run routes the security handoff itself", async () => {
  const open = agent({
    id: "triage",
    name: "Triage desk",
    instructions: triage.spec.instructions,
    model: "openai:gpt-4o-mini",
    tools: [],
    handoffs: ["billing", "security"]
  });
  const { result } = await withReplay({ exchanges: [TAKEOVER[0]!, replyExchange("openai:gpt-4o-mini", { id: "09", text: "Locked." })] }, () =>
    createOmega({ providers: [createProviderFromModel("openai:gpt-4o-mini")], agents: [open, billing, security] })
      .run("triage", TAKEOVER_QUESTION, { maxHandoffs: 1 })
  );
  assert.deepEqual(result.metadata?.handoffChain, ["triage", "security"]);
});

test("check that it works: the page's output", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await check();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "refund: triage -> billing",
    "  billing: Your duplicate May charge is refunded in full.",
    "takeover, not approved: triage",
    `  blocked: ${REFUSED}`,
    "  triage: Passing you to the right team.",
    "takeover, approved: triage, then security",
    `  blocked: ${REFUSED}`,
    "  security: Your account is locked; reset your password from our email."
  ]);
});
