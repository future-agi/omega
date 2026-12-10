// Routes that need approval: app.run asks the run's approveHandoff handler, waits for its answer, and
// routes the handoff only on a yes. A refusal keeps the handoff on the result, blocked.
import {
  agent,
  createOmega,
  createProviderFromModel,
  type HandoffApprovalHandler
} from "@omega/core";

const model = "openai:gpt-4o-mini";

export const agents = [
  agent({
    id: "triage",
    name: "Triage",
    instructions: "Hand account takeovers to security.",
    model,
    tools: [],
    handoffs: ["security"],
    handoffPolicies: [{ toAgentId: "security", requireApproval: true, purpose: "account takeover" }] // (1)
  }),
  agent({ id: "security", name: "Security", instructions: "Lock and recover accounts.", model, tools: [] })
];

export const securityLead: HandoffApprovalHandler = async (request) => { // (2)
  if (request.reason.includes("takeover")) return { approved: true, reviewerId: "security-lead" };
  return { approved: false, reason: "Only takeovers go to security.", reviewerId: "security-lead" };
};

export async function main(approveHandoff: HandoffApprovalHandler = securityLead) {
  const app = createOmega({ providers: [createProviderFromModel(model)], agents });
  return app.run("triage", "Someone changed my password and my email.", {
    maxHandoffs: 1,
    approveHandoff // (3)
  });
}

if (process.argv[1] === import.meta.filename) await main();
