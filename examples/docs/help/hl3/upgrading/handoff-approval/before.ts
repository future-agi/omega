import { agent, createOmega, type ModelProvider } from "@omega/core";
import { deskModel } from "./desk-model.ts";

export async function main(model: ModelProvider = deskModel()) {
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
  return result.content; // expects the security agent's answer
}

if (process.argv[1] === import.meta.filename) console.log(await main());
