// The output block under "Keep an agent in a file": runs spec-file.ts against the smallest example's
// recorded OpenAI replies (no key, no network) and prints which agent ran, its tool call and answer.
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { withReplay } from "@omega/core/testing";
import { SMALLEST_REPLIES } from "./replies.ts";
import { main as example } from "./spec-file.ts";

export async function main(): Promise<string[]> {
  const { result } = await withReplay({ exchanges: SMALLEST_REPLIES }, () => example());
  return [
    `agent: ${result.agentId}`,
    ...result.toolResults.map((each) => `tool ${each.name} ok=${each.ok} -> ${JSON.stringify(each.content)}`),
    `answer: ${String(result.content)}`
  ];
}

if (process.argv[1] === import.meta.filename) for (const line of await main()) console.log(line);
