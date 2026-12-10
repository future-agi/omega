// Run nested-runs.ts with no API key: the root agent calls its tool, the member answers, and the
// root agent answers from the member's reply.
import { rm } from "node:fs/promises";
import { MODELS } from "../../_shared/models.ts";
import { type ReplayExchange, replyExchange, withReplay } from "@omega/core/testing";
import { managedTaskContext } from "./managed-task-fixture.ts";
import { main as example } from "./nested-runs.ts";

export const RECORDED: readonly ReplayExchange[] = [
  replyExchange(MODELS.openai, {
    id: "01",
    toolCalls: [{ id: "call_1", name: "ask_shipping", arguments: { question: "When does A-1042 ship?" } }]
  }),
  replyExchange(MODELS.openai, { id: "02", text: "It ships Tuesday." }, { tools: [] }),
  replyExchange(MODELS.openai, { id: "03", text: "Order A-1042 ships Tuesday." }, { toolResultIncludes: ["It ships Tuesday."] })
];

export async function main() {
  const ctx = await managedTaskContext("When does order A-1042 ship?");
  try {
    return await withReplay({ exchanges: RECORDED }, () => example(ctx));
  } finally {
    await rm(ctx.workspace.rootDir, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) await main();
