import { afterEach, describe, expect, it, vi } from "vitest";
import { modelRouter } from "./framework.js";
import { createProviderFromModel, ProviderRegistry } from "./models.js";
import { createProviderFailover } from "./harness-os/device/failover.js";
import { createRetryingModelProvider } from "./model-retry.js";
import { withToolChoiceNoneRecovery } from "./tool-choice-none-recovery.js";
import { createOneKeyGatewayReplayScope, isOneKeyReplayForbidden, oneKeyGatewayEvidenceOf } from "./one-key-gateway-evidence.js";
import { modelRequestDispatchState } from "./model-provider-http-error.js";
import { oneKeyGatewayRoute, resetOneKeyCatalogueCacheForTests } from "./one-key-gateway.js";
import { resetKnownSecretValuesSourcesForTests } from "./provider-secret-mask.js";
import { OmegaRuntime } from "./runtime.js";
import { ToolRegistry, defineTool } from "./tools.js";
import { InMemoryTraceSink } from "./tracing.js";
import type { ModelProvider, ModelRequest, ModelStreamEvent } from "./types.js";

// All imported APIs exist at BASE; no new-helper import masks the behavioral RED.
// No network or credentials: the transport, key and documents are synthetic.
const ROOT = "https://fix4h-capability.example.invalid/v1";
const SPEC = "futureagi:openai/gpt-4o-mini";
const REFUSAL = "Tool choice is none, but model called a tool";
const CONTEXT = "This model's maximum context length is 4096 tokens.";
const SHAPES = ["no-code", "empty-code"] as const;
type Shape = typeof SHAPES[number];
const env = () => ({ AGENTCC_API_KEY: ["sk", "agentcc", "fix4h-public-fixture"].join("-"), AGENTCC_BASE_URL: ROOT });
const headers = (dispatched = "false") => ({ "x-agentcc-dispatched": dispatched });
function refusal(shape: Shape, message: string): Response {
  return Response.json({ error: { message, ...(shape === "empty-code" ? { code: "" } : {}) } }, { status: 400, headers: headers() });
}
function success(streamed: boolean): Response {
  return streamed
    ? new Response('data: {"choices":[{"delta":{"content":"done"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', { headers: { ...headers(), "content-type": "text/event-stream" } })
    : Response.json({ choices: [{ message: { role: "assistant", content: "done" }, finish_reason: "stop" }] }, { headers: headers() });
}
function request(): ModelRequest {
  return { agent: { name: "fix4h", instructions: "", model: SPEC }, messages: [{ role: "user", content: "synthetic request" }],
    modalities: ["text"], tools: [{ name: "synthetic_lookup", description: "Synthetic tool.", inputSchema: { type: "object", properties: {} } }],
    toolChoice: "none", signal: new AbortController().signal };
}
function physical(fetch: typeof globalThis.fetch): ModelProvider {
  return createProviderFromModel(SPEC, { env: env(), fetch, retry: false, timeoutMs: 0 });
}
function backup(id: string) {
  return { id, supports: ["text"] as const, billing: "paid" as const,
    generate: vi.fn<ModelProvider["generate"]>().mockResolvedValue({ content: "paid backup" }) };
}
async function caught(work: () => Promise<unknown>): Promise<unknown> {
  try { await work(); return undefined; } catch (error) { return error; }
}
async function invoke(provider: ModelProvider, streamed: boolean): Promise<void> {
  if (!streamed) { await provider.generate(request()); return; }
  if (provider.stream === undefined) throw new Error("Fixture requires a streaming provider.");
  for await (const _event of provider.stream(request())) { /* consume the actual wrapper */ }
}
function carrier(inner: ModelProvider, kind: "cause" | "aggregate"): ModelProvider {
  const wrap = (error: unknown) => kind === "cause" ? new Error("synthetic carrier", { cause: error }) : new AggregateError([error]);
  return { id: "fix4h-" + kind, supports: ["text"],
    async generate(input) { try { return await inner.generate(input); } catch (error) { throw wrap(error); } },
    async *stream(input): AsyncIterable<ModelStreamEvent> { try { yield* inner.stream!(input); } catch (error) { throw wrap(error); } }
  };
}
function assertTerminal(error: unknown): void {
  expect(error).toBeDefined();
  expect(isOneKeyReplayForbidden(error)).toBe(true);
  expect(modelRequestDispatchState(error, true)).toBe(false);
}
afterEach(() => { vi.restoreAllMocks(); resetOneKeyCatalogueCacheForTests(); resetKnownSecretValuesSourcesForTests(); });

