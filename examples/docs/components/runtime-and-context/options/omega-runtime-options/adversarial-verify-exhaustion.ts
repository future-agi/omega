// InjectedAdversarialVerifyRuntimeOptions: `exhaustion` decides what a run does when every repair
// was refuted. `fail_closed` throws; `deliver_refuted` (the default here) returns it with a `refuted` receipt.
import {
  OMEGA_ADVERSARIAL_VERIFY_PROTOCOL,
  runAgent,
  type AdversarialVerifier
} from "@omega/core";

const includesShipping: AdversarialVerifier = { // (1)
  verify: async ({ claimedSolution }) =>
    claimedSolution.includes("$42")
      ? { protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL, verdict: "likely_correct", accept: true }
      : {
          protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL,
          verdict: "likely_wrong",
          accept: false,
          refutation: "The total leaves out the $7 shipping."
        }
};

export async function main() {
  const agent = {
    name: "Checkout",
    instructions: "Give the order total.",
    model: "openai:gpt-4o-mini"
  };
  const question = "Two books at $17.50 each. What is the total?";
  const failClosed = await runAgent(agent, question, {
    adversarialVerify: { verifier: includesShipping, maxRetries: 1, exhaustion: "fail_closed" } // (2)
  }).catch((error: Error) => error);
  const delivered = await runAgent(agent, question, {
    adversarialVerify: {
      verifier: includesShipping,
      maxRetries: 1,
      exhaustion: "deliver_refuted" // (3)
    }
  });
  const receipt = delivered.metadata?.adversarialVerification as { status: string; claim: string };
  console.log(`fail_closed:     ${(failClosed as Error).name}`);
  console.log(`deliver_refuted: "${delivered.content}", receipt ${receipt.status}`);
  console.log(`claim:           ${receipt.claim}`);
  return { failClosed, delivered, receipt };
}

if (process.argv[1] === import.meta.filename) await main();
