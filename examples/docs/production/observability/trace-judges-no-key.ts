// Run trace-judges.ts with no API key: one recorded OpenAI reply per eval case run, and a stand-in
// collector.
import { MODELS } from "../../_shared/models.ts";
import { type ReplayExchange, replyExchange, withReplay } from "@omega/core/testing";
import { startCollector } from "./collector.ts";
import { main as example } from "./trace-judges.ts";

export const RECORDED: readonly ReplayExchange[] = [
  replyExchange(MODELS.openai, { id: "01", text: "4." }),
  replyExchange(MODELS.openai, { id: "02", text: "4." })
];

export async function main() {
  const collector = await startCollector();
  try {
    const { result } = await withReplay({ exchanges: RECORDED }, () => example(collector.url));
    return result;
  } finally {
    await collector.close();
  }
}

if (process.argv[1] === import.meta.filename) await main();