describe("FIX4h generic false complete-400 is terminal to every automatic consumer", () => {
  for (const shape of SHAPES) for (const mode of ["generate", "buffered", "live", "nonstreaming-primary"] as const) {
    for (const layer of ["plain", "cause", "aggregate", "failover"] as const) {
      it(`router/${shape}/${mode}/${layer}: no paid backup`, async () => {
        const transport = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => refusal(shape, "synthetic validation refusal"));
        const leaf = physical(transport);
        const innerPaid = backup("fix4h-inner-paid");
        const outerPaid = backup("fix4h-outer-paid");
        const hard = vi.fn(() => true);
        const layered = layer === "plain" ? leaf : layer === "failover"
          ? createProviderFailover({ providers: [leaf, innerPaid], isHardFailure: hard }) : carrier(leaf, layer);
        const primary: ModelProvider = mode === "nonstreaming-primary"
          ? { id: layered.id, supports: ["text"], generate: (input) => layered.generate(input) } : layered;
        const router = modelRouter({ id: "fix4h-router", providers: [primary, outerPaid], fallbackOnError: true, streamLive: mode === "live" });
        const error = await caught(() => invoke(router, mode !== "generate"));
        expect(transport).toHaveBeenCalledTimes(1);
        expect(innerPaid.generate).not.toHaveBeenCalled();
        expect(outerPaid.generate).not.toHaveBeenCalled();
        expect(hard).not.toHaveBeenCalled();
        assertTerminal(error);
      });
    }
  }
  for (const shape of SHAPES) for (const streamed of [false, true]) {
    it(`tool-choice/${shape}/${streamed}: refusal prose does not authorize a recovery send`, async () => {
      const choices: unknown[] = [];
      const transport = vi.fn<typeof globalThis.fetch>().mockImplementation(async (_input, init) => {
        choices.push((JSON.parse(String(init?.body)) as { tool_choice?: unknown }).tool_choice);
        return choices.length === 1 ? refusal(shape, REFUSAL) : success(streamed);
      });
      // Explicit wrapper pins the shared gate even if a caller composes recovery manually.
      // The normal one-key factory already bypasses the vendor recovery wrapper.
      const wrapped = withToolChoiceNoneRecovery(physical(transport));
      const error = await caught(() => invoke(wrapped, streamed));
      expect(transport).toHaveBeenCalledTimes(1);
      expect(choices).toEqual(["none"]);
      assertTerminal(error);
    });
    for (const consumer of ["retry", "failover"] as const) {
      it(`${consumer}/${shape}/${streamed}: permissive hooks cannot consume the refit capability`, async () => {
        const transport = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => refusal(shape, CONTEXT));
        const leaf = physical(transport), paid = backup("fix4h-hook-paid");
        const hard = vi.fn(() => true), transient = vi.fn(() => true), replay = vi.fn(() => true);
        const sleep = vi.fn(async () => {});
        const wrapped = consumer === "failover" ? createProviderFailover({ providers: [leaf, paid], isHardFailure: hard })
          : createRetryingModelProvider(leaf, { maxRetries: 1, baseDelayMs: 0, sleep, isTransient: transient, isAdditionalReplaySafe: replay });
        const error = await caught(() => invoke(wrapped, streamed));
        expect(transport).toHaveBeenCalledTimes(1);
        expect(paid.generate).not.toHaveBeenCalled();
        expect(hard).not.toHaveBeenCalled();
        expect(transient).not.toHaveBeenCalled();
        expect(replay).not.toHaveBeenCalled();
        expect(sleep).not.toHaveBeenCalled();
        assertTerminal(error);
      });
    }
  }
});

