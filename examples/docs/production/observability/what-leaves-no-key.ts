// Run what-leaves.ts with no API key: one recorded OpenAI reply per run, and a stand-in collector.
// Prints what the example prints, then what reached the collector.
import { MODELS } from "../../_shared/models.ts";
import { type ReplayExchange, replyExchange, withReplay } from "@omega/core/testing";
import { startCollector } from "./collector.ts";
import { main as example } from "./what-leaves.ts";

export const RECORDED: readonly ReplayExchange[] = [
  replyExchange(MODELS.openai, { id: "01", text: "Noted." }),
  replyExchange(MODELS.openai, { id: "02", text: "I can't read identity numbers back to you." })
];

export async function main() {
  const collector = await startCollector();
  try {
    const { result } = await withReplay({ exchanges: RECORDED }, () => example(collector.url));
    const onWire = collector.posts.some((post) => post.raw.includes("ZX-4471"));
    const recallSpans = collector.spanNames().filter((name) => name === "retrieval omega.memory.in-memory").length;
    const stats = result.egress.stats();
    console.log(`POSTs: ${collector.posts.length}, recall (retrieval) spans: ${recallSpans}`);
    console.log(`the number in any POST body: ${onWire ? "yes" : "no"}`);
    console.log(`attributes withheld by the allowlist: ${stats.attributesDropped > 0 ? "some" : "none"}`);
    return { result, collector, onWire };
  } finally {
    await collector.close();
  }
}

if (process.argv[1] === import.meta.filename) await main();
