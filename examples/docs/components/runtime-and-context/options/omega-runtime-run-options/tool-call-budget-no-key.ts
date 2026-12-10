// Run tool-call-budget.ts with no API key: each run plans two searches in one turn, then answers.
import { MODELS } from "../../../../_shared/models.ts";
import { type ReplayExchange, replyExchange, withReplay } from "@omega/core/testing";
import { main as example } from "./tool-call-budget.ts";

const plan = (id: string, queries: [string, string]): ReplayExchange =>
  replyExchange(MODELS.openai, {
    id,
    toolCalls: queries.map((query, index) => ({ id: `call_${id}_${index}`, name: "search", arguments: { query } }))
  });

export const RECORDED: readonly ReplayExchange[] = [
  plan("01", ["lamps", "chairs"]),
  replyExchange(MODELS.openai, { id: "02", text: "Found lamps and chairs." }),
  plan("03", ["desks", "rugs"]),
  replyExchange(MODELS.openai, { id: "04", text: "Found desks." })
];

export async function main() {
  return withReplay({ exchanges: RECORDED }, example);
}

if (process.argv[1] === import.meta.filename) await main();
