import { describe, expect, it, vi } from "vitest";
import {
  AnthropicMessagesProvider, ChatCompletionsCompatibleProvider, StructuredResponsesProvider,
  ProviderRegistry, createProviderFromModel
} from "./models.js";
import { ModelProviderHttpError } from "./model-provider-http-error.js";
import { modelStreamEventToJson, streamModelResponse } from "./streaming.js";
import { OmegaRuntime } from "./runtime.js";
import { InMemoryTraceSink } from "./tracing.js";
import type { ModelProvider, ModelRequest, ModelStreamEvent } from "./types.js";

// Only synthetic routing labels and injected transports; no new imports from the missing-on-BASE helper.
type CacheRequest = ModelRequest & { promptCache?: { key?: string; breakpoints?: readonly ("system" | "tools" | "lastMessage")[] } };
type Wire = "chat" | "responses";
const label = "pc-private-route-fixture";
function request(key = label): CacheRequest {
  return {
    agent: { id: "pc", name: "Cache fixture", instructions: "Reply.", model: "pc" },
    messages: [{ role: "user", content: "hello" }], tools: [], modalities: ["text"], promptCache: { key }
  };
}
function provider(wire: Wire, fetch: typeof globalThis.fetch): ModelProvider {
  const options = { id: "pc", model: "fixture", baseUrl: "https://pc.example.invalid", fetch, timeoutMs: 0 };
  return wire === "chat" ? new ChatCompletionsCompatibleProvider(options) : new StructuredResponsesProvider(options);
}
function httpFailure(key: string): Response {
  return Response.json({ error: { message: `Rejected route ${key}`, status_code: 429 } }, {
    status: 429, headers: { "retry-after-ms": "23", "x-amzn-errortype": "FixtureFailure" }
  });
}
function sseFailure(wire: Wire, key: string): Response {
  const error = { message: `Rejected route ${key}`, status_code: 429 };
  const event = wire === "chat" ? { error } : { type: "response.failed", response: { status: "failed", error } };
  return new Response(`data: ${JSON.stringify(event)}\n\n`, { headers: { "content-type": "text/event-stream" } });
}
async function caught(action: () => Promise<unknown>): Promise<unknown> {
  try { await action(); } catch (error) { return error; }
  return undefined;
}
async function invoke(p: ModelProvider, input: ModelRequest, stream: boolean): Promise<void> {
  if (stream) { for await (const _event of p.stream!(input)) { /* drain */ } }
  else await p.generate(input);
}
async function observe(p: ModelProvider, input: ModelRequest) {
  const events: ModelStreamEvent[] = [];
  const error = await caught(async () => {
    for await (const event of streamModelResponse(p, input)) events.push(event);
  });
  return { events, trace: events.map(modelStreamEventToJson), error };
}
function expectNoKey(value: unknown, key: string): void {
  const error = value instanceof Error ? { ...value, message: value.message, stack: value.stack } : value;
  const serialized = JSON.stringify(error);
  expect(serialized).toBeDefined();
  expect(serialized).not.toContain(key);
  expect(serialized).not.toContain(JSON.stringify(key).slice(1, -1));
  if (value instanceof Error) {
    expect(value.message).not.toContain(key);
    expect(value.stack).not.toContain(key);
  }
}

for (const stream of [false, true]) {
  describe(`PC-2 Anthropic ${stream ? "stream" : "generate"}`, () => {
    const invalid: readonly [string, unknown][] = [
      ["string", "not-system"], ["unknown member", ["unsupported"]],
      ["mixed types", ["system", 7]], ["null", null],
      ["explicit undefined", undefined], ["sparse array", Array(1)]
    ];
    for (const [name, breakpoints] of invalid) {
      it(`rejects ${name} before auth or network with a value-free error`, async () => {
        const token = vi.fn(() => "fixture");
        const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json({ content: [] }));
        const p = new AnthropicMessagesProvider({
          id: "pc", model: "fixture", token, authMode: "apiKey", fetch, promptCaching: true
        });
        const input = { ...request(), promptCache: { breakpoints } } as unknown as ModelRequest;
        const error = await caught(() => invoke(p, input, stream));
        expect(error).toBeInstanceOf(Error);
        expect((error as Error).message).toBe("promptCache.breakpoints must be an array of system, tools or lastMessage.");
        expect(token).not.toHaveBeenCalled();
        expect(fetch).not.toHaveBeenCalled();
      });
    }
  });
}

