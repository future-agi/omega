// Run spec-sandbox.ts with no API key: each run asks for save_note once, then answers.
import { MODELS } from "../../_shared/models.ts";
import { type ReplayExchange, replyExchange, withReplay } from "@omega/core/testing";
import { main as example } from "./spec-sandbox.ts";

const save = { id: "call_01", name: "save_note", arguments: { path: "notes/shopping.txt", text: "buy milk" } };

export const RECORDED: readonly ReplayExchange[] = [
  replyExchange(MODELS.openai, { id: "01", toolCalls: [save] }),
  replyExchange(MODELS.openai, { id: "02", text: "I could not save it." }, {
    toolResultIncludes: ["Sandbox file writes are disabled for this agent."]
  }),
  replyExchange(MODELS.openai, { id: "03", toolCalls: [save] }),
  replyExchange(MODELS.openai, { id: "04", text: "Saved to notes/shopping.txt." }, { toolResultIncludes: ["notes/shopping.txt"] })
];

export async function main() {
  return withReplay({ exchanges: RECORDED }, example);
}

if (process.argv[1] === import.meta.filename) await main();
