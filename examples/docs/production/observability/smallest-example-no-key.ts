// Run smallest-example.ts with no API key: two recorded OpenAI replies, and a stand-in collector on
// 127.0.0.1. Prints what the example prints, then what the collector received.
import { MODELS } from "../../_shared/models.ts";
import { type ReplayExchange, replyExchange, withReplay } from "@omega/core/testing";
import { startCollector } from "./collector.ts";
import { main as example } from "./smallest-example.ts";

export const RECORDED: readonly ReplayExchange[] = [
  replyExchange(MODELS.openai, {
    id: "01",
    toolCalls: [{ id: "call_01", name: "lookup_order", arguments: { orderId: "A-1042" } }]
  }),
  replyExchange(MODELS.openai, { id: "02", text: "Order A-1042 has shipped." }, { toolResultIncludes: ['"status":"shipped"'] })
];

export async function main() {
  const collector = await startCollector();
  try {
    const { result } = await withReplay({ exchanges: RECORDED }, () => example(collector.url));
    const [post] = collector.posts;
    console.log(`collector: ${collector.posts.length} POST to ${post?.path}`);
    console.log(`resource: ${collector.resource().filter((a) => a.startsWith("service.")).join(", ")}`);
    console.log("spans:");
    for (const name of collector.spanNames()) console.log(`  ${name}`);
    return { result, collector };
  } finally {
    await collector.close();
  }
}

if (process.argv[1] === import.meta.filename) await main();
