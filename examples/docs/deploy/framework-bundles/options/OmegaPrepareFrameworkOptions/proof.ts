// OmegaPrepareFrameworkOptions: run a proof plan on the app while preparing the bundle (`proof`), and
// turn its result into release evidence (`proofEvidence`).
import { agent, createOmega, createProviderFromModel } from "@omega/core";

export async function main() {
  const support = agent({
    name: "Support",
    instructions: "Answer questions about the refund policy in one or two sentences.",
    model: "openai:gpt-4o-mini"
  });
  const app = createOmega({
    agents: [support],
    providers: [createProviderFromModel(support.spec.model)]
  });
  const proof = {
    evals: [{
      name: "Refund answers",
      cases: [{ input: "Can I return a gift?", expectedOutputContains: "30 days" }]
    }]
  };

  const released = await app.prepareFramework({
    name: "Support Desk",
    files: false,
    proof, // (1)
    proofEvidence: {
      id: "support-desk-1.0.0",
      uri: "releases/support-desk-1.0.0/proof.json",
      metadata: { approvedBy: "support-lead" }
    } // (2)
  });

  const proofOnly = await app.prepareFramework({
    name: "Support Desk",
    files: false,
    proof,
    proofEvidence: false // (3)
  });

  let emptyPlan = "";
  try {
    await app.prepareFramework({ name: "Support Desk", files: false, proof: {} }); // (4)
  } catch (error) {
    emptyPlan = (error as Error).message;
  }

  return { released, proofOnly, emptyPlan };
}

if (process.argv[1] === import.meta.filename) await main();
