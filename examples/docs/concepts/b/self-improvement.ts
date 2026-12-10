// Self-improvement: measured failures become a typed proposal, and the promotion gate decides from
// held-out results. A candidate that fixes three questions is applied; one that fixes three but
// breaks a question that used to pass is refused. The applied change can be rolled back exactly.
import {
  applyAgentSpecModification,
  proposeAgentSpecModification,
  rollbackAgentSpecModification,
  type AgentSpec
} from "@omega/core";

const spec: AgentSpec = {
  id: "billing-bot",
  name: "Billing bot",
  instructions: "Answer billing questions from the knowledge base.",
  model: "openai:gpt-4o-mini",
  tools: ["search_kb"]
};
const pass = { passed: true };
const fail = { passed: false };

export async function main() {
  const proposal = proposeAgentSpecModification(
    spec,
    { toolFailures: { search_kb: 3 } }, // (1)
    { toolFailureThreshold: 2, fallbackTools: { search_kb: "search_faq_cache" } } // (2)
  );
  const baseline = { q1: pass, q2: fail, q3: fail, q4: fail }; // (3)
  const fixesThree = applyAgentSpecModification(spec, proposal, {
    baseline,
    candidate: { q1: pass, q2: pass, q3: pass, q4: pass }
  });
  const breaksOne = applyAgentSpecModification(spec, proposal, {
    baseline,
    candidate: { q1: fail, q2: pass, q3: pass, q4: pass } // (4)
  });
  const restored = rollbackAgentSpecModification(fixesThree); // (5)

  console.log(`proposal: ${proposal.changes.map((c) => `${c.kind} on ${c.field}`).join(", ")}`);
  console.log(`fixes three: ${fixesThree.decision}, tools ${fixesThree.spec.tools?.join(" + ")}`);
  console.log(`breaks q1: ${breaksOne.decision}, ${breaksOne.gate.reasons.at(-1)}`);
  console.log(`rollback restores tools ${restored.tools?.join(" + ")}`);
  return { proposal, fixesThree, breaksOne, restored };
}

if (process.argv[1] === import.meta.filename) await main();
