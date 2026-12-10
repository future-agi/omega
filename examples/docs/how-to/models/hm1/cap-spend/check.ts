// The command behind "Check that it works" on the cap-spend how-to
// (docs/public-docs/how-to/models/cap-spend.md). It runs the task twice against recorded OpenAI
// replies, in OpenAI's own wire format: once under a 1-cent cap, once under 0.3 of a cent. Each reply
// reports 50 input and 10 output tokens. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { MODELS } from "../../../../_shared/models.ts";
import { type ReplayExchange, replyExchange, withReplay } from "@omega/core/testing";
import { main as task } from "./cap-spend.ts";

export const ANSWER = "Order A-1042 has shipped.";

/** The model's two turns: call lookup_order, then answer from its result. */
export function orderTurns(): ReplayExchange[] {
  const call = { id: "call_1", name: "lookup_order", arguments: { orderId: "A-1042" } };
  return [
    replyExchange(MODELS.openai, { id: "01", toolCalls: [call] }, { tools: ["lookup_order"] }),
    replyExchange(MODELS.openai, { id: "02", text: ANSWER }, { toolResultIncludes: ['"shipped"'] })
  ];
}

/** The cap, and how many of the model's turns the run reaches under it. */
export const RUNS: readonly (readonly [number, number])[] = [
  [0.01, 2],
  [0.003, 1]
];

export async function main() {
  const outcomes = [];
  for (const [cap, turns] of RUNS) {
    console.log(`cap $${cap}:`);
    const { result, requests } = await withReplay({ exchanges: orderTurns().slice(0, turns) }, () =>
      task(cap));
    const caps = requests.map((request) => request.body.max_output_tokens).join(", ");
    console.log(`requests sent: ${requests.length}, max_output_tokens ${caps}`);
    outcomes.push({ cap, result, requests });
  }
  return outcomes;
}

if (process.argv[1] === import.meta.filename) await main();
