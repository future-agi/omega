// Run tool-context.ts with no API key: the model asks for note_preference once, then answers.
import { MODELS } from "../../_shared/models.ts";
import { type ReplayExchange, replyExchange, withReplay } from "@omega/core/testing";
import { main as example } from "./tool-context.ts";

export const RECORDED: readonly ReplayExchange[] = [
  replyExchange(MODELS.openai, {
    id: "01",
    toolCalls: [{ id: "call_01", name: "note_preference", arguments: { preference: "window seats" } }]
  }),
  replyExchange(MODELS.openai, { id: "02", text: "Noted: window seats." })
];

export async function main() {
  return withReplay({ exchanges: RECORDED }, example);
}

if (process.argv[1] === import.meta.filename) await main();
