// Run custom-sandbox.ts with no API key: the model reads the note, tries to save it, reads the
// refusal and answers.
import { MODELS } from "../../_shared/models.ts";
import { type ReplayExchange, replyExchange, withReplay } from "@omega/core/testing";
import { main as example } from "./custom-sandbox.ts";

export const RECORDED: readonly ReplayExchange[] = [
  replyExchange(MODELS.openai, { id: "01", toolCalls: [{ id: "call_01", name: "read_note", arguments: {} }] }),
  replyExchange(
    MODELS.openai,
    { id: "02", toolCalls: [{ id: "call_02", name: "save_note", arguments: { text: "buy milk\neggs\n" } }] },
    { toolResultIncludes: ["buy milk"] }
  ),
  replyExchange(
    MODELS.openai,
    { id: "03", text: "Your notes are read-only here, so I could not add eggs." },
    { toolResultIncludes: ["This workspace is read-only."] }
  )
];

export async function main() {
  return withReplay({ exchanges: RECORDED }, example);
}

if (process.argv[1] === import.meta.filename) await main();
