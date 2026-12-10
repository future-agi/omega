// The command behind the gateway page's output block: gateway.ts against recorded OpenAI replies.
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/integrations/channels/gateway-output.ts
import { replyExchange, withReplay } from "@omega/core/testing";
import { main as example } from "./gateway.ts";

const MODEL = "openai:gpt-4o-mini";

/** The two model calls the run makes: one per admitted, new message. */
export const RECORDED = [
  replyExchange(MODEL, { id: "01", text: "Sorry about that: I have flagged INV-2207 for a refund of the second charge." }),
  replyExchange(
    MODEL,
    { id: "02", text: "You mentioned invoice INV-2207." },
    { userIncludes: ["Invoice INV-2207 was charged twice.", "Which invoice did I mention?"] }
  )
];

export async function main() {
  return withReplay({ exchanges: RECORDED }, example);
}

if (process.argv[1] === import.meta.filename) await main();
