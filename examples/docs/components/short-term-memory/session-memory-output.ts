// The output block under "Let memory recall earlier turns": runs session-memory.ts against three
// recorded OpenAI replies (no key, no network) and prints each answer with the records it recalled.
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { MODELS } from "../../_shared/models.ts";
import { replyExchange, withReplay } from "@omega/core/testing";
import { main as example } from "./session-memory.ts";

export const RECORDED = [
  replyExchange(MODELS.openai, { id: "01", text: "Noted: your flight to Lisbon leaves at 07:40." }),
  replyExchange(MODELS.openai, { id: "02", text: "Your flight leaves at 07:40." }),
  replyExchange(MODELS.openai, { id: "03", text: "I have no flight noted." })
];

export async function main(): Promise<string[]> {
  const { result } = await withReplay({ exchanges: RECORDED }, example);
  const lines: string[] = [];
  for (const [label, run] of [["trip-3 run 1", result.first], ["trip-3 run 2", result.second], ["new session", result.elsewhere]] as const) {
    lines.push(`${label}: ${String(run.content)}`);
    for (const record of [...(run.memoriesRecalled ?? [])].map((each) => each.content).sort()) lines.push(`  recalled: ${record}`);
  }
  lines.push(`stored: ${result.stored.length} records, scope ${[...new Set(result.stored.map((record) => record.scope))].join(", ")}`);
  return lines;
}

if (process.argv[1] === import.meta.filename) for (const line of await main()) console.log(line);
