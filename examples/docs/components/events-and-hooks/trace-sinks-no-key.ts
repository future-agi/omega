// Run trace-sinks.ts with no API key: one recorded OpenAI reply per run.
import { MODELS } from "../../_shared/models.ts";
import { type ReplayExchange, replyExchange, withReplay } from "@omega/core/testing";
import { main as example } from "./trace-sinks.ts";

export const RECORDED: readonly ReplayExchange[] = [
  replyExchange(MODELS.openai, { id: "01", text: "4." }, { userIncludes: ["2 + 2"] }),
  replyExchange(MODELS.openai, { id: "02", text: "6." }, { userIncludes: ["3 + 3"] })
];

export async function main() {
  return withReplay({ exchanges: RECORDED }, example);
}

if (process.argv[1] === import.meta.filename) await main();
