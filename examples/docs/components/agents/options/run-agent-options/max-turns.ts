// RunAgentOptions: `maxTurns` and `unboundedTurns`. A run may call tools for maxTurns model turns;
// then one more call asks for the answer with tools switched off.
import { runAgent } from "@omega/core";
import { lookupOrder } from "./order-tools.ts";

const support = {
  name: "Support",
  instructions: "Call lookup_order, then answer.",
  model: "openai:gpt-4o-mini",
  tools: [lookupOrder]
};

export async function main() {
  return runAgent(support, "Where is order A-1042?", { maxTurns: 2 }); // (1)
}

export async function unbounded() {
  return runAgent(support, "Where is order A-1042?", { maxTurns: 2, unboundedTurns: true }); // (2)
}

if (process.argv[1] === import.meta.filename) await main();
