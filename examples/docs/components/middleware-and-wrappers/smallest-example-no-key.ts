// Run smallest-example.ts with no API key, and print what OpenAI received next to the answer.
import { MODELS } from "../../_shared/models.ts";
import { type ReplayExchange, replyExchange, withReplay } from "@omega/core/testing";
import { main as example } from "./smallest-example.ts";

export const RECORDED: readonly ReplayExchange[] = [
  replyExchange(
    MODELS.openai,
    { id: "01", text: "I can help unlock that account. Check your inbox for a reset link." },
    { userIncludes: ["My login [email] is locked."] }
  )
];

export async function main() {
  const { result, requests } = await withReplay({ exchanges: RECORDED }, example);
  console.log(`OpenAI received: ${requests[0]!.view.messages[0]!.text}`);
  return { result, requests };
}

if (process.argv[1] === import.meta.filename) await main();
