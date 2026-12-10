// Run records.ts with no API key: the model looks up and tries to refund an order, asks the
// shipping member about the delay, then answers.
import { rm } from "node:fs/promises";
import { MODELS } from "../../../../_shared/models.ts";
import { type ReplayExchange, replyExchange, withReplay } from "@omega/core/testing";
import { managedTaskContext } from "../../managed-task-fixture.ts";
import { main as example } from "./records.ts";

const order = { orderId: "A-1042" };

export const RECORDED: readonly ReplayExchange[] = [
  replyExchange(MODELS.openai, {
    id: "01",
    toolCalls: [
      { id: "call_1", name: "lookup_order", arguments: order },
      { id: "call_2", name: "refund_order", arguments: order }
    ]
  }),
  replyExchange(
    MODELS.openai,
    { id: "02", toolCalls: [{ id: "call_3", name: "ask_shipping", arguments: { question: "Why is A-1042 late?" } }] },
    { toolResultIncludes: ["syscall denied"] }
  ),
  replyExchange(MODELS.openai, { id: "03", text: "A storm closed the depot." }, { tools: [] }),
  replyExchange(MODELS.openai, { id: "04", text: "A-1042 is delayed by a storm. I cannot refund it." })
];

export async function main() {
  const ctx = await managedTaskContext("Refund order A-1042, it is late.");
  try {
    return await withReplay({ exchanges: RECORDED }, () => example(ctx));
  } finally {
    await rm(ctx.workspace.rootDir, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) await main();
