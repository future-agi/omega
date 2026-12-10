// Run trace-every-run.ts with no real key and no network: test keys in the environment, two recorded
// OpenAI replies, and a stand-in for Future AGI on 127.0.0.1. Prints what the example prints, then
// what the stand-in received.
import { MODELS } from "../../../_shared/models.ts";
import { type ReplayExchange, replyExchange, withReplay } from "@omega/core/testing";
import { startStandIn, type StandIn } from "../stand-in.ts";
import { main as example } from "./trace-every-run.ts";

export const RECORDED: readonly ReplayExchange[] = [
  replyExchange(MODELS.openai, {
    id: "01",
    toolCalls: [{ id: "call_01", name: "lookup_order", arguments: { orderId: "A-1042" } }]
  }),
  replyExchange(MODELS.openai, { id: "02", text: "Order A-1042 has shipped." }, { toolResultIncludes: ['"status":"shipped"'] })
];

export const KEYS = { FI_API_KEY: "fi-example-api-key", FI_SECRET_KEY: "fi-example-secret-key" } as const;

interface WireValue {
  readonly stringValue?: string;
  readonly intValue?: string;
}
interface WireSpan {
  readonly name: string;
  readonly attributes: Array<{ key: string; value: WireValue }>;
}

export function attributesOf(list: ReadonlyArray<{ key: string; value: WireValue }>): Record<string, string> {
  return Object.fromEntries(list.map((entry) => [entry.key, entry.value.stringValue ?? entry.value.intValue ?? ""]));
}

const FI_VARIABLES = ["FI_API_KEY", "FI_SECRET_KEY", "FI_BASE_URL", "FI_PROJECT_NAME", "OMEGA_FI_TRACING", "OMEGA_FI_CAPTURE_CONTENT"];

/**
 * Runs `run` with only the test keys, `FI_BASE_URL` (pointing at `standIn`) and `extra` set among the
 * Future AGI variables, and puts them all back after.
 */
export async function withFutureAgiEnv<T>(standIn: StandIn, extra: Record<string, string>, run: () => Promise<T>): Promise<T> {
  const names = [...new Set([...FI_VARIABLES, ...Object.keys(extra)])];
  const saved = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  for (const name of names) delete process.env[name];
  Object.assign(process.env, KEYS, { FI_BASE_URL: standIn.url }, extra);
  try {
    return await run();
  } finally {
    for (const name of names) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
  }
}

export async function main(extra: Record<string, string> = {}) {
  const standIn = await startStandIn(() => ({ status: 200, body: {} }));
  try {
    const { result } = await withFutureAgiEnv(standIn, extra, () => withReplay({ exchanges: RECORDED }, () => example()));
    const [post] = standIn.requests;
    const resourceSpans = post!.body.resourceSpans as Array<{ resource: { attributes: WireSpan["attributes"] }; scopeSpans: Array<{ spans: WireSpan[] }> }>;
    const resource = attributesOf(resourceSpans[0]!.resource.attributes);
    const spans = resourceSpans[0]!.scopeSpans[0]!.spans;
    console.log(`Future AGI: ${standIn.requests.length} ${post!.method} to ${post!.path}`);
    console.log(`headers: x-api-key ${post!.headers["x-api-key"] === KEYS.FI_API_KEY ? "<FI_API_KEY>" : "missing"}, x-secret-key ${post!.headers["x-secret-key"] === KEYS.FI_SECRET_KEY ? "<FI_SECRET_KEY>" : "missing"}`);
    console.log(`resource: project_name=${resource.project_name}, project_type=${resource.project_type}`);
    console.log("spans:");
    for (const span of spans) {
      const attributes = attributesOf(span.attributes);
      const tokens = attributes["llm.token_count.total"] ? `, ${attributes["llm.token_count.total"]} tokens` : "";
      console.log(`  ${attributes["fi.span.kind"]!.padEnd(6)} ${span.name}${tokens}`);
    }
    return { result, standIn, resource, spans };
  } finally {
    await standIn.close();
  }
}

if (process.argv[1] === import.meta.filename) await main();
