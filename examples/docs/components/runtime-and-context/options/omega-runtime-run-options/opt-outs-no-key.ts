// Run opt-outs.ts with no API key: in each run the model checks the status once, then answers.
import { MODELS } from "../../../../_shared/models.ts";
import { type ReplayExchange, replyExchange, withReplay } from "@omega/core/testing";
import { main as example } from "./opt-outs.ts";

const check = (id: string): ReplayExchange =>
  replyExchange(MODELS.openai, { id, toolCalls: [{ id: `call_${id}`, name: "fetch_status", arguments: {} }] });
const answer = (id: string): ReplayExchange => replyExchange(MODELS.openai, { id, text: "Yes, it is up." });

export const RECORDED: readonly ReplayExchange[] = [check("01"), answer("02"), check("03"), answer("04")];

export async function main() {
  return withReplay({ exchanges: RECORDED }, example);
}

if (process.argv[1] === import.meta.filename) await main();
