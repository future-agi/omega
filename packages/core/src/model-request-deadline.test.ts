// F-L04-02: every HTTP model provider built with no `fetch` sends its calls with Omega's dispatcher
// (globalModelFetch): through the global fetch it was built on and the undici global dispatcher of the moment, with
// undici's 300 s header and body limits, which cut a silent call whatever `timeoutMs` says, replaced by a 15-minute
// idle limit; `timeoutMs` is the idle limit (nothing received for that long) and `totalTimeoutMs` the optional wall
// clock; and the `vendor:model` prefix routes accept both. Repro: the framework audit's lane probe p01-silent-300s
// (here at millisecond scale; the 310 s proof is the gated test in model-http-fetch.test.ts). R1-core-models-b: an
// application's dispatcher (its proxy) and its fetch wrapper (its tracing) still carry every model call.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createAzureOpenAIProvider } from "./azure-openai.js";
import { createBedrockProvider } from "./bedrock-provider.js";
import { createCohereChatProvider } from "./cohere-chat.js";
import { AnthropicMessagesProvider, ChatCompletionsCompatibleProvider, StructuredResponsesProvider, createProviderFromModel } from "./models.js";
import { createOllamaChatProvider } from "./ollama-chat.js";
import { SapAiCoreChatProvider } from "./sap-ai-core-chat.js";
import { collectModelStream } from "./streaming.js";
// Registers the native prefixes (`ollama:` among them) that models.ts alone does not.
import "./native-protocol-routes.js";
import type { ModelProvider, ModelRequest } from "./types.js";
import { createVertexAnthropicProvider } from "./vertex-anthropic-chat.js";
import { createVertexGeminiProvider } from "./vertex-auth.js";
import { createWatsonxChatProvider } from "./watsonx-chat.js";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
let server: Server;
let base: string;
/** undici's global dispatcher slot, which `setGlobalDispatcher` writes in every undici copy, Node's own included. */
const GLOBAL_DISPATCHER = Symbol.for("undici.globalDispatcher.1");
interface Dispatcher {
  dispatch(options: Record<string, unknown>, handler: unknown): boolean;
}
/** Sets the process's global dispatcher as undici's `setGlobalDispatcher` does, and returns the one it replaced. */
function setGlobalDispatcher(dispatcher: Dispatcher): Dispatcher {
  void new Headers(); // Node creates its default dispatcher when its fetch implementation first loads
  const previous = (globalThis as unknown as Record<symbol, Dispatcher>)[GLOBAL_DISPATCHER]!;
  Object.defineProperty(globalThis, GLOBAL_DISPATCHER, { value: dispatcher, writable: true, enumerable: false, configurable: false });
  return previous;
}
const routes = new Map<string, (req: IncomingMessage, res: ServerResponse) => void | Promise<void>>();

beforeAll(async () => {
  server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      const path = new URL(req.url ?? "/", "http://x").pathname;
      const route = [...routes.entries()].find(([prefix]) => path.startsWith(prefix))?.[1];
      if (route !== undefined) void route(req, res);
      else {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "test server: refused" } }));
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

const request = (model: string): ModelRequest =>
  ({ agent: { id: "a", name: "a", instructions: "sys", model, tools: [] }, messages: [{ role: "user", content: "hi" }], tools: [], modalities: ["text"] }) as ModelRequest;

