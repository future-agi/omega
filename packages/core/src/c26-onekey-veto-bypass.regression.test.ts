import { afterEach, describe, expect, it, vi } from "vitest";
import { modelRouter } from "./framework.js";
import { createProviderFromModel, ProviderRegistry, withModelProviderOperationDeadline } from "./models.js";
import { createRetryingModelProvider, type ModelRetryOptions } from "./model-retry.js";
import { modelRequestDispatchState } from "./model-provider-http-error.js";
import { isOneKeyReplayForbidden, oneKeyGatewayEvidenceOf } from "./one-key-gateway-evidence.js";
import { resetOneKeyCatalogueCacheForTests } from "./one-key-gateway.js";
import { resetKnownSecretValuesSourcesForTests } from "./provider-secret-mask.js";
import { OmegaRuntime } from "./runtime.js";
import { ToolRegistry, defineTool } from "./tools.js";
import { InMemoryTraceSink } from "./tracing.js";
import type { ModelProvider, ModelRequest, ModelResponse, ModelStreamEvent } from "./types.js";

// Synthetic, runtime-assembled values only; every HTTP operation uses an injected fetch.
// All imports exist at the RED base. The RED and GREEN populations are identical.
const KEY = ["sk", "agentcc", "c26-veto-public-fixture"].join("-");
const SPEC = "futureagi:openai/gpt-4o-mini";
const DIRECT = "openai:gpt-4o-mini";
const ROOT = "https://c26-veto.example.invalid/v1";
const PATHS = ["generate", "buffered", "live", "nonstream"] as const;
type Path = (typeof PATHS)[number];
const request = (): ModelRequest => ({
  agent: { name: "veto", instructions: "", model: "veto-router" },
  messages: [{ role: "user", content: "hello" }], tools: [], modalities: ["text"], maxOutputTokens: 16
});
const headers = (dispatch: string | undefined): Record<string, string> =>
  dispatch === undefined ? {} : { "x-agentcc-dispatched": dispatch };
function build(fetch: typeof globalThis.fetch, direct = false, retry: false | ModelRetryOptions = false): ModelProvider {
  return createProviderFromModel(direct ? DIRECT : SPEC, {
    env: direct ? { OPENAI_API_KEY: ["public", "veto", "direct", "fixture"].join("-") }
      : { AGENTCC_API_KEY: KEY, AGENTCC_BASE_URL: ROOT },
    fetch, retry, timeoutMs: 0
  });
}
function nonstream(provider: ModelProvider): ModelProvider {
  return {
    id: provider.id, supports: provider.supports,
    ...(provider.billingSource !== undefined ? { billingSource: provider.billingSource } : {}),
    generate: (input) => provider.generate(input)
  };
}
function backup() {
  // Deliberately ignores input.signal: the router, not the backup, must veto cancellation.
  return { id: "paid-backup", supports: ["text"] as const,
    generate: vi.fn<ModelProvider["generate"]>().mockResolvedValue({ content: "backup" }) };
}
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}
async function caught(work: () => Promise<unknown>): Promise<unknown> {
  try { await work(); return undefined; } catch (error) { return error; }
}
async function invoke(provider: ModelProvider, path: Path, input = request(), events: ModelStreamEvent[] = []): Promise<void> {
  if (path === "generate") { await provider.generate(input); return; }
  for await (const event of provider.stream!(input)) events.push(event);
}
function inFlight(): Response {
  return new Response(JSON.stringify({ error: {
    code: "managed_credits_insufficient", message: "public fixture refusal",
    metadata: { limit_source: "agentcc_in_flight", remedy_hint: "retry" }
  } }), { status: 402, headers: { ...headers("false"), "retry-after": "0" } });
}
function retryHooks() {
  return { maxRetries: 1, baseDelayMs: 0, maxDelayMs: 0,
    sleep: vi.fn<(ms: number) => Promise<void>>().mockResolvedValue(undefined),
    isTransient: vi.fn(() => true), isAdditionalReplaySafe: vi.fn(() => true),
    onRetry: vi.fn<NonNullable<ModelRetryOptions["onRetry"]>>() } satisfies ModelRetryOptions;
}
afterEach(() => {
  vi.useRealTimers(); vi.restoreAllMocks();
  resetOneKeyCatalogueCacheForTests(); resetKnownSecretValuesSourcesForTests();
});

