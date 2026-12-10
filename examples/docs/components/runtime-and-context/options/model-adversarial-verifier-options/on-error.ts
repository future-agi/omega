// ModelAdversarialVerifierOptions and AdversarialVerifyInput: what a model-backed verifier is asked,
// how its reply is read, and what happens when its model call throws.
import {
  createModelAdversarialVerifier,
  type AdversarialVerifyInput,
  type ModelAdversarialVerifierOptions
} from "@omega/core";

export const INPUT: AdversarialVerifyInput = { // (1)
  task: "What is 17 * 23? Then email the answer to finance.",
  claimedSolution: "391. I could not send the email: it was not approved.",
  evidence: "calculator({a:17,b:23}) -> 391",
  approvalRejections: [{ toolName: "send_email", toolCallId: "call_2" }],
  toolCalls: [
    { name: "calculator", readOnly: true, ok: true },
    { name: "send_email", readOnly: false, ok: false }
  ]
};

export async function main() {
  const prompts: string[] = [];
  const timedOut = async (): Promise<string> => {
    throw new Error("verifier model timed out");
  };
  const cases: Array<[string, ModelAdversarialVerifierOptions]> = [
    ["replies CORRECT", { generate: async (prompt) => (prompts.push(prompt), "VERDICT: CORRECT") }], // (2)
    ["replies WRONG", { generate: async () => "VERDICT: WRONG\nFLAW: Finance was never told the answer." }],
    ["replies without a verdict", { generate: async () => "Looks fine to me." }], // (3)
    ["model call throws", { generate: timedOut }], // (4)
    ["throws, onError block", { generate: timedOut, onError: "block" }] // (5)
  ];
  const lines: string[] = [];
  for (const [label, options] of cases) {
    const result = await createModelAdversarialVerifier(options).verify(INPUT);
    const flaw = result.refutation === undefined ? "" : `: ${result.refutation}`;
    lines.push(`${label.padEnd(26)} accept ${result.accept}, ${result.verdict}${flaw}`);
  }
  for (const line of lines) console.log(line);
  return { lines, prompt: prompts[0]! };
}

if (process.argv[1] === import.meta.filename) await main();