describe("a model provider built with no fetch", () => {
  const paths: ReadonlyArray<readonly [string, string, () => ModelProvider]> = [
    ["chat completions", "/t/chat/", () => new ChatCompletionsCompatibleProvider({ id: "c:m", model: "m", baseUrl: `${base}/t/chat/v1`, apiKey: "k" })],
    ["responses", "/t/responses/", () => new StructuredResponsesProvider({ id: "r:m", model: "m", baseUrl: `${base}/t/responses/v1`, apiKey: "k" })],
    ["anthropic", "/t/anthropic/", () => new AnthropicMessagesProvider({ id: "a:m", model: "m", baseUrl: `${base}/t/anthropic`, authMode: "apiKey", token: () => "k" })],
    ["ollama", "/t/ollama/", () => createOllamaChatProvider({ model: "m", baseUrl: `${base}/t/ollama` })],
    ["cohere", "/t/cohere/", () => createCohereChatProvider({ model: "m", apiKey: "k", baseUrl: `${base}/t/cohere` })],
    ["bedrock", "/t/bedrock/", () => createBedrockProvider({ model: "amazon.nova-lite-v1:0", apiKey: "k", region: "us-east-1", endpoint: `${base}/t/bedrock` })],
    ["watsonx", "/t/watsonx/", () => createWatsonxChatProvider({ model: "m", token: () => "t", projectId: "p", baseUrl: `${base}/t/watsonx` })],
    ["sap ai core", "/t/sap/", () => new SapAiCoreChatProvider({ model: "m", token: () => "t", apiUrl: `${base}/t/sap`, deploymentId: "d1" })],
    ["vertex-anthropic", "/t/vertex-anthropic/", () => createVertexAnthropicProvider({ project: "p", location: "global", model: "m", tokenSource: async () => "t", baseUrl: `${base}/t/vertex-anthropic/v1` })],
    ["azure openai", "/t/azure/", () => createAzureOpenAIProvider({ endpoint: `${base}/t/azure`, deployment: "d", apiKey: "k" })]
  ];

  it.each(paths)("%s: sends its model call through the global dispatcher set after it was built, with a 15-minute idle limit in place of undici's 300 s", async (_name, prefix, build) => {
    const provider = build();
    const calls: Array<Record<string, unknown>> = [];
    const previous = setGlobalDispatcher({ dispatch: () => false });
    // An application's dispatcher (a ProxyAgent, a tracing agent): it carries the request on to Node's own.
    setGlobalDispatcher({
      dispatch(options, handler) {
        if (String(options.path).startsWith(prefix)) calls.push({ headersTimeout: options.headersTimeout, bodyTimeout: options.bodyTimeout });
        return previous.dispatch(options, handler);
      }
    });
    try {
      await provider.generate(request("m")).catch(() => undefined);
    } finally {
      setGlobalDispatcher(previous);
    }
    expect(calls.length).toBeGreaterThan(0);
    expect(calls).toEqual(calls.map(() => ({ headersTimeout: 900_000, bodyTimeout: 900_000 })));
  });

  it.each(paths)("%s: calls an application's globalThis.fetch wrapper installed before it was built, as it did before", async (_name, prefix, build) => {
    const original = globalThis.fetch;
    const urls: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      urls.push(String(input));
      return original(input, init);
    }) as typeof fetch;
    let provider: ModelProvider;
    try {
      provider = build();
    } finally {
      globalThis.fetch = original;
    }
    await provider.generate(request("m")).catch(() => undefined);
    expect(urls.filter((url) => new URL(url).pathname.startsWith(prefix)).length).toBeGreaterThan(0);
  });
});

/** An Ollama `/api/chat` stream: `chunks` content lines `everyMs` apart, then `done: true`; headers after `headersAfterMs`. */
function ollamaRoute(options: { headersAfterMs?: number; chunks?: number; everyMs?: number }) {
  return async (_req: IncomingMessage, res: ServerResponse) => {
    await sleep(options.headersAfterMs ?? 0);
    res.writeHead(200, { "content-type": "application/x-ndjson" });
    for (let index = 0; index < (options.chunks ?? 1); index += 1) {
      if (index > 0) await sleep(options.everyMs ?? 0);
      res.write(`${JSON.stringify({ model: "m", message: { role: "assistant", content: "x" }, done: false })}\n`);
    }
    res.end(`${JSON.stringify({ model: "m", message: { role: "assistant", content: "" }, done: true, done_reason: "stop" })}\n`);
  };
}

