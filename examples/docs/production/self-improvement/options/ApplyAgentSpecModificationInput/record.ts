// ApplyAgentSpecModificationInput: `at` and `metadata`, recorded on the result. Neither changes the
// decision or the fingerprints.
import {
  applyAgentSpecModification,
  proposeAgentSpecModification,
  type AgentSpec
} from "@omega/core";

export async function main() {
  const spec: AgentSpec = {
    id: "billing-bot",
    name: "Billing bot",
    instructions: "Answer billing questions.",
    model: "openai:gpt-4o-mini",
    tools: ["search_kb"]
  };
  const proposal = proposeAgentSpecModification(
    spec,
    { toolFailures: { search_kb: 3 } },
    { toolFailureThreshold: 2, fallbackTools: { search_kb: "search_faq_cache" } },
    { proposedAt: "2026-09-25T06:00:00.000Z" }
  );
  const results = { baseline: { q1: { passed: false } }, candidate: { q1: { passed: true } } };
  const applied = applyAgentSpecModification(spec, proposal, {
    ...results,
    at: "2026-09-25T06:05:00.000Z", // (1)
    metadata: { approvedIn: "weekly review" } // (2)
  });
  const later = applyAgentSpecModification(spec, proposal, {
    ...results,
    at: "2026-09-26T00:00:00.000Z"
  });
  const lines = [
    `gate at ${applied.gate.at}, metadata ${JSON.stringify(applied.metadata)}`,
    `same fingerprint a day later: ${applied.fingerprint === later.fingerprint}`
  ];
  for (const line of lines) console.log(line);
  return { lines, applied };
}

if (process.argv[1] === import.meta.filename) await main();