for (const wire of ["chat", "responses"] as const) {
  describe(`PC-1 ${wire}`, () => {
    for (const stream of [false, true]) {
      for (const [name, key] of [["plain", label], ["short", "q7"], ["escaped", 'pc/"\\route']] as const) {
        it(`${stream ? "stream" : "generate"} HTTP ${name} echo is masked without losing classifiers`, async () => {
          const p = provider(wire, async () => httpFailure(key));
          const error = await caught(() => invoke(p, request(key), stream));
          expect(error).toBeInstanceOf(ModelProviderHttpError);
          expect(error).toMatchObject({ status: 429, retryAfterMs: 23, refused: true, errorType: "FixtureFailure" });
          expectNoKey(error, key);
          expect((error as Error).message).toContain("Rejected route");
          expect((error as Error).message).toContain("[redacted]");
        });
      }
    }

    for (const transport of ["JSON", "SSE"] as const) {
      it(`PCRT-01 malformed ${transport} masks parser errors, failure events and trace summaries`, async () => {
        const key = "q7";
        const p = provider(wire, async () => new Response(transport === "JSON" ? `'${key}'` : `data: '${key}'\n\n`, {
          headers: { "content-type": transport === "JSON" ? "application/json" : "text/event-stream" }
        }));
        const error = await caught(() => invoke(p, request(key), transport === "SSE"));
        expect(error).toBeInstanceOf(SyntaxError);
        expect(error).not.toHaveProperty("cause");
        expectNoKey(error, key);
        // Exercise generate through the stream wrapper's fallback as well as native SSE.
        if (transport === "JSON") Object.defineProperty(p, "stream", { value: undefined });
        const result = await observe(p, request(key));
        expect(result.error).toBeInstanceOf(SyntaxError);
        expect(result.error).not.toHaveProperty("cause");
        expect(result.events.some((event) => event.kind === "model.stream.failed")).toBe(true);
        expectNoKey(result.error, key);
        expectNoKey(result.events, key);
        expectNoKey(result.trace, key);
      });
    }

    it("SSE echoes are absent from raw events, failure events and serialized trace summaries", async () => {
      const result = await observe(provider(wire, async () => sseFailure(wire, label)), request());
      expect(result.error).toBeInstanceOf(Error);
      expect(result.events.some((event) => event.kind === "model.stream.failed")).toBe(true);
      expectNoKey(result.events, label);
      expectNoKey(result.trace, label);
      expectNoKey(result.error, label);
      if (wire === "chat") expect(result.error).toMatchObject({ status: 429, refused: true });
    });

    it("HTTP failures are masked before streamModelResponse yields its failure notice", async () => {
      const result = await observe(provider(wire, async () => httpFailure(label)), request());
      expect(result.events.map((event) => event.kind)).toEqual(["model.stream.started", "model.stream.failed"]);
      expect(result.events.at(-1)?.metadata).toMatchObject({ providerId: "pc" });
      expectNoKey(result.events, label);
      expectNoKey(result.trace, label);
      expectNoKey(result.error, label);
    });

    it("JSON failure diagnostics are masked before returning a raw response", async () => {
      const p = provider(wire, async () => Response.json({ status: "failed", error: { message: label }, retained: label }));
      const result = await p.generate(request());
      expectNoKey(result, label);
      expect(result.raw).toMatchObject({ status: "failed" });
    });

    for (const transport of ["JSON", "SSE"] as const) {
      it(`PCRT-01 malformed ${transport} stays out of runtime traces and callbacks`, async () => {
        const key = "q7";
        const p = provider(wire, async () => new Response(transport === "JSON" ? `'${key}'` : `data: '${key}'\n\n`, {
          headers: { "content-type": transport === "JSON" ? "application/json" : "text/event-stream" }
        }));
        if (transport === "JSON") Object.defineProperty(p, "stream", { value: undefined });
        const trace = new InMemoryTraceSink();
        const events: ModelStreamEvent[] = [];
        const runtime = new OmegaRuntime({
          providers: new ProviderRegistry().register(p), trace,
          middleware: [{ name: "request-cache", beforeModel(input) { return { ...input, promptCache: { key } } as CacheRequest; } }]
        });
        const error = await caught(() => runtime.run(request().agent, { input: "hello" }, {
          onModelStreamEvent(event) { events.push(event); }
        }));
        expect(error).toBeInstanceOf(Error);
        expect(events.some((event) => event.kind === "model.stream.failed")).toBe(true);
        // A generated (non-streaming) call records no model.stream.failed in the trace (runtime.ts, refused-call path).
        if (transport === "SSE") expect(trace.events.some((event) => event.kind === "model.stream.failed")).toBe(true);
        expectNoKey(error, key);
        expectNoKey(events, key);
        expectNoKey(trace.events, key);
      });
    }

    for (const transport of ["HTTP", "SSE"] as const) {
      it(`${transport} echo does not enter actual runtime traces or callbacks`, async () => {
        const p = provider(wire, async () => transport === "HTTP" ? httpFailure(label) : sseFailure(wire, label));
        const trace = new InMemoryTraceSink();
        const events: ModelStreamEvent[] = [];
        const runtime = new OmegaRuntime({
          providers: new ProviderRegistry().register(p), trace,
          middleware: [{ name: "request-cache", beforeModel(input) { return { ...input, promptCache: { key: label } } as CacheRequest; } }]
        });
        const error = await caught(() => runtime.run(request().agent, { input: "hello" }, {
          onModelStreamEvent(event) { events.push(event); }
        }));
        expect(error).toBeInstanceOf(Error);
        expect(events.some((event) => event.kind === "model.stream.failed")).toBe(true);
        expect(trace.events.some((event) => event.kind === "model.stream.failed")).toBe(true);
        expectNoKey(events, label);
        expectNoKey(trace.events, label);
        expectNoKey(error, label);
      });
    }

    it("captures the cache key before dispatch instead of reading a mutated request on failure", async () => {
      const cache = { key: label };
      const input = { ...request(), promptCache: cache };
      const p = provider(wire, async () => {
        cache.key = "changed-after-dispatch";
        return httpFailure(label);
      });
      const error = await caught(() => p.generate(input));
      expect(error).toBeInstanceOf(ModelProviderHttpError);
      expectNoKey(error, label);
    });

    it("does not carry a prior request's mask into an unrelated failure", async () => {
      const p = provider(wire, async () => httpFailure(label));
      expectNoKey(await caught(() => p.generate(request())), label);
      const second = await caught(() => p.generate(request("different-route-fixture")));
      expect((second as Error).message).toContain(label);
    });

    it("successful genuine content is not redacted", async () => {
      const p = provider(wire, async () => Response.json(wire === "chat"
        ? { choices: [{ message: { content: label } }] }
        : { status: "completed", output_text: label, output: [] }));
      expect((await p.generate(request())).content).toBe(label);
    });
  });
}