/** A Chat Completions stream: `chunks` deltas `everyMs` apart, then a finish reason and `[DONE]`; headers after `headersAfterMs`. */
function chatRoute(options: { chunks: number; everyMs: number; headersAfterMs?: number }) {
  return async (_req: IncomingMessage, res: ServerResponse) => {
    await sleep(options.headersAfterMs ?? 0);
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (let index = 0; index < options.chunks; index += 1) {
      if (index > 0) await sleep(options.everyMs);
      res.write(`data: ${JSON.stringify({ id: "c", choices: [{ index: 0, delta: { content: "x" } }] })}\n\n`);
    }
    res.end(`data: ${JSON.stringify({ id: "c", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
  };
}

const failure = async (work: Promise<unknown>): Promise<Error | undefined> => work.then(() => undefined, (error: unknown) => error as Error);

describe("timeoutMs is the idle limit, totalTimeoutMs the wall clock", () => {
  it("a provider's timeoutMs does not cut a stream that keeps arriving: 12 chunks 50 ms apart under timeoutMs: 150", async () => {
    routes.set("/d/chat-trickle/", chatRoute({ chunks: 12, everyMs: 50 }));
    const provider = new ChatCompletionsCompatibleProvider({ id: "c:m", model: "m", baseUrl: `${base}/d/chat-trickle/v1`, apiKey: "k", timeoutMs: 150 });
    const response = await collectModelStream(provider.stream!(request("m")));
    expect(response.content).toBe("x".repeat(12));
  });

  it("the ollama: prefix route takes timeoutMs: a call silent for 400 ms fails at the 100 ms idle limit", async () => {
    routes.set("/d/ollama-silent/", ollamaRoute({ headersAfterMs: 400 }));
    const provider = createProviderFromModel("ollama:m", { env: { OLLAMA_HOST: `${base}/d/ollama-silent` }, retry: false, timeoutMs: 100 } as Parameters<typeof createProviderFromModel>[1]);
    const started = Date.now();
    const error = await failure(collectModelStream(provider.stream!(request("ollama:m"))));
    expect(error?.name).toBe("TimeoutError");
    expect(error?.message).toMatch(/timeoutMs/);
    expect(Date.now() - started).toBeLessThan(400);
  });

  it("the ollama: prefix route takes totalTimeoutMs: a stream still arriving at 200 ms fails there", async () => {
    routes.set("/d/ollama-trickle/", ollamaRoute({ chunks: 12, everyMs: 50 }));
    const provider = createProviderFromModel("ollama:m", { env: { OLLAMA_HOST: `${base}/d/ollama-trickle` }, retry: false, totalTimeoutMs: 200 } as Parameters<typeof createProviderFromModel>[1]);
    const error = await failure(collectModelStream(provider.stream!(request("ollama:m"))));
    expect(error?.name).toBe("TimeoutError");
    expect(error?.message).toMatch(/totalTimeoutMs/);
  });

  it("ollama: the /api/show lookup of an image request has the provider's idle limit, so a silent lookup cannot hold the call", async () => {
    routes.set("/d/ollama-show/api/show", async (_req, res) => {
      await sleep(2_500);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ capabilities: ["completion", "vision"] }));
    });
    routes.set("/d/ollama-show/api/chat", (_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ model: "m", message: { role: "assistant", content: "seen" }, done: true, done_reason: "stop" }));
    });
    const provider = createOllamaChatProvider({ model: "m", baseUrl: `${base}/d/ollama-show`, timeoutMs: 150 });
    const started = Date.now();
    const response = await provider.generate({
      ...request("m"),
      messages: [{ role: "user", content: [{ type: "text", text: "see" }, { type: "image", data: "AAAA", mimeType: "image/png" }] }]
    } as unknown as ModelRequest);
    expect(response.content).toBe("seen");
    expect(Date.now() - started).toBeLessThan(1_500);
  });

  it("the groq: prefix route takes timeoutMs and totalTimeoutMs on a caller's fetch", async () => {
    routes.set("/d/groq-trickle/", chatRoute({ chunks: 12, everyMs: 50 }));
    const toLoopback = (async (input: string | URL | Request, init?: RequestInit) =>
      globalThis.fetch(String(input).replace("https://api.groq.com/openai", `${base}/d/groq-trickle`), init)) as typeof globalThis.fetch;
    const idleOnly = createProviderFromModel("groq:m", { apiKey: "k", env: {}, fetch: toLoopback, retry: false, timeoutMs: 150 } as Parameters<typeof createProviderFromModel>[1]);
    expect((await collectModelStream(idleOnly.stream!(request("groq:m")))).content).toBe("x".repeat(12));
    const capped = createProviderFromModel("groq:m", { apiKey: "k", env: {}, fetch: toLoopback, retry: false, totalTimeoutMs: 200 } as Parameters<typeof createProviderFromModel>[1]);
    const error = await failure(collectModelStream(capped.stream!(request("groq:m"))));
    expect(error?.name).toBe("TimeoutError");
    expect(error?.message).toMatch(/totalTimeoutMs/);
  });
});

// Verify HIGH-1 of R1-core-models: createVertexGeminiProvider took neither deadline, so it always ran with the
// 300,000 ms idle limit and no wall clock. Its endpoint is fixed (aiplatform.googleapis.com), so the caller's `fetch`
// sends each call to the loopback server instead; the deadlines bind whatever `fetch` the provider uses.
describe("createVertexGeminiProvider takes timeoutMs and totalTimeoutMs", () => {
  const vertexGemini = (prefix: string, deadlines: { readonly timeoutMs?: number; readonly totalTimeoutMs?: number }) =>
    createVertexGeminiProvider({
      project: "p",
      location: "global",
      model: "m",
      tokenSource: async () => "t",
      fetch: (async (input: string | URL | Request, init?: RequestInit) =>
        globalThis.fetch(String(input).replace("https://aiplatform.googleapis.com", `${base}${prefix}`), init)) as typeof globalThis.fetch,
      ...deadlines
    });

  it("timeoutMs is its idle limit: a call silent for 400 ms fails at timeoutMs: 100", async () => {
    routes.set("/d/vertex-gemini-silent/", chatRoute({ chunks: 1, everyMs: 0, headersAfterMs: 400 }));
    const started = Date.now();
    const error = await failure(collectModelStream(vertexGemini("/d/vertex-gemini-silent", { timeoutMs: 100 }).stream!(request("vertex:m"))));
    expect(error?.name).toBe("TimeoutError");
    expect(error?.message).toBe("The operation was aborted due to timeout: the model call received nothing for 100 ms (timeoutMs, the idle limit). To wait longer, pass a larger timeoutMs, or 0 to turn this limit off.");
    expect(Date.now() - started).toBeLessThan(400);
  });

  it("timeoutMs does not cut a stream that keeps arriving: 12 chunks 50 ms apart under timeoutMs: 150 (control)", async () => {
    routes.set("/d/vertex-gemini-trickle-idle/", chatRoute({ chunks: 12, everyMs: 50 }));
    const response = await collectModelStream(vertexGemini("/d/vertex-gemini-trickle-idle", { timeoutMs: 150 }).stream!(request("vertex:m")));
    expect(response.content).toBe("x".repeat(12));
  });

  it("totalTimeoutMs is its wall clock: a stream still arriving at 200 ms fails there", async () => {
    routes.set("/d/vertex-gemini-trickle-total/", chatRoute({ chunks: 12, everyMs: 50 }));
    const error = await failure(collectModelStream(vertexGemini("/d/vertex-gemini-trickle-total", { totalTimeoutMs: 200 }).stream!(request("vertex:m"))));
    expect(error?.name).toBe("TimeoutError");
    expect(error?.message).toBe("The operation was aborted due to timeout: the model call ran for 200 ms (totalTimeoutMs, the wall-clock limit). To let it run longer, pass a larger totalTimeoutMs, or 0 to turn this limit off.");
  });
});

// Lead ruling 127 (R1-core-models-b polish 3): the built-in providers keep their 300,000 ms default idle limit, and the
// TimeoutError it gives names the option that raises it and its value. The idle message names totalTimeoutMs too when
// one is set, since that limit still ends the call; the wall-clock message names totalTimeoutMs.
describe("a deadline's TimeoutError names the option that raises it", () => {
  it("the idle limit with a wall clock set: the message names timeoutMs, its value, and the totalTimeoutMs that still bounds the call", async () => {
    routes.set("/d/chat-silent-both/", chatRoute({ chunks: 1, everyMs: 0, headersAfterMs: 400 }));
    const provider = new ChatCompletionsCompatibleProvider({ id: "c:m", model: "m", baseUrl: `${base}/d/chat-silent-both/v1`, apiKey: "k", timeoutMs: 100, totalTimeoutMs: 5_000 });
    const error = await failure(collectModelStream(provider.stream!(request("m"))));
    expect(error?.name).toBe("TimeoutError");
    expect(error?.message).toBe(
      "The operation was aborted due to timeout: the model call received nothing for 100 ms (timeoutMs, the idle limit). To wait longer, pass a larger timeoutMs, or 0 to turn this limit off; totalTimeoutMs, 5000 ms, still bounds the whole call."
    );
  });
});
