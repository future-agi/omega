// Run jump-to.ts both ways with no API key. After "model" the tool does not run and the model
// answers again; after "tools" the tool runs and the model answers from its result.
import { MODELS } from "../../_shared/models.ts";
import { type ReplayExchange, replyExchange, withReplay } from "@omega/core/testing";
import { main as example } from "./jump-to.ts";

const asksForOrder = replyExchange(MODELS.openai, {
  id: "01",
  toolCalls: [{ id: "call_01", name: "lookup_order", arguments: { orderId: "A-1042" } }]
});

export const EXCHANGES = {
  model: [asksForOrder, replyExchange(MODELS.openai, { id: "02", text: "Order A-1042 is on its way." })],
  tools: [
    asksForOrder,
    replyExchange(MODELS.openai, { id: "02", text: "Order A-1042 has shipped." }, { toolResultIncludes: ['"status":"shipped"'] })
  ]
} as const satisfies Record<string, readonly ReplayExchange[]>;

export async function main() {
  const lines: string[] = [];
  for (const jumpTo of ["model", "tools"] as const) {
    const { result, requests } = await withReplay({ exchanges: EXCHANGES[jumpTo] }, () => example(jumpTo));
    const note = result.toolResults[0]?.metadata?.["runtimeNotRun"] ?? "ran";
    lines.push(`${jumpTo}: ${requests.length} requests, tool ${note} -> ${result.content}`);
  }
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
