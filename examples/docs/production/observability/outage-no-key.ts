// Run outage.ts with no API key, against a stand-in collector that answers every POST with 500.
import { MODELS } from "../../_shared/models.ts";
import { type ReplayExchange, replyExchange, withReplay } from "@omega/core/testing";
import { startCollector } from "./collector.ts";
import { main as example } from "./outage.ts";

export const RECORDED: readonly ReplayExchange[] = [replyExchange(MODELS.openai, { id: "01", text: "4." })];

export async function main() {
  const collector = await startCollector(500);
  try {
    const { result } = await withReplay({ exchanges: RECORDED }, () => example(collector.url));
    return { ...result, posts: collector.posts.length };
  } finally {
    await collector.close();
  }
}

if (process.argv[1] === import.meta.filename) await main();