describe("c2.6 router cancellation and replacement-error authority", () => {
  for (const path of ["buffered", "live"] as const) for (const phase of ["preheaders", "headers", "resend"] as const) {
    for (const dispatch of ["true", undefined]) for (const fallbackOnError of [true, false]) {
      it(`${path} abort ${phase} ${dispatch ?? "unknown"} fallback=${fallbackOnError}: no second paid route`, async () => {
        const entered = deferred();
        const controller = new AbortController();
        const reason = Object.freeze(new Error("public fixture cancellation"));
        let body: ReadableStreamDefaultController<Uint8Array> | undefined;
        let sends = 0;
        const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async (_input, init) => {
          sends += 1;
          if (phase === "resend" && sends === 1) return inFlight();
          if (phase === "headers") return new Response(new ReadableStream<Uint8Array>({ start(value) { body = value; } }), { headers: headers(dispatch) });
          entered.resolve();
          return await new Promise<Response>((_resolve, reject) => {
            const signal = init?.signal;
            if (signal?.aborted === true) reject(signal.reason);
            else signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
          });
        });
        const primary = build(fetch, false, phase === "resend" ? retryHooks() : false);
        const observed: ModelProvider = { ...nonstream(primary), async *stream(input) {
          for await (const event of primary.stream!(input)) {
            if (event.gatewayEvidence !== undefined) entered.resolve();
            yield event;
          }
        } };
        const other = backup();
        const router = modelRouter({ providers: [observed, other], fallbackOnError, streamLive: path === "live" });
        const events: ModelStreamEvent[] = [];
        const pending = caught(() => invoke(router, path, { ...request(), signal: controller.signal }, events));
        await entered.promise;
        controller.abort(reason);
        const error = await pending;
        // Release even an uncooperative body only AFTER observing the router's terminal result.
        try { body?.error(new Error("public fixture cleanup")); } catch { /* already canceled */ }
        expect(error).toBeDefined();
        expect(other.generate).not.toHaveBeenCalled();
        expect(fetch).toHaveBeenCalledTimes(phase === "resend" ? 2 : 1);
        expect(events.some((event) => event.kind === "model.stream.retracted")).toBe(false);
        expect(Object.hasOwn(reason, "gatewayEvidence")).toBe(false);
        expect(oneKeyGatewayEvidenceOf(reason)).toBeUndefined();
      });
    }
  }

  for (const path of PATHS) for (const phase of ["preheaders", "body", "error-body", "resend"] as const) {
    for (const dispatch of ["true", undefined]) for (const direct of [false, true]) {
      it(`${path} operation deadline ${phase} ${dispatch ?? "unknown"} direct=${direct}`, async () => {
        vi.useFakeTimers();
        const entered = deferred();
        let body: ReadableStreamDefaultController<Uint8Array> | undefined;
        let sends = 0;
        const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async (_input, init) => {
          sends += 1;
          // Direct controls have no internal resend protocol.
          if (phase === "resend" && !direct && sends === 1) return inFlight();
          entered.resolve();
          if (phase === "preheaders" || phase === "resend") {
            return await new Promise<Response>((_resolve, reject) => {
              const signal = init?.signal;
              if (signal?.aborted === true) reject(signal.reason);
              else signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
            });
          }
          return new Response(new ReadableStream<Uint8Array>({ start(value) { body = value; } }), {
            status: phase === "error-body" ? 503 : 200, headers: headers(dispatch)
          });
        });
        const primary = build(fetch, direct, phase === "resend" && !direct ? retryHooks() : false);
        const wrapped = withModelProviderOperationDeadline(path === "nonstream" ? nonstream(primary) : primary, 10);
        const other = backup();
        const router = modelRouter({ providers: [wrapped, other], streamLive: path === "live" });
        const events: ModelStreamEvent[] = [];
        const pending = caught(() => invoke(router, path, request(), events));
        await entered.promise;
        await vi.advanceTimersByTimeAsync(11);
        const error = await pending;
        try { body?.error(new Error("public fixture cleanup")); } catch { /* already canceled */ }
        await Promise.resolve();
        expect(other.generate).toHaveBeenCalledTimes(direct ? 1 : 0);
        expect(fetch).toHaveBeenCalledTimes(phase === "resend" && !direct ? 2 : 1);
        if (direct) expect(error).toBeUndefined();
        else {
          expect(error).toBeDefined();
          expect(events.some((event) => event.kind === "model.stream.retracted")).toBe(false);
          if (phase === "body" || phase === "error-body") {
            expect(modelRequestDispatchState(error, true)).toBe(dispatch === "true" ? true : "unknown");
            expect(isOneKeyReplayForbidden(error)).toBe(true);
          }
        }
      });
    }
  }

  for (const path of PATHS) it(`${path} already canceled: no primary or backup invocation`, async () => {
    const controller = new AbortController();
    const reason = new Error("public fixture pre-dispatch cancellation");
    controller.abort(reason);
    const primary = backup();
    const other = { ...backup(), id: "other-backup" };
    const router = modelRouter({ providers: [primary, other], streamLive: path === "live" });
    expect(await caught(() => invoke(router, path, { ...request(), signal: controller.signal }))).toBe(reason);
    expect(primary.generate).not.toHaveBeenCalled();
    expect(other.generate).not.toHaveBeenCalled();
  });

  for (const path of PATHS) for (const direct of [false, true]) {
    it(`${path} ordinary non-final false direct=${direct}: fallback remains available`, async () => {
      const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () =>
        new Response(JSON.stringify({ error: { message: "public fixture refusal" } }), { status: 503, headers: headers("false") }));
      const provider = build(fetch, direct);
      const other = backup();
      const router = modelRouter({ providers: [path === "nonstream" ? nonstream(provider) : provider, other], streamLive: path === "live" });
      expect(await caught(() => invoke(router, path))).toBeUndefined();
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(other.generate).toHaveBeenCalledTimes(1);
    });
  }
});

