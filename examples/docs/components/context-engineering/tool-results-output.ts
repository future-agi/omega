// The output block under the tool-results example: runs tool-results.ts against two recorded OpenAI
// replies (no key, no network) and prints what the model received and what the run kept.
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { replyExchange, withReplay } from "@omega/core/testing";
import { main as example } from "./tool-results.ts";

const MODEL = "openai:gpt-4o-mini";
export const RECORDED = [
  replyExchange(MODEL, { id: "01", toolCalls: [{ id: "call_01", name: "find_flights", arguments: { from: "OPO", to: "LIS" } }] }),
  replyExchange(MODEL, { id: "02", text: "TP123 at 07:40 and TP125 at 12:15." })
];

export async function main(): Promise<string[]> {
  const { result, requests } = await withReplay({ exchanges: RECORDED }, example);
  return [
    `model received: ${requests[1]!.view.toolResults[0]!.output}`,
    `run kept:       ${JSON.stringify(result.toolResults[0]!.content)}`,
    `answer: ${String(result.content)}`
  ];
}

if (process.argv[1] === import.meta.filename) for (const line of await main()) console.log(line);
