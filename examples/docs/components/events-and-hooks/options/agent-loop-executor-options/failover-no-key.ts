// Run failover.ts with no API key: OpenAI answers 503 on every call, and Anthropic serves each call
// in its place.
import { rm } from "node:fs/promises";
import { MODELS } from "../../../../_shared/models.ts";
import { type ReplayExchange, replyExchange, vendorEndpoint, withReplay } from "@omega/core/testing";
import { managedTaskContext } from "../../managed-task-fixture.ts";
import { main as example } from "./failover.ts";

const unavailable: ReplayExchange = {
  request: { method: "POST", url: vendorEndpoint(MODELS.openai).url },
  response: { status: 503, json: { error: { message: "The server is overloaded.", type: "server_error" } } }
};
const statusCall = (id: string) => ({ id, name: "check_status", arguments: { orderId: "A-1042" } });

export const RECORDED: readonly ReplayExchange[] = [
  unavailable,
  replyExchange(MODELS.anthropic, { id: "01", toolCalls: [statusCall("toolu_1")] }),
  unavailable,
  replyExchange(MODELS.anthropic, { id: "02", toolCalls: [statusCall("toolu_2")] }),
  unavailable,
  replyExchange(MODELS.anthropic, { id: "03", text: "Order A-1042 is packed." })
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