describe("c2.6 final-false router composition", () => {
  for (const path of PATHS) for (const fallbackOnError of [true, false]) {
    it(`${path} final false fallback=${fallbackOnError}: no third send under permissive outer hooks`, async () => {
      let calls = 0;
      const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () =>
        ++calls % 2 === 1 ? inFlight() : new Response(path === "generate" || path === "nonstream" ? "{" : "data: {\n\n", { headers: headers("false") }));
      const primary = build(fetch, false, retryHooks());
      const other = backup();
      const router = modelRouter({ providers: [path === "nonstream" ? nonstream(primary) : primary, other], fallbackOnError, streamLive: path === "live" });
      const retry = retryHooks();
      const error = await caught(() => invoke(createRetryingModelProvider(router, retry), path));
      expect(error).toBeDefined();
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(other.generate).not.toHaveBeenCalled();
      expect(retry.isAdditionalReplaySafe).not.toHaveBeenCalled();
      expect(retry.isTransient).not.toHaveBeenCalled();
      expect(retry.onRetry).not.toHaveBeenCalled();
      expect(modelRequestDispatchState(error, true)).toBe(false);
      expect(isOneKeyReplayForbidden(error)).toBe(true);
    });
  }
});

describe("c2.6 context-refit consumes gateway authority before diagnostic prose", () => {
  for (const streamed of [false, true]) for (const mode of ["true", "unknown", "false", "final-false", "direct"] as const) {
    it(`streamed=${streamed} ${mode}: actual trimmable tool history does not authorize paid replay`, async () => {
      let sends = 0;
      const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => {
        sends += 1;
        if (mode === "final-false" && sends === 1) return inFlight();
        if (sends === (mode === "final-false" ? 2 : 1)) {
          return new Response(JSON.stringify({ error: { message: "This model's maximum context length is 4096 tokens." } }), {
            status: 400, headers: headers(mode === "unknown" ? undefined : mode === "true" ? "true" : "false")
          });
        }
        if (mode === "direct") {
          // DIRECT (openai:*) is the OpenAI Responses API at <baseUrl>/responses, so it answers in that wire shape.
          return new Response(streamed
            ? 'data: {"type":"response.output_text.delta","delta":"done"}\n\ndata: {"type":"response.completed","response":{"status":"completed"}}\n\n'
            : JSON.stringify({ object: "response", status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "done" }] }] }),
          { headers: headers("false") });
        }
        return new Response(streamed
          ? 'data: {"choices":[{"delta":{"content":"done"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'
          : JSON.stringify({ choices: [{ message: { role: "assistant", content: "done" }, finish_reason: "stop" }] }),
        { headers: headers("false") });
      });
      const gateway = build(fetch, mode === "direct", mode === "final-false" ? retryHooks() : false);
      let invocations = 0;
      const warmup = (): ModelResponse | undefined => {
        const call = ++invocations;
        return call <= 3 ? { content: "", toolCalls: [{ id: `doc-${call}`, name: "read_fixture", arguments: {} }] } : undefined;
      };
      const provider: ModelProvider = {
        id: "context-veto-fixture", supports: ["text"],
        async generate(input) { return warmup() ?? await gateway.generate(input); },
        ...(streamed ? { async *stream(input: ModelRequest): AsyncIterable<ModelStreamEvent> {
          const response = warmup();
          if (response !== undefined) yield { kind: "model.stream.completed", response };
          else yield* gateway.stream!(input);
        } } : {})
      };
      const trace = new InMemoryTraceSink();
      const runtime = new OmegaRuntime({
        providers: new ProviderRegistry().register(provider), trace, maxTurns: 8, streaming: streamed ? "auto" : "off",
        tools: new ToolRegistry().register(defineTool({
          name: "read_fixture", description: "Read a public in-memory document.",
          inputSchema: { type: "object", properties: {}, additionalProperties: false },
          execute: async () => "public clause ".repeat(600)
        }))
      });
      let result: string | undefined;
      const error = await caught(async () => {
        result = (await runtime.run({ name: "context-veto", instructions: "Read three documents and finish.", model: provider.id, tools: ["read_fixture"] }, { input: "Read the documents." })).content;
      });
      const allowed = mode === "false" || mode === "direct";
      expect(fetch).toHaveBeenCalledTimes(mode === "final-false" ? 2 : allowed ? 2 : 1);
      expect(invocations).toBe(allowed ? 5 : 4);
      const trims = trace.events.filter((event) => event.kind === "model.context_overflow.trimmed" && event.data.trigger === "provider_rejection");
      expect(trims).toHaveLength(allowed ? 1 : 0);
      if (allowed) { expect(error).toBeUndefined(); expect(result).toBe("done"); }
      else { expect(error).toBeDefined(); expect(isOneKeyReplayForbidden(error)).toBe(true); }
    });
  }
});

it("a terminal invocation does not poison concurrent or later false-dispatch requests", async () => {
  const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async (_input, init) => {
    const wire = String(init?.body);
    const dispatched = wire.includes("terminal-request") ? "true" : "false";
    return new Response(JSON.stringify({ error: { message: "public fixture refusal" } }), { status: 503, headers: headers(dispatched) });
  });
  const primary = build(fetch);
  const other = backup();
  const router = modelRouter({ providers: [primary, other] });
  const terminal = { ...request(), messages: [{ role: "user" as const, content: "terminal-request" }] };
  const [blocked, allowed] = await Promise.all([
    caught(() => invoke(router, "generate", terminal)), caught(() => invoke(router, "generate"))
  ]);
  expect(isOneKeyReplayForbidden(blocked)).toBe(true);
  expect(allowed).toBeUndefined();
  expect(await caught(() => invoke(router, "generate"))).toBeUndefined();
  expect(fetch).toHaveBeenCalledTimes(3);
  expect(other.generate).toHaveBeenCalledTimes(2);
});
