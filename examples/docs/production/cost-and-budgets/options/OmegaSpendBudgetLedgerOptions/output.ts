// The commands behind the OmegaSpendBudgetLedgerOptions output blocks. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file> carry-over
import { type ReplayExchange, withReplay } from "@omega/core/testing";
import { answerReplies } from "../../replies.ts";
import { main as carryOver } from "./carry-over.ts";
import { main as hooks } from "./hooks.ts";

export const EXAMPLES: Record<string, { run: () => Promise<unknown>; replies: ReplayExchange[] }> = {
  "carry-over": { run: carryOver, replies: answerReplies(3) },
  "hooks": { run: async () => [...(await hooks(true)), ...(await hooks(false))], replies: answerReplies(1) }
};

export async function main(name = process.argv[2] ?? "carry-over") {
  const example = EXAMPLES[name];
  if (example === undefined) throw new Error(`Unknown example ${name}: ${Object.keys(EXAMPLES).join(", ")}`);
  return withReplay({ exchanges: example.replies }, example.run);
}

if (process.argv[1] === import.meta.filename) await main();
