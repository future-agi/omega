import { agent, createOmega, type ModelProvider } from "@omega/core";
import { deskModel } from "./desk-model.ts";

export async function main(model: ModelProvider = deskModel(), approve = async () => false) {
  const triage = agent({
    id: "triage",
    name: "Triage",
    instructions: "Hand account problems to security.",
    model: model.id,
    handoffs: ["security"],
    handoffPolicies: [{ toAgentId: "security", requireApproval: true }]
  });
  const security = agent({
    id: "security",
    name: "Security",
    instructions: "Lock the account.",
    model: model.id
  });
  const app = createOmega({ providers: [model], agents: [triage, security] });

  const result = await app.run("triage", "Someone took over my account.", { maxHandoffs: 1 });
  const blocked = result.metadata?.handoffBlocked as { toAgentId: string } | undefined;
  if (blocked === undefined || !(await approve())) return result.content;
  const history = result.messages.filter((message) => message.role !== "system");
  const routed = await app.run(blocked.toAgentId, "The handoff was approved.", { history });
  return routed.content;
}

if (process.argv[1] === import.meta.filename) console.log(await main());
