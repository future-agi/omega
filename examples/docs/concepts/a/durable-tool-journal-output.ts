// The command behind the durability page's output block. It runs durable-tool-journal.ts against
// four recorded OpenAI replies (no key, no network) and prints what the example prints. From the
// repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/concepts/a/durable-tool-journal-output.ts
import { replyExchange, withReplay } from "@omega/core/testing";
import { main as example } from "./durable-tool-journal.ts";

const MODEL = "openai:gpt-4o-mini";
const CHARGE = { name: "charge_card", arguments: { orderId: "42", amount: 30 } };

/** Both runs ask for the same charge, then confirm it. */
export const RECORDED = [
  replyExchange(MODEL, { id: "01", toolCalls: [{ id: "call_01", ...CHARGE }] }),
  replyExchange(MODEL, { id: "02", text: "Order 42 is charged: receipt rcpt-1." }, { toolResultIncludes: ["rcpt-1"] }),
  replyExchange(MODEL, { id: "03", toolCalls: [{ id: "call_02", ...CHARGE }] }),
  replyExchange(MODEL, { id: "04", text: "Order 42 is charged: receipt rcpt-1." }, { toolResultIncludes: ["rcpt-1"] })
];

export async function main() {
  return withReplay({ exchanges: RECORDED }, example);
}

if (process.argv[1] === import.meta.filename) await main();