describe("FIX4h runtime alone consumes the context-refit capability", () => {
  for (const shape of SHAPES) for (const streamed of [false, true]) {
    it(`${shape}/${streamed}: trim once and resend the corrected request, never the router backup`, async () => {
      let sends = 0;
      const transport = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => ++sends === 1 ? refusal(shape, CONTEXT) : success(streamed));
      const paid = backup("fix4h-refit-paid");
      const routed = modelRouter({ id: "fix4h-refit-router", providers: [physical(transport), paid], fallbackOnError: true, streamLive: streamed });
      let invocations = 0;
      const warmup = () => ++invocations <= 3 ? { content: "", toolCalls: [{ id: `doc-${invocations}`, name: "read_fixture", arguments: {} }] } : undefined;
      const provider: ModelProvider = { id: "fix4h-refit", supports: ["text"],
        async generate(input) { return warmup() ?? await routed.generate(input); },
        ...(streamed ? { async *stream(input: ModelRequest): AsyncIterable<ModelStreamEvent> {
          const response = warmup();
          if (response !== undefined) yield { kind: "model.stream.completed", response };
          else yield* routed.stream!(input);
        } } : {}) };
      const trace = new InMemoryTraceSink();
      const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider), trace, maxTurns: 8,
        streaming: streamed ? "auto" : "off", tools: new ToolRegistry().register(defineTool({ name: "read_fixture",
          description: "Read a public in-memory document.", inputSchema: { type: "object", properties: {}, additionalProperties: false },
          execute: async () => "public clause ".repeat(600) })) });
      let content: string | undefined;
      const error = await caught(async () => { content = (await runtime.run({ name: "fix4h", instructions: "Read three documents and finish.",
        model: provider.id, tools: ["read_fixture"] }, { input: "Read the documents." })).content; });
      expect(transport).toHaveBeenCalledTimes(2);
      expect(invocations).toBe(5);
      expect(paid.generate).not.toHaveBeenCalled();
      expect(error).toBeUndefined();
      expect(content).toBe("done");
      expect(trace.events.filter((event) => event.kind === "model.context_overflow.trimmed" && event.data.trigger === "provider_rejection")).toHaveLength(1);
    });
  }
  for (const dispatch of ["true", "unknown"]) for (const order of ["strict-first", "strict-last"] as const) {
    it(`${dispatch}/${order}: scope binding cannot let a refittable error erase another terminal attempt`, async () => {
      const route = oneKeyGatewayRoute(SPEC, { env: env() }, () => undefined);
      if (route === undefined) throw new Error("Synthetic managed route missing.");
      const transport = vi.fn<typeof globalThis.fetch>().mockImplementation(async (input) => String(input).includes("strict")
        ? Response.json({ public: "completed" }, { headers: headers(dispatch) }) : refusal("no-code", CONTEXT));
      const fetch = route.fetch(transport, false);
      const scope = createOneKeyGatewayReplayScope();
      const strict = async () => { const response = await fetch(ROOT + "/chat/completions?strict=1", { method: "POST", body: "{}" }); await response.text(); };
      const error = await caught(() => scope.run(async () => {
        if (order === "strict-first") await strict();
        const refittable = await caught(() => fetch(ROOT + "/chat/completions", { method: "POST", body: "{}" }));
        if (order === "strict-last") await strict();
        expect(isOneKeyReplayForbidden(refittable, "context-refit")).toBe(true);
        throw scope.failure(refittable);
      }));
      expect(transport).toHaveBeenCalledTimes(2);
      expect(isOneKeyReplayForbidden(error)).toBe(true);
      expect(isOneKeyReplayForbidden(error, "context-refit")).toBe(true);
      expect(oneKeyGatewayEvidenceOf(error)?.dispatched).toBe(dispatch === "true" ? true : "unknown");
    });
  }
});
