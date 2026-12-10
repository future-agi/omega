// OmegaAppProofReleaseEvidenceOptions: prove an app with its eval suites and simulations, then turn
// the proof into release evidence that `omega release create --app-proof-evidence` reads.
import { writeFileSync } from "node:fs";
import { agent, createOmega, createOmegaAppProofReleaseEvidence, echoModel, withOmegaEvidenceIntegrity } from "@omega/core";

export async function main(file = "proof.json") {
  const app = createOmega({
    providers: [echoModel()],
    agents: [agent({ name: "Summarizer", instructions: "Summarize the ticket.", model: "echo" })]
  });
  const proof = await app.prove({ // (1)
    evals: [{ name: "Names it", cases: [{ input: "A-100?", expectedOutputContains: "A-100" }] }],
    simulations: [
      { name: "Follow-up", turns: [{ input: "Still no A-100?", expectedOutputContains: "A-100" }] }
    ],
    metadata: { release: "2.1.0" }
  });

  const derived = createOmegaAppProofReleaseEvidence(proof); // (2)
  const named = createOmegaAppProofReleaseEvidence(proof, {
    id: "proof-2-1-0", // (3)
    uri: "https://ci.example.com/proofs/2.1.0.json", // (4)
    metadata: { commit: "4f2c9e1" } // (5)
  });
  writeFileSync(file, JSON.stringify(withOmegaEvidenceIntegrity(named))); // (6)
  return { proof, derived, named };
}

if (process.argv[1] === import.meta.filename) await main();
