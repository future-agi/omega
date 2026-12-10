// Run connect-a-collector.ts with no API key and no network: recorded OpenAI replies, and a stand-in
// collector on 127.0.0.1. Prints what the example prints, then what the collector received.
import { MODELS } from "../../../_shared/models.ts";
import { type ReplayExchange, replyExchange, withReplay } from "@omega/core/testing";
import { startStandIn } from "../stand-in.ts";
import { main as example } from "./connect-a-collector.ts";

export const RECORDED: readonly ReplayExchange[] = [
  replyExchange(MODELS.openai, {
    id: "01",
    toolCalls: [{ id: "call_01", name: "lookup_order", arguments: { orderId: "A-1042" } }]
  }),
  replyExchange(MODELS.openai, { id: "02", text: "Order A-1042 has shipped." }, { toolResultIncludes: ['"status":"shipped"'] })
];

interface KeyValue {
  key: string;
  value: { stringValue?: string };
}
interface Span {
  name: string;
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  kind: number;
  startTimeUnixNano: string;
  status: { code: number };
}

/** The variables an operator would set, pointed at `collector`. */
export function collectorEnv(collector: string): Record<string, string> {
  return {
    OTEL_EXPORTER_OTLP_ENDPOINT: collector,
    OTEL_EXPORTER_OTLP_HEADERS: "authorization=Bearer%20collector-token",
    OTEL_SERVICE_NAME: "order-desk"
  };
}

export async function main() {
  const collector = await startStandIn(() => ({ status: 200, body: { partialSuccess: {} } }));
  try {
    const { result } = await withReplay({ exchanges: RECORDED }, () => example(collectorEnv(collector.url)));
    const [post] = collector.requests;
    const [resourceSpans] = post!.body.resourceSpans as { resource: { attributes: KeyValue[] }; scopeSpans: { spans: Span[] }[] }[];
    const spans = resourceSpans!.scopeSpans[0]!.spans;
    const root = spans.find((span) => span.parentSpanId === undefined)!;
    const hex = (value: string, length: number) => new RegExp(`^[0-9a-f]{${length}}$`).test(value);
    console.log(`collector: ${collector.requests.length} ${post!.method} ${post!.path}`);
    console.log(`content-type: ${post!.headers["content-type"]}`);
    console.log(`authorization: ${post!.headers.authorization}`);
    console.log(`resource: ${resourceSpans!.resource.attributes.map((a) => `${a.key}=${a.value.stringValue}`).join(", ")}`);
    console.log(`spans: ${spans.length}, ${spans.filter((span) => span.parentSpanId === root.spanId).length} of them children of ${root.name}`);
    const idsOk = spans.every((s) => hex(s.traceId, 32) && hex(s.spanId, 16));
    console.log(`ids: ${idsOk ? "32-hex-digit trace ids, 16-hex-digit span ids" : "not OTLP ids"}`);
    const count = (kind: number) => spans.filter((span) => span.kind === kind).length;
    console.log(`kinds: ${count(3)} client (model calls), ${count(1)} internal`);
    const nanos = spans.every((span) => /^\d+$/.test(span.startTimeUnixNano));
    console.log(`times: ${nanos ? "nanoseconds as decimal strings" : "not OTLP times"}`);
    return { result, collector, spans };
  } finally {
    await collector.close();
  }
}

if (process.argv[1] === import.meta.filename) await main();
