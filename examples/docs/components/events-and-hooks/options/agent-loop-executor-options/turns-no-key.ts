// Run turns.ts with no API key: the model asks for check_status twice, then answers when the
// runtime turns tools off.
import { rm } from "node:fs/promises";
import { MODELS } from "../../../../_shared/models.ts";
import { type ReplayExchange, replyExchange, withReplay } from "@omega/core/testing";
import { managedTaskContext } from "../../managed-task-fixture.ts";
import { main as example } from "./turns.ts";

const statusCall = (id: string) => ({ id, name: "check_status", arguments: { orderId: "A-1042" } });

export const RECORDED: readonly ReplayExchange[] = [
  replyExchange(MODELS.openai, { id: "01", toolCalls: [statusCall("call_1")] }),
  replyExchange(MODELS.openai, { id: "02", toolCalls: [statusCall("call_2")] }),
  replyExchange(MODELS.openai, { id: "03", text: "Order A-1042 is packed." }, { body: { tool_choice: "none" } })
];

export async function main() {
  const ctx = await managedTaskContext("Is order A-1042 ready?");
  try {
    return await withReplay({ exchanges: RECORDED }, () => example(ctx));
  } finally {
    await rm(ctx.workspace.rootDir, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) await main();
