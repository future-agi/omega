// Run managed-observations.ts with no API key: the managed agent answers in one model call.
import { rm } from "node:fs/promises";
import { MODELS } from "../../_shared/models.ts";
import { type ReplayExchange, replyExchange, withReplay } from "@omega/core/testing";
import { managedTaskContext } from "./managed-task-fixture.ts";
import { main as example } from "./managed-observations.ts";

export const RECORDED: readonly ReplayExchange[] = [
  replyExchange(MODELS.openai, { id: "01", text: "Order A-1042 ships today." })
];

export async function main() {
  const ctx = await managedTaskContext("Where is order A-1042?");
  try {
    return await withReplay({ exchanges: RECORDED }, () => example(ctx));
  } finally {
    await rm(ctx.workspace.rootDir, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) await main();
