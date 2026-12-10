// Run guardrails.ts with no API key, first with the guardrail alone, then with the authorizer.
import { MODELS } from "../../_shared/models.ts";
import { type ReplayExchange, replyExchange, withReplay } from "@omega/core/testing";
import { main as example } from "./guardrails.ts";

export const recorded = (): readonly ReplayExchange[] => [
  replyExchange(MODELS.openai, {
    id: "01",
    toolCalls: [{ id: "call_01", name: "issue_refund", arguments: { orderId: "A-1042" } }]
  }),
  replyExchange(MODELS.openai, { id: "02", text: "Done." })
];

export async function main() {
  const guardrailOnly = await withReplay({ exchanges: recorded() }, () => example(false));
  const enforced = await withReplay({ exchanges: recorded() }, () => example(true));
  return { guardrailOnly: guardrailOnly.result, enforced: enforced.result };
}

if (process.argv[1] === import.meta.filename) await main();
