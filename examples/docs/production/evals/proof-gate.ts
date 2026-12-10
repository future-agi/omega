// A proof gate: produce a result, check it with proofs before returning it, and retry with the
// failed check's evidence. Here the producer is a plain function; in practice it is an agent run.
import { allProofs, returnWithProof, type Proof } from "@omega/core";

const isNumber: Proof<string> = (value) =>
  /^\d+$/.test(value)
    ? { proven: true, evidence: "a number" }
    : { proven: false, evidence: `not a number: ${value}` };
const isAnswer: Proof<string> = (value) =>
  value === "42"
    ? { proven: true, evidence: "equals 42" }
    : { proven: false, evidence: `got ${value}` };

export async function main() {
  const drafts = ["forty-two", "41", "42"];
  const seen: (string | undefined)[] = [];
  const gated = await returnWithProof({
    produce: ({ attempt, lastEvidence }) => { // (1)
      seen.push(lastEvidence);
      return drafts[attempt - 1]!;
    },
    proof: allProofs([isNumber, isAnswer]), // (2)
    maxAttempts: 3 // (3)
  });
  const once = await returnWithProof({ produce: () => "41", proof: isAnswer }); // (4)
  const empty = await allProofs<string>([])("42"); // (5)
  return { gated, seen, once, empty };
}

if (process.argv[1] === import.meta.filename) await main();
