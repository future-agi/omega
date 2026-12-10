// Run call-limits.ts with no API key: the model asks for one search per request, every time.
import { MODELS } from "../../_shared/models.ts";
import { type ReplayExchange, replyExchange, withReplay } from "@omega/core/testing";
import { main as example } from "./call-limits.ts";

const search = (n: number, date: string): ReplayExchange =>
  replyExchange(MODELS.openai, {
    id: `0${n}`,
    toolCalls: [{ id: `call_0${n}`, name: "search_flights", arguments: { route: "LIS-PDL", date } }]
  });

export const TOOL_LIMIT: readonly ReplayExchange[] = [search(1, "Monday"), search(2, "Tuesday"), search(3, "Wednesday")];
export const MODEL_LIMIT: readonly ReplayExchange[] = [search(1, "Monday"), search(2, "Tuesday")];

export async function main() {
  await withReplay({ exchanges: TOOL_LIMIT }, () => example({ toolCallLimits: { search_flights: 2 } }));
  await withReplay({ exchanges: TOOL_LIMIT }, () => example({ toolCallLimits: { "*": 2 } }));
  await withReplay({ exchanges: MODEL_LIMIT }, () => example({ maxModelCalls: 2 }));
}

if (process.argv[1] === import.meta.filename) await main();
