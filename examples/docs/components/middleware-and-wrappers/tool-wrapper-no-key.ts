// Run tool-wrapper.ts with no API key: one recorded tool call, then the answer from its result.
import { MODELS } from "../../_shared/models.ts";
import { type ReplayExchange, replyExchange, withReplay } from "@omega/core/testing";
import { main as example } from "./tool-wrapper.ts";

export const checkStock: ReplayExchange = replyExchange(MODELS.openai, {
  id: "01",
  toolCalls: [{ id: "call_01", name: "check_stock", arguments: { sku: "SKU-19" } }]
});

export const RECORDED: readonly ReplayExchange[] = [
  checkStock,
  replyExchange(MODELS.openai, { id: "02", text: "Yes, 12 units of SKU-19 are in stock." }, { toolResultIncludes: ['"units":12'] })
];

export async function main() {
  return withReplay({ exchanges: RECORDED }, () => example());
}

if (process.argv[1] === import.meta.filename) await main();
