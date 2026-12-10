// Child process of model-transport-proxy.test.ts. A process-wide undici dispatcher is set when Node starts
// (NODE_USE_ENV_PROXY=1 installs an EnvHttpProxyAgent) or by the application (setGlobalDispatcher), so each case runs
// in its own process. It reads its case from MODEL_TRANSPORT_PROXY_CASE and prints one line, `RESULT <json>`.
import { createRequire } from "node:module";
import { runAgent } from "./framework.js";
import { createModelHttpFetch, defaultModelFetch } from "./model-http-fetch.js";
import { ChatCompletionsCompatibleProvider } from "./models.js";
import { InMemoryTraceSink } from "./tracing.js";

interface ProxyCase {
  /**
   * Set a real undici dispatcher as the global dispatcher with undici's own `setGlobalDispatcher`, as an application
   * does: a `ProxyAgent` for `proxyUri`, with the application's own limits when given, or a plain `Agent`.
   */
  readonly appDispatcher?: {
    readonly kind: "ProxyAgent" | "Agent";
    readonly proxyUri: string;
    readonly headersTimeout?: number;
    readonly bodyTimeout?: number;
  };
  readonly calls: ReadonlyArray<{
    readonly via: "chat" | "defaultModelFetch" | "createModelHttpFetch" | "appFetch";
    readonly url: string;
    readonly timeoutMs?: number;
  }>;
}

interface BundledUndici {
  readonly EnvHttpProxyAgent?: new (options: { httpProxy: string }) => Record<symbol, unknown> & { close(): Promise<void> };
  setGlobalDispatcher(dispatcher: unknown): void;
}

/**
 * Node bundles undici and exports none of its classes; the test starts this child with `--expose-internals` to reach
 * the bundle. Its `EnvHttpProxyAgent`, built with an explicit `httpProxy` option (no environment variable), holds one
 * `ProxyAgent` and one plain `Agent`, found by their symbols' descriptions: their classes are the real `ProxyAgent` and
 * `Agent` an application imports from the `undici` package. `setGlobalDispatcher` is that undici's own, so on undici 8
 * (Node 26) it writes both of its keys, as an application's call does.
 */
async function bundledUndiciClasses(proxyUri: string): Promise<{
  readonly undici: BundledUndici;
  readonly ProxyAgent: new (options: Record<string, unknown>) => unknown;
  readonly Agent: new (options?: Record<string, unknown>) => unknown;
}> {
  const undici = createRequire(import.meta.url)("internal/deps/undici/undici") as BundledUndici;
  if (undici.EnvHttpProxyAgent === undefined) throw new Error("this Node's bundled undici exports no EnvHttpProxyAgent");
  const envAgent = new undici.EnvHttpProxyAgent({ httpProxy: proxyUri });
  const held = (description: string) => {
    const key = Object.getOwnPropertySymbols(envAgent).find((symbol) => symbol.description === description);
    const value = key === undefined ? undefined : (envAgent[key] as { constructor: new (options?: Record<string, unknown>) => unknown } | undefined);
    if (value === undefined) throw new Error(`Node's EnvHttpProxyAgent holds no "${description}"`);
    return value.constructor;
  };
  const classes = { undici, ProxyAgent: held("http proxy agent"), Agent: held("no proxy agent") };
  await envAgent.close();
  return classes;
}

function describeError(error: unknown): { name: string; message: string; chain: string[] } {
  const chain: string[] = [];
  let current: unknown = error;
  for (let depth = 0; current !== undefined && current !== null && depth < 8; depth += 1) {
    const entry = current as { name?: unknown; message?: unknown; code?: unknown; cause?: unknown };
    chain.push(`${String(entry.name)}: ${String(entry.message)} (${String(entry.code)}) ${String(current)}`);
    current = entry.cause;
  }
  return { name: String((error as { name?: unknown })?.name), message: String((error as { message?: unknown })?.message), chain };
}

const config = JSON.parse(process.env.MODEL_TRANSPORT_PROXY_CASE ?? "{}") as ProxyCase;
const warnings: Array<{ code: string; name: string; message: string }> = [];
process.on("warning", (warning) => warnings.push({ code: String((warning as Error & { code?: unknown }).code), name: warning.name, message: warning.message }));

if (config.appDispatcher !== undefined) {
  const { kind, proxyUri, ...limits } = config.appDispatcher;
  const { undici, ProxyAgent, Agent } = await bundledUndiciClasses(proxyUri);
  undici.setGlobalDispatcher(kind === "ProxyAgent" ? new ProxyAgent({ uri: proxyUri, ...limits }) : new Agent(limits));
}

const results: unknown[] = [];
for (const call of config.calls) {
  try {
    if (call.via === "chat") {
      const provider = new ChatCompletionsCompatibleProvider({
        id: "proxied:m",
        model: "m",
        baseUrl: call.url,
        apiKey: "k",
        ...(call.timeoutMs !== undefined ? { timeoutMs: call.timeoutMs } : {})
      });
      const trace = new InMemoryTraceSink();
      try {
        const result = await runAgent({ name: "probe", instructions: "Answer.", model: provider.id }, "question", { providers: [provider], trace });
        results.push({ ok: true, content: result.content, trace: JSON.stringify(trace.events) });
      } catch (error) {
        results.push({ ok: false, error: describeError(error), trace: JSON.stringify(trace.events) });
      }
    } else {
      // appFetch: the application's own call through Node's global fetch, which uses the global dispatcher's own limits.
      const transport = call.via === "appFetch" ? fetch : call.via === "defaultModelFetch" ? defaultModelFetch() : createModelHttpFetch();
      const response = await transport(call.url, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
      results.push({ ok: true, status: response.status, content: await response.text() });
    }
  } catch (error) {
    results.push({ ok: false, error: describeError(error) });
  }
}
process.stdout.write(`RESULT ${JSON.stringify({ results, warnings })}\n`);
