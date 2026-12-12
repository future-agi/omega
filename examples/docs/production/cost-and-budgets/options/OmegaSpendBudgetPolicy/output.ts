// The commands behind the OmegaSpendBudgetPolicy output blocks: runs one example of this folder
// against recorded OpenAI replies and prints what it prints. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file> limits
import { type ReplayExchange, withReplay } from "@omega/core/testing";
import { orderReplies } from "../../replies.ts";
import { main as limits } from "./limits.ts";
import { main as mode } from "./mode.ts";
import { main as priceTable } from "./price-table.ts";
import { main as reserveOutputTokens } from "./reserve-output-tokens.ts";

const call1 = (id: string) => orderReplies(id).slice(0, 1);

/** Each example, and the replies its runs use: a refused call never reaches the replay. */
export const EXAMPLES: Record<string, { run: () => Promise<unknown>; replies: ReplayExchange[] }> = {
  "limits": { run: limits, replies: [...orderReplies("1"), ...call1("2"), ...orderReplies("3"), ...call1("4"), ...call1("5")] },
  "reserve-output-tokens": { run: reserveOutputTokens, replies: ["1", "2", "3", "4"].flatMap((id) => orderReplies(id)) },
  "price-table": { run: priceTable, replies: [...orderReplies("1"), ...orderReplies("2")] },
  "mode": { run: mode, replies: [...orderReplies("warn"), ...orderReplies("ok")] }
};

export async function main(name = process.argv[2] ?? "limits") {
  const example = EXAMPLES[name];
  if (example === undefined) throw new Error(`Unknown example ${name}: ${Object.keys(EXAMPLES).join(", ")}`);
  return withReplay({ exchanges: example.replies }, example.run);
}

if (process.argv[1] === import.meta.filename) await main();
