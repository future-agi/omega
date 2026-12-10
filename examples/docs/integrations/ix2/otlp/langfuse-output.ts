// Run langfuse.ts with no API key and no network: recorded OpenAI replies, and a stand-in for
// Langfuse's OpenTelemetry endpoint on 127.0.0.1. Sets the two variables langfuse.env.sh sets, with
// the endpoint pointed at the stand-in, then prints what the example prints and what Langfuse received.
import { closeDefaultTraceEgress } from "@omega/core";
import { MODELS } from "../../../_shared/models.ts";
import { type ReplayExchange, replyExchange, withReplay } from "@omega/core/testing";
import { startStandIn, type StandIn } from "../stand-in.ts";
import { main as example } from "./langfuse.ts";

export const RECORDED: readonly ReplayExchange[] = [
  replyExchange(MODELS.openai, {
    id: "01",
    toolCalls: [{ id: "call_01", name: "lookup_order", arguments: { orderId: "A-1042" } }]
  }),
  replyExchange(MODELS.openai, { id: "02", text: "Order A-1042 has shipped." }, { toolResultIncludes: ['"status":"shipped"'] })
];

/** Placeholder Langfuse keys. Their base64 ends in `==`, which the header parser must keep. */
export const KEYS = { LANGFUSE_PUBLIC_KEY: "pk-lf-public", LANGFUSE_SECRET_KEY: "sk-lf-secret" } as const;

/** The value langfuse.env.sh builds for OTEL_EXPORTER_OTLP_HEADERS from the two keys. */
export function langfuseHeaders(publicKey: string, secretKey: string, space = "%20"): string {
  const basic = Buffer.from(`${publicKey}:${secretKey}`).toString("base64");
  return `Authorization=Basic${space}${basic},x-langfuse-ingestion-version=4`;
}

const NAMES = [
  "OTEL_EXPORTER_OTLP_ENDPOINT",
  "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT",
  "OTEL_EXPORTER_OTLP_HEADERS",
  "OTEL_EXPORTER_OTLP_TRACES_HEADERS",
  "OMEGA_FI_TRACING"
] as const;

/**
 * Run `fn` with `vars` as the only OTLP variables, then send what is queued and restore the
 * environment. Future AGI tracing is off for the run, so only the OTLP exporter posts.
 */
export async function withOtelEnv<T>(vars: Partial<Record<(typeof NAMES)[number], string>>, fn: () => Promise<T>): Promise<T> {
  const saved = Object.fromEntries(NAMES.map((name) => [name, process.env[name]]));
  for (const name of NAMES) delete process.env[name];
  Object.assign(process.env, { OMEGA_FI_TRACING: "off", ...vars });
  try {
    return await fn();
  } finally {
    await closeDefaultTraceEgress();
    for (const name of NAMES) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
  }
}

/** The variables langfuse.env.sh sets, with the endpoint pointed at `standIn`. */
export function langfuseEnv(standIn: StandIn, space = "%20") {
  return {
    OTEL_EXPORTER_OTLP_ENDPOINT: `${standIn.url}/api/public/otel`,
    OTEL_EXPORTER_OTLP_HEADERS: langfuseHeaders(KEYS.LANGFUSE_PUBLIC_KEY, KEYS.LANGFUSE_SECRET_KEY, space)
  };
}

interface KeyValue {
  key: string;
  value: { stringValue?: string; intValue?: string | number; doubleValue?: number; boolValue?: boolean; arrayValue?: { values?: Array<{ stringValue?: string }> } };
}
export interface Span {
  name: string;
  attributes: KeyValue[];
}

/** An OTLP attribute value as text: a string, a number, a boolean, or an array's strings joined by `|`. */
function valueOf(value: KeyValue["value"]): string {
  if (value.stringValue !== undefined) return value.stringValue;
  if (value.intValue !== undefined) return String(value.intValue);
  if (value.doubleValue !== undefined) return String(value.doubleValue);
  if (value.boolValue !== undefined) return String(value.boolValue);
  if (value.arrayValue !== undefined) return (value.arrayValue.values ?? []).map((item) => item.stringValue ?? "").join("|");
  return "";
}

/** A span's attributes as `key=value` strings, in the order the span carries them. */
export function attributeList(span: Span, prefix = ""): string[] {
  return span.attributes
    .filter((kv) => kv.key.startsWith(prefix))
    .map((kv) => `${kv.key}=${valueOf(kv.value)}`);
}

export async function main() {
  const langfuse = await startStandIn(() => ({ status: 200, body: {} }));
  try {
    const result = await withOtelEnv(langfuseEnv(langfuse), async () => {
      const { result } = await withReplay({ exchanges: RECORDED }, () => example());
      return result;
    });
    const [post] = langfuse.requests;
    const spans = post!.body.resourceSpans[0].scopeSpans[0].spans as Span[];
    const authorization = String(post!.headers.authorization);
    const decoded = Buffer.from(authorization.replace(/^Basic /, ""), "base64").toString("utf8");
    const chat = spans.find((span) => span.name.startsWith("chat "))!;
    console.log(`langfuse: ${langfuse.requests.length} ${post!.method} ${post!.path}`);
    console.log(`content-type: ${post!.headers["content-type"]}`);
    console.log(`authorization: ${authorization} (decodes to ${decoded})`);
    console.log(`x-langfuse-ingestion-version: ${post!.headers["x-langfuse-ingestion-version"]}`);
    console.log(`spans: ${spans.map((span) => span.name).join(", ")}`);
    const model = attributeList(chat, "gen_ai.").filter((pair) => /^gen_ai\.(provider|request|response)\./.test(pair) && !pair.startsWith("gen_ai.response.time_to_first_chunk=")); // a measured time varies per run
    console.log(`${chat.name} model: ${model.join(", ")}`);
    console.log(`${chat.name} tokens: ${attributeList(chat, "gen_ai.usage.").join(", ")}`);
    console.log(`the question on the wire: ${post!.raw.includes("Where is order") ? "yes" : "no"}`);
    return { result, langfuse, spans, decoded };
  } finally {
    await langfuse.close();
  }
}

if (process.argv[1] === import.meta.filename) await main();
