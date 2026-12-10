// The command behind the signed-webhooks page's output block: signed-webhook.ts with the agent's one
// model call served from a recorded OpenAI reply.
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/integrations/channels/signed-webhook-output.ts
import { replyExchange, withReplay } from "@omega/core/testing";
import { main as example } from "./signed-webhook.ts";

export const RECORDED = [
  replyExchange("openai:gpt-4o-mini", { id: "01", text: "Sorry about that: I have flagged INV-2207 for a refund." })
];

export async function main() {
  return withReplay({ exchanges: RECORDED }, () => example());
}

if (process.argv[1] === import.meta.filename) await main();
