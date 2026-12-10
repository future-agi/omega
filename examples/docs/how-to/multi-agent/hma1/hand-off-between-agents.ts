// How-to "Hand off between agents": a triage desk hands each customer to a billing or a security
// specialist. app.run routes the billing handoff; the security route needs a person's approval,
// so app.run refuses it and your code asks before it runs the specialist.
// Step 1 is the specialists, step 2 the triage desk, step 3 the routing and step 4 the approval.
import { agent, createOmega, createProviderFromModel, type RunOutput } from "@omega/core";

export const billing = agent({
  id: "billing",
  name: "Billing",
  instructions: "Refund a duplicate charge in full. Answer in one sentence.",
  model: "openai:gpt-4o-mini",
  tools: [] // (1)
});
export const security = agent({
  id: "security",
  name: "Security",
  instructions: "Lock a taken-over account and say so in one sentence.",
  model: "openai:gpt-4o-mini",
  tools: []
});

// Step 2: the triage desk, which may hand off to either specialist.
export const triage = agent({
  id: "triage",
  name: "Triage desk",
  instructions: "Hand billing questions to billing and account takeovers to security.",
  model: "openai:gpt-4o-mini",
  tools: [],
  handoffs: ["billing", "security"], // (1)
  handoffPolicies: [{ toAgentId: "security", requireApproval: true }] // (2)
});

// Step 3: route the conversation. Your approver gets any route that app.run refuses.
/** What app.run reports on `metadata.handoffBlocked` when it refuses a route. */
export interface BlockedHandoff {
  readonly toAgentId: string;
  readonly reason: string;
}
/** Your approval step: a person, a queue or a policy. Resolve true to let the handoff run. */
export type Approver = (blocked: BlockedHandoff) => boolean | Promise<boolean>;

export async function main(question: string, approve: Approver): Promise<RunOutput> {
  const app = createOmega({
    providers: [createProviderFromModel("openai:gpt-4o-mini")],
    agents: [triage, billing, security] // (1)
  });
  const first = await app.run("triage", question, { maxHandoffs: 1 }); // (2)

  // Step 4: ask before a route that needs approval.
  const blocked = first.metadata?.handoffBlocked as BlockedHandoff | undefined;
  if (blocked === undefined || !(await approve(blocked))) return first; // (1)
  const reason = first.handoff?.reason ?? "approved";
  return app.run(blocked.toAgentId, `Continue this task. Approved handoff: ${reason}`, {
    history: first.messages.filter((message) => message.role !== "system") // (2)
  });
}

if (process.argv[1] === import.meta.filename) {
  const result = await main(process.argv[2] ?? "I was charged twice for May.", () => false);
  console.log(`${result.agentId}: ${String(result.content)}`);
}
