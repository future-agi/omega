// OmegaPrepareFrameworkOptions: what the bundle holds (`agents`, `workflows`).
import { agent, createOmega, defineTeam } from "@omega/core";

const triage = agent({
  name: "Triage",
  instructions: "Decide whether a message is about a refund.",
  model: "openai:gpt-4o-mini"
});
const support = agent({
  name: "Support",
  instructions: "Answer questions about the refund policy.",
  model: "openai:gpt-4o-mini"
});
const app = createOmega({ agents: [triage, support] });
const refundTeam = defineTeam({ name: "Refund Team", agents: [triage, support] });

export async function main() {
  const everyAgent = await app.prepareFramework({ name: "Desk" }); // (1)
  const oneAgent = await app.prepareFramework({ name: "Desk", agents: [support] });
  const teamOnly = await app.prepareFramework({
    name: "Desk",
    agents: [],
    workflows: [refundTeam] // (2)
  });

  let empty = "";
  try {
    await app.prepareFramework({ name: "Desk", agents: [] }); // (3)
  } catch (error) {
    empty = (error as Error).message;
  }

  return {
    everyAgent: everyAgent.bundle,
    oneAgent: oneAgent.bundle,
    teamOnly: teamOnly.bundle,
    empty
  };
}

if (process.argv[1] === import.meta.filename) await main();
