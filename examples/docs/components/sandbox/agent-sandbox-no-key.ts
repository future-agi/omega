// Run agent-sandbox.ts with no API key and no network: the model's three replies are recorded in
// OpenAI's wire format and served to the real OpenAI provider code. The model first asks for a path
// outside the workspace, reads the sandbox's refusal, then saves under notes/ and answers.
import { MODELS } from "../../_shared/models.ts";
import { type ReplayExchange, replyExchange, withReplay } from "@omega/core/testing";
import { main as example } from "./agent-sandbox.ts";

const call = (id: string, path: string) => ({ id, name: "save_note", arguments: { path, text: "buy milk" } });

export const RECORDED: readonly ReplayExchange[] = [
  replyExchange(MODELS.openai, { id: "01", toolCalls: [call("call_01", "../shopping.txt")] }, { tools: ["save_note"] }),
  replyExchange(
    MODELS.openai,
    { id: "02", toolCalls: [call("call_02", "notes/shopping.txt")] },
    { toolResultIncludes: ["Sandbox path escapes root: ../shopping.txt"] }
  ),
  replyExchange(
    MODELS.openai,
    { id: "03", text: "I could not write outside the workspace, so I saved it to notes/shopping.txt." },
    { toolResultIncludes: ["notes/shopping.txt"] }
  )
];

export async function main() {
  return withReplay({ exchanges: RECORDED }, example);
}

if (process.argv[1] === import.meta.filename) await main();
