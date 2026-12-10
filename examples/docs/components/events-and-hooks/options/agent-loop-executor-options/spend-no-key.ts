// Run spend.ts with no API key. Every reply reports 50 input and 10 output tokens.
import { rm } from "node:fs/promises";
import { MODELS } from "../../../../_shared/models.ts";
import { type ReplayExchange, replyExchange, withReplay } from "@omega/core/testing";
import { managedTaskContext } from "../../managed-task-fixture.ts";
import { main as example } from "./spend.ts";

const statusCall = (id: string) => ({ id, name: "check_status", arguments: { orderId: "A-1042" } });
const twoTurns = (drive: number): ReplayExchange[] => [
  replyExchange(MODELS.openai, { id: `${drive}1`, toolCalls: [statusCall(`call_${drive}`)] }),
  replyExchange(MODELS.openai, { id: `${drive}2`, text: "Order A-1042 is packed." })
];

export const RECORDED: readonly ReplayExchange[] = [
  ...twoTurns(1),
  ...twoTurns(3),
  ...twoTurns(4)
];

/** Durable spend ports that accept every reservation and settlement. */
const spendPorts = {
  reserveModelSpend: async () => "created",
  settleModelSpend: async () => "created"
};

export async function main() {
  const made: string[] = [];
  const newContext = async (spec = {}) => {
    const now = new Date().toISOString();
    const ctx = await managedTaskContext("Is order A-1042 ready?", spec, spendPorts, now);
    made.push(ctx.workspace.rootDir);
    return ctx;
  };
  try {
    return await withReplay({ exchanges: RECORDED }, () => example(newContext));
  } finally {
    await Promise.all(made.map((dir) => rm(dir, { recursive: true, force: true })));
  }
}

if (process.argv[1] === import.meta.filename) await main();
