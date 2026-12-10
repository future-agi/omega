// OmegaPrepareFrameworkOptions: how a workflow's agents must talk to each other
// (`communicationProfile`, `workflowCommunicationProfiles`).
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
const reviewTeam = defineTeam({ name: "Review Team", agents: [support, triage] });

export async function main() {
  const teamsOwn = await app.prepareFramework({ name: "Desk", workflows: [refundTeam] }); // (1)
  const compact = await app.prepareFramework({
    name: "Desk",
    workflows: [refundTeam, reviewTeam],
    communicationProfile: "compact", // (2)
    workflowCommunicationProfiles: { "review-team": "governed-deliberation" } // (3)
  });
  const none = await app.prepareFramework({
    name: "Desk",
    workflows: [refundTeam],
    communicationProfile: false // (4)
  });
  return { teamsOwn: teamsOwn.bundle, compact: compact.bundle, none: none.bundle };
}

if (process.argv[1] === import.meta.filename) await main();
