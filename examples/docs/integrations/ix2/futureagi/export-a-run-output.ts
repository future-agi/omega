// Run export-a-run.ts with no real key and no network: two recorded OpenAI replies, and a stand-in for
// Future AGI on 127.0.0.1. Prints what the example prints, then what the stand-in received.
import { MODELS } from "../../../_shared/models.ts";
import { type ReplayExchange, replyExchange, withReplay } from "@omega/core/testing";
import { startStandIn } from "../stand-in.ts";
import { main as example } from "./export-a-run.ts";
import { attributesOf } from "./trace-every-run-output.ts";

export const RECORDED: readonly ReplayExchange[] = [
  replyExchange(MODELS.openai, {
    id: "01",
    toolCalls: [{ id: "call_01", name: "lookup_order", arguments: { orderId: "A-1042" } }]
  }),
  replyExchange(MODELS.openai, { id: "02", text: "Order A-1042 has shipped." }, { toolResultIncludes: ['"status":"shipped"'] })
];

export const API_KEY = "fi-example-api-key";
export const SECRET_KEY = "fi-example-secret-key";

export async function main() {
  const standIn = await startStandIn(() => ({ status: 200, body: {} }));
  try {
    const { result } = await withReplay({ exchanges: RECORDED }, () =>
      example(`${standIn.url}/tracer/v1/traces`, API_KEY, SECRET_KEY)
    );
    const [post] = standIn.requests;
    const entry = post!.body.resourceSpans[0] as {
      resource: { attributes: Array<{ key: string; value: { stringValue?: string } }> };
      scopeSpans: Array<{ spans: Array<{ name: string; attributes: Array<{ key: string; value: { stringValue?: string } }> }> }>;
    };
    const resource = attributesOf(entry.resource.attributes);
    console.log(`Future AGI: ${standIn.requests.length} ${post!.method} to ${post!.path}`);
    console.log(`headers: x-api-key ${post!.headers["x-api-key"] === API_KEY ? "<apiKey>" : "missing"}, x-secret-key ${post!.headers["x-secret-key"] === SECRET_KEY ? "<secretKey>" : "missing"}`);
    console.log(`resource: project_name=${resource.project_name}, project_type=${resource.project_type}`);
    console.log("spans:");
    for (const span of entry.scopeSpans[0]!.spans) console.log(`  ${attributesOf(span.attributes)["fi.span.kind"]!.padEnd(6)} ${span.name}`);
    return { result, standIn };
  } finally {
    await standIn.close();
  }
}

if (process.argv[1] === import.meta.filename) await main();
