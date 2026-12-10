// AgentSpecModificationCriteria: `errorClassThreshold` with `instructionGuards`, which appends a
// sentence to the spec's `instructions` when an error class keeps recurring.
import { propose, proposeAll, SPEC } from "./propose.ts";

const signals = { errorClasses: { "refund-without-order-id": 3, "wrong-currency": 1 } }; // (1)
const instructionGuards = {
  "refund-without-order-id": "Ask for the order id before you promise a refund.",
  "wrong-currency": "Quote prices in the customer's currency."
};

export async function main() {
  const lines = proposeAll(signals, {
    "threshold 2": { errorClassThreshold: 2, instructionGuards }, // (2)
    "threshold 1": { errorClassThreshold: 1, instructionGuards },
    "no instructionGuards": { errorClassThreshold: 1 }
  });
  const sentence = instructionGuards["refund-without-order-id"];
  const guarded = { ...SPEC, instructions: `${SPEC.instructions}\n${sentence}` };
  const criteria = { errorClassThreshold: 2, instructionGuards };
  lines.push(...propose("sentence already there", signals, criteria, guarded).lines); // (3)
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
