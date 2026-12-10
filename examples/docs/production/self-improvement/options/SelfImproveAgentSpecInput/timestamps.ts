// SelfImproveAgentSpecInput: `proposedAt`, with `gateInput.at`, makes a cycle's output identical
// run to run. proposeAgentSpecModification takes the same `proposedAt`, and a `metadata` it copies.
import { proposeAgentSpecModification, selfImproveAgentSpec, type AgentSpec } from "@omega/core";

const spec: AgentSpec = {
  id: "billing-bot",
  name: "Billing bot",
  instructions: "Answer billing questions from the knowledge base.",
  model: "openai:gpt-4o-mini",
  tools: ["search_kb"]
};
const signals = { toolFailures: { search_kb: 2 } };
const criteria = { toolFailureThreshold: 2, fallbackTools: { search_kb: "search_faq_cache" } };
const results = { baseline: { q1: { passed: false } }, candidate: { q1: { passed: true } } };

export async function main() {
  const cycle = (day: string) =>
    selfImproveAgentSpec({
      spec,
      signals,
      criteria,
      gateInput: { ...results, at: `${day}T06:05:00.000Z` },
      proposedAt: `${day}T06:00:00.000Z` // (1)
    });
  const first = cycle("2026-09-25");
  const again = cycle("2026-09-25");
  const nextDay = cycle("2026-09-26");
  const reviewed = proposeAgentSpecModification(spec, signals, criteria, {
    proposedAt: "2026-09-25T06:00:00.000Z",
    metadata: { ticket: "desk-118" } // (2)
  });
  const lines = [
    `proposed ${first.proposal.proposedAt}, gated ${first.applied?.gate.at}`,
    `same timestamps, identical outcome: ${JSON.stringify(first) === JSON.stringify(again)}`,
    `next day, same fingerprint: ${nextDay.applied?.fingerprint === first.applied?.fingerprint}`,
    `metadata ${JSON.stringify(reviewed.metadata)}, ` +
      `same fingerprint: ${reviewed.fingerprint === first.proposal.fingerprint}`
  ];
  for (const line of lines) console.log(line);
  return { first, reviewed, lines };
}

if (process.argv[1] === import.meta.filename) await main();
