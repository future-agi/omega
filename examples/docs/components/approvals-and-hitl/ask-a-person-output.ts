// The output block under "Wait for a person": runs ask-a-person.ts against two recorded OpenAI
// replies (no key, no network). The stand-in person refuses the payment as soon as they are asked.
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { replyExchange, withReplay } from "@omega/core/testing";
import { createReviewQueue, main as example } from "./ask-a-person.ts";

const MODEL = "openai:gpt-4o-mini";

export async function main(): Promise<string[]> {
  const lines: string[] = [];
  const queue = createReviewQueue((request) => {
    lines.push(`waiting for a person: ${request.toolName} ${JSON.stringify(request.arguments)}`);
    lines.push(`  reason: ${request.reason}`);
    setImmediate(() => queue.decide(request.id, { approved: false, reason: "Nobody is on duty." }));
  });
  const { result } = await withReplay({
    exchanges: [
      replyExchange(MODEL, { id: "01", toolCalls: [{ id: "call_01", name: "wire_money", arguments: { supplier: "Acme", amountUsd: 1200 } }] }),
      replyExchange(MODEL, { id: "02", text: "I could not pay Acme: the payment was not approved." })
    ]
  }, () => example(queue));
  const toolResult = result.toolResults[0]!;
  lines.push(`tool wire_money ok=${toolResult.ok}: ${toolResult.error ?? JSON.stringify(toolResult.content)}`);
  lines.push(`answer: ${String(result.content)}`);
  return lines;
}

if (process.argv[1] === import.meta.filename) for (const line of await main()) console.log(line);
