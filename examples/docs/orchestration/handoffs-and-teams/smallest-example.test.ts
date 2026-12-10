// The smallest handoff: triage is offered omega_handoff (and the ask tools), its call routes the next hop to billing,
// billing receives the carried conversation and the reason, and the result records the chain.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { main } from "./smallest-example.ts";
import { RECORDED } from "./smallest-example-output.ts";

test("triage hands off, billing answers, and the chain is recorded", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result, requests } = await withReplay({ exchanges: RECORDED }, main);

  assert.deepEqual(result.metadata?.handoffChain, ["triage", "billing"]);
  assert.equal(result.metadata?.handoffBlocked, undefined);
  assert.equal(result.content, "The duplicate March charge is refunded in full within 5 business days.");
  assert.deepEqual(requests.map((request) => request.view.tools), [["ask_agent", "ask_agent_result", "omega_handoff"], ["ask_agent", "ask_agent_result"]]);
  assert.equal(requests[1]!.view.system, "Answer billing questions in one sentence.");
  assert.deepEqual(requests[1]!.view.messages.at(-1), {
    role: "user",
    text: "Continue this task. Handoff context: Duplicate charge in March.\n\nOriginal request: I was charged twice for March."
  });
});

test("a handoff payload reaches the target run as metadata.handoffPayload", async () => {
  const { agent, createOmega } = await import("@omega/core");
  const seen: unknown[] = [];
  let turn = 0;
  const scripted = {
    id: "scripted",
    supports: ["text" as const],
    billing: "free" as const,
    generate: async (request: { metadata?: unknown }) => {
      seen.push(request.metadata);
      return turn++ === 0
        ? { content: "", handoff: { toAgentId: "billing", reason: "Duplicate charge.", payload: { orderId: "A-1" } } }
        : { content: "Refunded." };
    }
  };
  const triage = agent({ id: "triage", name: "Triage", instructions: "Route.", model: "scripted", tools: [], handoffs: ["billing"] });
  const billing = agent({ id: "billing", name: "Billing", instructions: "Answer.", model: "scripted", tools: [] });
  const app = createOmega({ providers: [scripted], agents: [triage, billing] });
  const result = await app.run("triage", "I was charged twice.", { maxHandoffs: 1, metadata: { ticket: "T-9" } });

  assert.deepEqual(result.metadata?.handoffChain, ["triage", "billing"]);
  // The hop also stamps handoffFrom, the agents the conversation passed through (d085097c3).
  assert.deepEqual(seen, [{ ticket: "T-9" }, { ticket: "T-9", handoffPayload: { orderId: "A-1" }, handoffFrom: ["triage"], omegaInputContinuation: "handoff" }]);
});