for (const transport of ["JSON", "SSE"] as const) {
  it(`PCRT-01 gateway malformed ${transport} retains evidence without the cache key or cause`, async () => {
    const key = "q7";
    const p = createProviderFromModel("futureagi:openai/gpt-4o-mini", {
      env: { AGENTCC_API_KEY: "sk-agentcc-" + "x".repeat(32), AGENTCC_BASE_URL: "https://pc.example.invalid/v1" }, retry: false,
      fetch: async () => new Response(transport === "JSON" ? `'${key}'` : `data: '${key}'\n\n`, {
        headers: {
          "content-type": transport === "JSON" ? "application/json" : "text/event-stream",
          "x-agentcc-dispatched": "true", "x-agentcc-request-id": "pc-fixture-request"
        }
      })
    });
    // Gateway generate also drains SSE without a second dispatch.
    const error = await caught(() => p.generate(request(key)));
    expect(error).toBeInstanceOf(SyntaxError);
    expect(error).toMatchObject({ gatewayEvidence: { dispatched: true, requestId: "pc-fixture-request" } });
    expect(error).not.toHaveProperty("cause");
    expectNoKey(error, key);
    if (transport === "SSE") {
      const result = await observe(p, request(key));
      expect(result.events.at(-1)?.gatewayEvidence).toMatchObject({ dispatched: true, requestId: "pc-fixture-request" });
      expectNoKey(result.error, key);
      expectNoKey(result.events, key);
      expectNoKey(result.trace, key);
    }
  });
}

for (const transport of ["HTTP", "SSE"] as const) {
  it(`PC-1 gateway ${transport} preserves dispatch metadata and typed status`, async () => {
    const p = createProviderFromModel("futureagi:openai/gpt-4o-mini", {
      // A synthetic key in the gateway's own format (the one-key gateway refuses keys without the sk-agentcc- prefix).
      env: { AGENTCC_API_KEY: "sk-agentcc-" + "x".repeat(32), AGENTCC_BASE_URL: "https://pc.example.invalid/v1" }, retry: false,
      fetch: async () => {
        const response = transport === "HTTP" ? httpFailure(label) : sseFailure("chat", label);
        response.headers.set("x-agentcc-dispatched", "true");
        response.headers.set("x-agentcc-request-id", "pc-fixture-request");
        return response;
      }
    });
    const result = await observe(p, request());
    expect(result.error).toBeInstanceOf(ModelProviderHttpError);
    // An HTTP failure also carries typed dispatch metadata; a gateway SSE failure carries it in gatewayEvidence only.
    expect(result.error).toMatchObject({
      status: 429, gatewayEvidence: { dispatched: true, requestId: "pc-fixture-request" },
      ...(transport === "HTTP" ? { metadata: { dispatched: true } } : {})
    });
    expect(result.events.at(-1)?.gatewayEvidence).toMatchObject({ dispatched: true, requestId: "pc-fixture-request" });
    expectNoKey(result.error, label);
    expectNoKey(result.events, label);
  });
}
