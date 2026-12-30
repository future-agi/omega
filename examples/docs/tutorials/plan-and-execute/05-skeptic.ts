// Step 5 of "Plan, execute and check": a check you cannot write as code. The id check proves every
// change is listed; it cannot tell whether a line says what the change does. A second model, the
// skeptic, reads the draft next to what the writer read, and names a concrete flaw or accepts.
import {
  AdversarialVerificationExhaustedError,
  createModelAdversarialVerifier,
  createProviderFromModel,
  runAgent,
  type AdversarialVerifier,
  type AdversarialVerifyResult,
  type ModelProvider,
  type NodeSolver
} from "@future-agi/omega-core";
import { writerAgent } from "./01-fixed-plan.ts";
import { WRITER_ID } from "./02-check-each-answer.ts";

export const FIXES = "Fixes in v2.4: #412, #418, #420";

export async function main(
  provider: ModelProvider = createProviderFromModel("openai:gpt-6-luna")
) {
  const skeptic = createModelAdversarialVerifier({
    generate: async (prompt) => { // (1)
      const reader = { name: "Skeptic", instructions: "Find the flaw.", model: provider.id };
      return String((await runAgent(reader, prompt, { providers: [provider] })).content);
    }
  });
  const verdicts: AdversarialVerifyResult[] = [];
  const verifier: AdversarialVerifier = {
    verify: async (input) => {
      const verdict = await skeptic.verify(input);
      verdicts.push(verdict); // (2)
      return verdict;
    }
  };
  const result = await runAgent(writerAgent(provider.id), FIXES, {
    providers: [provider],
    adversarialVerify: { verifier, maxRetries: 1 } // (3)
  });
  for (const [index, verdict] of verdicts.entries()) {
    const said = verdict.accept ? "accepted" : `refuted: ${verdict.refutation}`;
    const none = verdict.verificationUnavailable;
    console.log(`draft ${index + 1}: ${none === undefined ? said : `no verdict (${none})`}`);
  }
  type Receipt = { status: string; capability?: string };
  const receipt = result.metadata?.adversarialVerification as Receipt; // (4)
  console.log(`receipt: ${receipt.status}${receipt.capability ? ` (${receipt.capability})` : ""}`);
  console.log(String(result.content));
  return { result, verdicts, receipt };
}

/** The skeptic on every node of a tree: each draft goes to it before `certify` sees the draft. */
export function solveWithSkeptic(
  provider: ModelProvider,
  verifier: AdversarialVerifier
): NodeSolver {
  return async (node) => {
    try {
      const run = await runAgent(writerAgent(provider.id), node.goal, {
        providers: [provider],
        adversarialVerify: { verifier, maxRetries: 1, exhaustion: "fail_closed" } // (1)
      });
      return { output: String(run.content), producer: WRITER_ID };
    } catch (error) {
      if (!(error instanceof AdversarialVerificationExhaustedError)) throw error; // (2)
      return { output: "", producer: WRITER_ID }; // (3)
    }
  };
}

if (process.argv[1] === import.meta.filename) {
  const { providerFromCommandLine } = await import("./model.ts"); // run it on a real model
  await main(providerFromCommandLine());
}
