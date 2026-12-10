// Run workflow-events.ts with no API key: the agent step makes one recorded OpenAI call.
import { MODELS } from "../../_shared/models.ts";
import { type ReplayExchange, replyExchange, withReplay } from "@omega/core/testing";
import { main as example } from "./workflow-events.ts";

export const RECORDED: readonly ReplayExchange[] = [
  replyExchange(MODELS.openai, { id: "01", text: "Sorry for the delay; your parcel ships today." })
];

export async function main() {
  return withReplay({ exchanges: RECORDED }, () => example());
}

if (process.argv[1] === import.meta.filename) await main();
