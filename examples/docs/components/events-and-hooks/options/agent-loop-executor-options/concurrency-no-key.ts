// Run concurrency.ts with no API key. Each drive: the model looks up three orders in one turn,
// asks the team once (three member runs), then answers.
import { rm } from "node:fs/promises";
import { MODELS } from "../../../../_shared/models.ts";
import { type ReplayExchange, replyExchange, withReplay } from "@omega/core/testing";
import { managedTaskContext } from "../../managed-task-fixture.ts";
import { main as example } from "./concurrency.ts";

const lookup = (id: string, orderId: string) => ({ id, name: "lookup_order", arguments: { orderId } });

function oneDrive(drive: number): ReplayExchange[] {
  const id = (n: number) => `${drive}${n}`;
  return [
    replyExchange(MODELS.openai, {
      id: id(1),
      toolCalls: [lookup(`call_${id(1)}a`, "A-1"), lookup(`call_${id(1)}b`, "A-2"), lookup(`call_${id(1)}c`, "A-3")]
    }),
    replyExchange(MODELS.openai, {
      id: id(2),
      toolCalls: [{ id: `call_${id(2)}`, name: "ask_team", arguments: { question: "Any delays?" } }]
    }),
    ...[3, 4, 5].map((n) => replyExchange(MODELS.openai, { id: id(n), text: "No delays." }, { tools: [] })),
    replyExchange(MODELS.openai, { id: id(6), text: "All three orders are packed, with no delays." })
  ];
}

export const RECORDED: readonly ReplayExchange[] = [1, 2, 3, 4].flatMap(oneDrive);

export async function main() {
  const made: string[] = [];
  const newContext = async () => {
    const ctx = await managedTaskContext("Are orders A-1, A-2 and A-3 on time?");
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
