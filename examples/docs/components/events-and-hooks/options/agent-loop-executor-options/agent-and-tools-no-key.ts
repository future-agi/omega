// Run agent-and-tools.ts with no API key, then print the system prompt the model was sent.
import { rm } from "node:fs/promises";
import { MODELS } from "../../../../_shared/models.ts";
import { type ReplayExchange, replyExchange, withReplay } from "@omega/core/testing";
import { managedTaskContext } from "../../managed-task-fixture.ts";
import { main as example } from "./agent-and-tools.ts";

const SYSTEM = "Answer order questions.\n\nEnd with one sentence the customer can act on.";

export const RECORDED: readonly ReplayExchange[] = [
  replyExchange(
    MODELS.openai,
    { id: "01", toolCalls: [{ id: "call_1", name: "account_report", arguments: {} }] },
    { tools: ["lookup_order", "account_report"], system: SYSTEM }
  ),
  replyExchange(
    MODELS.openai,
    { id: "02", text: "You have 2 open orders. Reply with an order id to track one." },
    { system: SYSTEM, toolResultIncludes: ["account-1"] }
  )
];

export async function main() {
  const ctx = await managedTaskContext("What orders do I have open?");
  try {
    const run = await withReplay({ exchanges: RECORDED }, () => example(ctx));
    console.log(`system prompt: ${JSON.stringify(run.requests[0]!.view.system)}`);
    return run;
  } finally {
    await rm(ctx.workspace.rootDir, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) await main();
