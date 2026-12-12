/**
 * TRACE-FI — a real `runAgent` against a recording Future AGI stand-in on 127.0.0.1.
 *
 * Keyless and offline: the model is scripted, the "platform" is a local HTTP server that records
 * every request, and the keys are test strings. What it proves is the owner's contract: with both
 * keys set, every run is traced to `<FI_BASE_URL>/tracer/v1/traces` with no other configuration;
 * without them, nothing is contacted at all.
 */

import { spawn } from "node:child_process";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { agent, runAgent, tool } from "./framework.js";
import { closeFutureAgiTracing, resolveFutureAgiTraceSink } from "./futureagi-tracing.js";
import { traceEventDetailWanted } from "./trace-detail.js";
import { InMemoryTraceSink } from "./tracing.js";
import type { ModelProvider } from "./types.js";

interface Received {
  readonly method: string;
  readonly path: string;
  readonly headers: IncomingHttpHeaders;
  readonly body: string;
}

interface Recorder {
  readonly server: Server;
  readonly baseUrl: string;
  readonly requests: Received[];
}

async function recordingServer(status = 200): Promise<Recorder> {
  const requests: Received[] = [];
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk: Buffer) => {
      body += chunk.toString("utf8");
    });
    request.on("end", () => {
      requests.push({ method: request.method ?? "", path: request.url ?? "", headers: request.headers, body });
      response.writeHead(status, { "content-type": "application/json" });
      response.end("{}");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return { server, baseUrl: `http://127.0.0.1:${String(port)}`, requests };
}

const FI_VARIABLES = ["FI_API_KEY", "FI_SECRET_KEY", "FI_BASE_URL", "FI_TRACES_URL", "FI_PROJECT_NAME", "OMEGA_FI_TRACING", "OMEGA_FI_CAPTURE_CONTENT"] as const;
let saved: Partial<Record<(typeof FI_VARIABLES)[number], string | undefined>> = {};
let recorder: Recorder | undefined;

beforeEach(() => {
  saved = Object.fromEntries(FI_VARIABLES.map((name) => [name, process.env[name]]));
  for (const name of FI_VARIABLES) delete process.env[name];
});

afterEach(async () => {
  await closeFutureAgiTracing();
  for (const name of FI_VARIABLES) {
    if (saved[name] === undefined) delete process.env[name];
    else process.env[name] = saved[name];
  }
  vi.restoreAllMocks();
  if (recorder !== undefined) await new Promise<void>((resolve) => recorder!.server.close(() => resolve()));
  recorder = undefined;
});

function setKeys(baseUrl: string): void {
  process.env.FI_API_KEY = "test-fi-api-key";
  process.env.FI_SECRET_KEY = "test-fi-secret-key";
  process.env.FI_BASE_URL = baseUrl;
}

function orderDesk(): { model: ModelProvider; desk: ReturnType<typeof agent> } {
  const model: ModelProvider = {
    id: "acme:desk-1",
    supports: ["text"],
    async generate(request) {
      const answered = request.messages.some((message) => message.role === "tool");
      return answered
        ? { content: "Order A-1042 has shipped.", usage: { inputTokens: 61, outputTokens: 7, totalTokens: 68 } }
        : {
            content: "",
            toolCalls: [{ id: "call_1", name: "lookup_order", arguments: { orderId: "A-1042" } }],
            usage: { inputTokens: 40, outputTokens: 12, totalTokens: 52 }
          };
    }
  };
  const lookupOrder = tool({
    name: "lookup_order",
    description: "Look up an order by its id.",
    inputSchema: { orderId: "string" },
    execute: ({ orderId }: { orderId: string }) => ({ orderId, status: "shipped" })
  });
  const desk = agent({ id: "order-desk", name: "Order desk", instructions: "Call lookup_order, then answer.", model: model.id, tools: [lookupOrder] });
  return { model, desk };
}

type Attributes = Record<string, unknown>;
interface WireSpan {
  readonly name: string;
  readonly parentSpanId?: string;
  readonly attributes: Array<{ key: string; value: Record<string, unknown> }>;
}

function decode(body: string): { resource: Attributes; spans: Array<{ name: string; parentSpanId?: string; attributes: Attributes }> } {
  const parsed = JSON.parse(body) as {
    resourceSpans: Array<{ resource: { attributes: WireSpan["attributes"] }; scopeSpans: Array<{ spans: WireSpan[] }> }>;
  };
  const flat = (list: WireSpan["attributes"]): Attributes =>
    Object.fromEntries(list.map((entry) => [entry.key, Object.values(entry.value)[0]]));
  const entry = parsed.resourceSpans[0]!;
  return {
    resource: flat(entry.resource.attributes),
    spans: entry.scopeSpans.flatMap((scope) =>
      scope.spans.map((span) => ({ name: span.name, ...(span.parentSpanId ? { parentSpanId: span.parentSpanId } : {}), attributes: flat(span.attributes) }))
    )
  };
}

describe("no keys, no contact", () => {
  it("makes no network call at all when FI_API_KEY and FI_SECRET_KEY are absent", async () => {
    recorder = await recordingServer();
    process.env.FI_BASE_URL = recorder.baseUrl;
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const { model, desk } = orderDesk();
    const result = await runAgent(desk, "Where is order A-1042?", { providers: [model] });
    await closeFutureAgiTracing();
    expect(result.content).toBe("Order A-1042 has shipped.");
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(recorder.requests).toHaveLength(0);
    expect(traceEventDetailWanted()).toBe(false);
  });

  it("makes no call with only one key, or with OMEGA_FI_TRACING=off", async () => {
    recorder = await recordingServer();
    const { model, desk } = orderDesk();
    process.env.FI_BASE_URL = recorder.baseUrl;
    process.env.FI_API_KEY = "test-fi-api-key";
    await runAgent(desk, "Where is order A-1042?", { providers: [model] });
    setKeys(recorder.baseUrl);
    process.env.OMEGA_FI_TRACING = "off";
    await runAgent(desk, "Where is order A-1042?", { providers: [model] });
    await closeFutureAgiTracing();
    expect(recorder.requests).toHaveLength(0);
  });
});

describe("keys set: every run is traced", () => {
  it("POSTs the run to /tracer/v1/traces with the key headers, the project resource and traceAI spans", async () => {
    recorder = await recordingServer();
    setKeys(recorder.baseUrl);
    process.env.OMEGA_FI_CAPTURE_CONTENT = "true";
    const { model, desk } = orderDesk();
    const local = new InMemoryTraceSink();
    await runAgent(desk, "Where is order A-1042?", { providers: [model], trace: local });
    await closeFutureAgiTracing();

    expect(local.events.length).toBeGreaterThan(5);
    expect(recorder.requests).toHaveLength(1);
    const request = recorder.requests[0]!;
    expect(request.method).toBe("POST");
    expect(request.path).toBe("/tracer/v1/traces");
    expect(request.headers["x-api-key"]).toBe("test-fi-api-key");
    expect(request.headers["x-secret-key"]).toBe("test-fi-secret-key");
    expect(request.headers["content-type"]).toBe("application/json");
    expect(request.body).not.toContain("test-fi-secret-key");

    const { resource, spans } = decode(request.body);
    expect(resource).toMatchObject({ project_name: "Order desk", project_type: "observe", "service.name": "Order desk" });
    const byKind = (kind: string) => spans.filter((span) => span.attributes["fi.span.kind"] === kind);
    const [root] = byKind("AGENT");
    const llm = byKind("LLM");
    const [toolSpan] = byKind("TOOL");
    expect(root?.parentSpanId).toBeUndefined();
    expect(llm).toHaveLength(2);
    expect(toolSpan?.parentSpanId).toBeDefined();
    expect(root?.attributes).toMatchObject({
      "gen_ai.agent.id": "order-desk",
      "gen_ai.agent.name": "Order desk",
      "input.value": "Where is order A-1042?",
      "output.value": "Order A-1042 has shipped."
    });
    expect(llm[0]?.attributes).toMatchObject({
      "llm.model_name": "desk-1",
      "llm.provider": "acme",
      "llm.token_count.prompt": "40",
      "llm.token_count.completion": "12",
      "llm.token_count.total": "52",
      "llm.input_messages.0.message.role": "system",
      "llm.output_messages.0.message.tool_calls.0.tool_call.function.name": "lookup_order"
    });
    expect(String(llm[0]?.attributes["input.value"])).toContain("Where is order A-1042?");
    expect(llm[1]?.attributes["output.value"]).toBe("Order A-1042 has shipped.");
    expect(toolSpan?.attributes).toMatchObject({ "tool.name": "lookup_order", "tool.description": "Look up an order by its id." });
    expect(JSON.parse(String(toolSpan?.attributes["input.value"]))).toEqual({ orderId: "A-1042" });
    expect(JSON.parse(String(toolSpan?.attributes["output.value"]))).toEqual({ orderId: "A-1042", status: "shipped" });
  });

  it("names the project FI_PROJECT_NAME when it is set", async () => {
    recorder = await recordingServer();
    setKeys(recorder.baseUrl);
    process.env.FI_PROJECT_NAME = "support-prod";
    const { model, desk } = orderDesk();
    await runAgent(desk, "Where is order A-1042?", { providers: [model] });
    await closeFutureAgiTracing();
    expect(decode(recorder.requests[0]!.body).resource.project_name).toBe("support-prod");
  });

  it("sends no prompt, answer or tool payload with OMEGA_FI_CAPTURE_CONTENT=false, and keeps the token counts", async () => {
    recorder = await recordingServer();
    setKeys(recorder.baseUrl);
    process.env.OMEGA_FI_CAPTURE_CONTENT = "false";
    const { model, desk } = orderDesk();
    await runAgent(desk, "Where is order A-1042?", { providers: [model] });
    await closeFutureAgiTracing();
    const body = recorder.requests[0]!.body;
    expect(body).not.toContain("Where is order");
    expect(body).not.toContain("has shipped");
    expect(body).not.toContain("input.value");
    expect(body).not.toContain("llm.input_messages");
    const llm = decode(body).spans.find((span) => span.attributes["fi.span.kind"] === "LLM");
    expect(llm?.attributes["llm.token_count.prompt"]).toBe("40");
  });

  it("finishes the run normally when the platform answers 500, and counts the dropped trace", async () => {
    recorder = await recordingServer(500);
    setKeys(recorder.baseUrl);
    const { model, desk } = orderDesk();
    const result = await runAgent(desk, "Where is order A-1042?", { providers: [model] });
    expect(result.content).toBe("Order A-1042 has shipped.");
    const sink = resolveFutureAgiTraceSink();
    await sink?.flush();
    expect(sink?.stats().dropped.post_failed).toBeGreaterThan(0);
    expect(recorder.requests).toHaveLength(3);
  });
});

describe("flush on process exit", () => {
  it("delivers the trace of a script that ends without flushing", async () => {
    recorder = await recordingServer();
    const here = path.dirname(fileURLToPath(import.meta.url));
    const script = [
      `import { runAgent } from ${JSON.stringify(path.join(here, "framework.ts"))};`,
      "const model = { id: 'acme:desk-1', supports: ['text'], async generate() { return { content: 'done' }; } };",
      "await runAgent({ id: 'exit-desk', name: 'Exit desk', instructions: 'Answer.', model: model.id }, 'hello', { providers: [model] });"
    ].join("\n");
    const env: NodeJS.ProcessEnv = { ...process.env, FI_API_KEY: "test-fi-api-key", FI_SECRET_KEY: "test-fi-secret-key", FI_BASE_URL: recorder.baseUrl };
    const code = await new Promise<number | null>((resolve, reject) => {
      const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], { env, stdio: "ignore" });
      child.on("error", reject);
      child.on("exit", resolve);
    });
    expect(code).toBe(0);
    expect(recorder.requests).toHaveLength(1);
    expect(decode(recorder.requests[0]!.body).resource.project_name).toBe("Exit desk");
  }, 60_000);
});
