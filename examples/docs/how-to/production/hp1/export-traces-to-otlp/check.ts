// The command behind "Check that it works" on "Export traces to OTLP": set the OTEL_* variables to a
// stand-in collector on 127.0.0.1, run the agent against recorded OpenAI responses, flush, and print
// what reached the collector. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { MODELS } from "../../../../_shared/models.ts";
import { type ReplayFixture, replyExchange, withReplay } from "@omega/core/testing";
import { startCollector, type CollectorPost } from "../support/local-servers.ts";
import { main as runOrderDesk, shutdown } from "./export-traces.ts";

export const QUESTION = "Where is order A-1042?";

/** The model's two turns: call lookup_order, then answer from its result. */
export const fixture: ReplayFixture = {
  exchanges: [
    replyExchange(MODELS.openai, {
      id: "01",
      toolCalls: [{ id: "call_1", name: "lookup_order", arguments: { orderId: "A-1042" } }]
    }, { tools: ["lookup_order"], userIncludes: [QUESTION] }),
    replyExchange(MODELS.openai, { id: "02", text: "Order A-1042 has shipped." }, { toolResultIncludes: ['"status":"shipped"'] })
  ]
};

/** Set the variables step 1 sets, pointed at `url`, for the rest of this process. */
export function useCollector(url: string, extra: Record<string, string> = {}): void {
  Object.assign(process.env, {
    OTEL_EXPORTER_OTLP_ENDPOINT: url,
    OTEL_EXPORTER_OTLP_HEADERS: "authorization=Bearer test-token",
    OTEL_SERVICE_NAME: "order-desk",
    ...extra
  });
}

export function describePosts(posts: readonly CollectorPost[], question: string): string[] {
  return posts.flatMap((post) => [
    `POST ${post.path}  authorization: ${post.authorization}  service.name: ${post.serviceName}`,
    `spans: ${post.spans.map((span) => span.name).join(", ")}`,
    `the question on the wire: ${post.raw.includes(question) ? "yes" : "no"}`
  ]);
}

export async function main() {
  const collector = await startCollector();
  try {
    useCollector(collector.url);
    const { result } = await withReplay(fixture, () => runOrderDesk(QUESTION));
    await shutdown();
    const lines = describePosts(collector.posts, QUESTION);
    for (const line of lines) console.log(line);
    return { result, posts: collector.posts, lines };
  } finally {
    await collector.close();
  }
}

if (process.argv[1] === import.meta.filename) await main();
