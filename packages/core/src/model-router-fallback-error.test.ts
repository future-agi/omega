import { describe, expect, it, vi } from "vitest";
import * as framework from "./framework.js";
import { collectModelStream } from "./streaming.js";
import { ManagedAgentError } from "./harness-os/managed/errors.js";
import { ModelProviderHttpError } from "./model-provider-http-error.js";
import { ModelStreamInterruptedError } from "./model-stream-integrity.js";
import { ChatCompletionsCompatibleProvider } from "./models.js";
import { readOneKeyGatewayEvidence } from "./one-key-gateway-evidence.js";
import { OmegaSpendBudgetExceededError } from "./spend-budget.js";
import { OMEGA_MODEL_PROVIDER_PHYSICAL_MAP, type ModelProvider, type ModelRequest, type ModelStreamEvent, type StreamingModelProvider } from "./types.js";

type Mode = "generate" | "buffered-stream" | "live-stream" | "generated-stream";
type Fallback = (error: unknown, context: { readonly routeId: string; readonly attempt: number }) => boolean;
type Options = Omit<framework.OmegaModelRouterOptions, "fallbackOnError"> & { readonly fallbackOnError?: boolean | Fallback };

// BASE accepts only a boolean. This boundary keeps the new tests collectible at BASE;
// a function must fail by behavior, not a missing import or a compile-time option error.
function router(mode: Mode, options: Options): ModelProvider {
  const create = framework.modelRouter as unknown as (options: Options) => ModelProvider;
  return create({ ...options, id: "fallback-router", streamLive: mode === "live-stream" });
}

function classifier(): (error: unknown) => boolean {
  const helper = (framework as unknown as { isRetryableModelError?: (error: unknown) => boolean }).isRetryableModelError;
  expect(helper, "framework exports isRetryableModelError").toBeTypeOf("function");
  return helper!;
}

function request(): ModelRequest {
  return {
    agent: { name: "Fallback", instructions: "Answer.", model: "fallback-router" },
    messages: [{ role: "user", content: "hello" }],
    tools: [],
    modalities: ["text"]
  };
}

function route(id: string, mode: Mode, failure?: { readonly error: unknown }) {
  const seen: ModelRequest[] = [];
  const provider: StreamingModelProvider = {
    id,
    supports: ["text"],
    async generate(input) {
      seen.push(input);
      if (failure) throw failure.error;
      return { content: id };
    },
    async *stream(input) {
      seen.push(input);
      yield { kind: "model.stream.delta", content: failure ? "discard this draft" : id };
      if (failure) throw failure.error;
      yield { kind: "model.stream.completed", response: { content: id } };
    }
  };
  return {
    seen,
    provider: mode === "generated-stream" ? { id, supports: provider.supports, generate: provider.generate } : provider
  };
}

function call(provider: ModelProvider, mode: Mode, events: ModelStreamEvent[] = [], input = request()) {
  return mode === "generate" ? provider.generate(input) : collectModelStream(provider.stream!(input), {
    onEvent: (event) => { events.push(event); }
  });
}

function gatewayError(dispatched: "true" | "unknown" | "false") {
  const headers = new Headers(dispatched === "unknown" ? {} : { "x-agentcc-dispatched": dispatched });
  return new ModelProviderHttpError("provider unavailable", 503, undefined, undefined, undefined, readOneKeyGatewayEvidence(headers));
}

const modes = ["generate", "buffered-stream", "live-stream", "generated-stream"] as const;
describe.each(modes)("modelRouter per-error fallback (%s)", (mode) => {
  it("a false selector rethrows the original error and never tries the next route", async () => {
    const error = Object.freeze(new Error("not retryable"));
    const first = route("first", mode, { error });
    const backup = route("backup", mode);
    const fallbackOnError = vi.fn<Fallback>(() => false);

    await expect(call(router(mode, { providers: [first.provider, backup.provider], fallbackOnError }), mode)).rejects.toBe(error);
    expect(fallbackOnError).toHaveBeenCalledExactlyOnceWith(error, { routeId: "first", attempt: 1 });
    expect(first.seen).toHaveLength(1);
    expect(backup.seen).toHaveLength(0);
  });

  it("a throwing selector is a veto and cannot replace the provider error", async () => {
    const error = new Error("original provider error");
    const first = route("first", mode, { error });
    const backup = route("backup", mode);
    const fallbackOnError = vi.fn<Fallback>(() => { throw new Error("selector bug"); });

    await expect(call(router(mode, { providers: [first.provider, backup.provider], fallbackOnError }), mode)).rejects.toBe(error);
    expect(fallbackOnError).toHaveBeenCalledTimes(1);
    expect(backup.seen).toHaveLength(0);
  });

  it("passes each failed route id and one-based attempt, resetting for every call", async () => {
    const firstError = new Error("first failure");
    const secondError = new Error("second failure");
    const first = route("first", mode, { error: firstError });
    const second = route("second", mode, { error: secondError });
    const backup = route("backup", mode);
    const fallbackOnError = vi.fn<Fallback>(() => true);
    const model = router(mode, { providers: [first.provider, second.provider, backup.provider], fallbackOnError });

    expect(fallbackOnError).not.toHaveBeenCalled();
    for (let invocation = 0; invocation < 2; invocation += 1) {
      const events: ModelStreamEvent[] = [];
      const response = await call(model, mode, events);
      expect(response.content).toBe("backup");
      expect(response.raw).toMatchObject({ modelRouter: { attempt: 3, providerId: "backup" } });
      if (mode === "live-stream") expect(events.filter((event) => event.kind === "model.stream.retracted")).toHaveLength(2);
      if (mode === "buffered-stream") expect(events.some((event) => event.content === "discard this draft")).toBe(false);
    }
    expect(fallbackOnError.mock.calls).toEqual([
      [firstError, { routeId: "first", attempt: 1 }], [secondError, { routeId: "second", attempt: 2 }],
      [firstError, { routeId: "first", attempt: 1 }], [secondError, { routeId: "second", attempt: 2 }]
    ]);
    expect(backup.seen).toHaveLength(2);
  });

  it("a selector veto on the last route preserves identity instead of exhaustion wrapping", async () => {
    const first = route("first", mode, { error: new Error("retry this") });
    const finalError = new Error("stop here");
    const last = route("last", mode, { error: finalError });
    const fallbackOnError = vi.fn<Fallback>((_error, context) => context.attempt === 1);

    await expect(call(router(mode, { providers: [first.provider, last.provider], fallbackOnError }), mode)).rejects.toBe(finalError);
    expect(fallbackOnError).toHaveBeenLastCalledWith(finalError, { routeId: "last", attempt: 2 });
  });

  it("uses isRetryableModelError directly as the per-error selector", async () => {
    const fallbackOnError = classifier();
    for (const status of [401, 503]) {
      const error = new ModelProviderHttpError("provider response", status);
      const first = route("first", mode, { error });
      const backup = route("backup", mode);
      const operation = call(router(mode, { providers: [first.provider, backup.provider], fallbackOnError }), mode);
      if (status === 401) await expect(operation).rejects.toBe(error);
      else expect((await operation).content).toBe("backup");
      expect(backup.seen).toHaveLength(status === 401 ? 0 : 1);
    }
  });

  it.each([undefined, true, false])("keeps the legacy fallbackOnError=%s behavior", async (fallbackOnError) => {
    const error = new Error("first failure");
    const first = route("first", mode, { error });
    const backup = route("backup", mode);
    const events: ModelStreamEvent[] = [];
    const operation = call(router(mode, {
      providers: [first.provider, backup.provider],
      ...(fallbackOnError === undefined ? {} : { fallbackOnError })
    }), mode, events);

    if (fallbackOnError === false) {
      await expect(operation).rejects.toThrow("Model router fallback-router failed through first: first failure.");
      await expect(operation).rejects.not.toBe(error);
      expect(backup.seen).toHaveLength(0);
      if (mode === "live-stream") expect(events.some((event) => event.kind === "model.stream.retracted")).toBe(true);
    } else {
      expect((await operation).content).toBe("backup");
      expect(backup.seen).toHaveLength(1);
    }
  });

  it.each(["spend", "managed", "gateway-dispatched", "gateway-unknown"] as const)("%s veto wins without consulting the selector", async (kind) => {
    const error = kind === "spend" ? new OmegaSpendBudgetExceededError({ status: "block", dimension: "tokens", limit: 1, projected: 2 })
      : kind === "managed" ? new ManagedAgentError("budget_exceeded", "task limit")
      : gatewayError(kind === "gateway-dispatched" ? "true" : "unknown");
    const first = route("first", mode, { error });
    const backup = route("backup", mode);
    const fallbackOnError = vi.fn<Fallback>(() => true);

    await expect(call(router(mode, { providers: [first.provider, backup.provider], fallbackOnError }), mode)).rejects.toBe(error);
    expect(fallbackOnError).not.toHaveBeenCalled();
    expect(backup.seen).toHaveLength(0);
  });

  it("an authoritative not-dispatched gateway error still reaches the selector", async () => {
    const error = gatewayError("false");
    const first = route("first", mode, { error });
    const backup = route("backup", mode);
    const fallbackOnError = vi.fn<Fallback>(() => false);

    await expect(call(router(mode, { providers: [first.provider, backup.provider], fallbackOnError }), mode)).rejects.toBe(error);
    expect(fallbackOnError).toHaveBeenCalledExactlyOnceWith(error, { routeId: "first", attempt: 1 });
    expect(backup.seen).toHaveLength(0);
  });
});

it.each(["false", "throwing"] as const)("retracts partial live output before a %s selector veto rejects", async (selector) => {
  const error = new Error("original provider error after partial output");
  const first = route("first", "live-stream", { error });
  const backup = route("backup", "live-stream");
  const sequence: string[] = [];
  const fallbackOnError = vi.fn<Fallback>(() => {
    sequence.push("selector");
    if (selector === "throwing") throw new Error("selector bug");
    return false;
  });
  const model = router("live-stream", { providers: [first.provider, backup.provider], fallbackOnError });
  const events: ModelStreamEvent[] = [];
  const operation = collectModelStream(model.stream!(request()), {
    onEvent(event) {
      events.push(event);
      sequence.push(`${event.kind}:${String(event.metadata?.providerId ?? "")}`);
    }
  }).catch((caught: unknown) => {
    sequence.push("rejected");
    throw caught;
  });

  await expect(operation).rejects.toBe(error);
  expect(sequence).toEqual([
    "model.stream.started:first", "model.stream.delta:first", "selector",
    "model.stream.retracted:first", "rejected"
  ]);
  expect(events[1]?.content).toBe("discard this draft");
  expect(events[2]?.metadata).toMatchObject({ providerId: "first", routeAttempt: 1, routed: true });
  expect(fallbackOnError).toHaveBeenCalledExactlyOnceWith(error, { routeId: "first", attempt: 1 });
  expect(backup.seen).toHaveLength(0);
});

it.each(["buffered-stream", "live-stream"] as const)("falls back on premature provider EOF in %s", async (mode) => {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response(
    `data: ${JSON.stringify({ id: "cut", choices: [{ index: 0, delta: { role: "assistant", content: "incomplete draft" } }] })}\n\n`,
    { status: 200, headers: { "content-type": "text/event-stream" } }
  ));
  const first = new ChatCompletionsCompatibleProvider({
    id: "first", model: "test-model", baseUrl: "https://example.invalid/v1", fetch
  });
  const backup = route("backup", mode);
  const fallbackOnError = vi.fn<Fallback>(classifier());
  const events: ModelStreamEvent[] = [];
  const response = await call(router(mode, { providers: [first, backup.provider], fallbackOnError }), mode, events);

  expect(response.content).toBe("backup");
  expect(response.raw).toMatchObject({ modelRouter: { attempt: 2, providerId: "backup" } });
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(backup.seen).toHaveLength(1);
  expect(fallbackOnError).toHaveBeenCalledExactlyOnceWith(expect.any(ModelStreamInterruptedError), { routeId: "first", attempt: 1 });
  const sequence = events.map((event) => `${event.kind}:${String(event.metadata?.providerId ?? "")}`);
  const backupSequence = ["model.stream.started:backup", "model.stream.delta:backup", "model.stream.completed:backup"];
  if (mode === "live-stream") {
    expect(events.some((event) => event.content === "incomplete draft")).toBe(true);
    expect(sequence).toEqual([
      "model.stream.started:first", "model.stream.raw:first", "model.stream.delta:first", "model.stream.retracted:first", ...backupSequence
    ]);
  } else {
    expect(sequence).toEqual(backupSequence);
    expect(events.some((event) => event.content === "incomplete draft")).toBe(false);
  }
});

it("retains the fallback selector when physical providers are mapped", async () => {
  const error = new Error("veto mapped route");
  const first = route("first", "generate", { error });
  const backup = route("backup", "generate");
  const fallbackOnError = vi.fn<Fallback>(() => false);
  const original = router("generate", { providers: [first.provider, backup.provider], fallbackOnError });
  const mapped = original[OMEGA_MODEL_PROVIDER_PHYSICAL_MAP]!((provider) => ({
    id: provider.id, supports: provider.supports, generate: (input) => provider.generate(input)
  }));
  await expect(mapped.generate(request())).rejects.toBe(error);
  expect(fallbackOnError).toHaveBeenCalledExactlyOnceWith(error, { routeId: "first", attempt: 1 });
  expect(backup.seen).toHaveLength(0);
});

it("counts attempted routes after policy selection, not skipped routes", async () => {
  const skipped = route("skipped", "generate");
  const first = route("first", "generate", { error: new Error("retry") });
  const lastError = new Error("stop");
  const last = route("last", "generate", { error: lastError });
  const fallbackOnError = vi.fn<Fallback>((_error, context) => context.attempt === 1);
  const model = router("generate", {
    providers: [{ provider: skipped.provider, modalities: ["image"] }, first.provider, last.provider],
    select: () => "first",
    fallbackOnError
  });
  await expect(model.generate(request())).rejects.toBe(lastError);
  expect(fallbackOnError.mock.calls.map(([, context]) => context)).toEqual([{ routeId: "first", attempt: 1 }, { routeId: "last", attempt: 2 }]);
  expect(skipped.seen).toHaveLength(0);
});

it("preserves non-Error thrown values on a selector veto", async () => {
  for (const error of [undefined, null, "refused", Object.freeze({ reason: "refused" })]) {
    const first = route("first", "generate", { error });
    const backup = route("backup", "generate");
    await expect(router("generate", { providers: [first.provider, backup.provider], fallbackOnError: () => false }).generate(request())).rejects.toBe(error);
    expect(backup.seen).toHaveLength(0);
  }
});

describe("isRetryableModelError", () => {
  it.each([408, 409, 425, 429, 500, 502, 503, 504, 520, 522, 524, 529, 599])("retries HTTP %s", (status) => {
    const classify = classifier();
    expect(classify(new ModelProviderHttpError("provider response", status))).toBe(true);
    expect(classify({ statusCode: status })).toBe(true);
    expect(classify({ httpStatus: status })).toBe(true);
    expect(classify({ response: { status } })).toBe(true);
  });

  it("retries the real ModelStreamInterruptedError and its stable code", () => {
    const classify = classifier();
    expect(classify(new ModelStreamInterruptedError("first", "chat-completions", "finish_reason or [DONE]"))).toBe(true);
    expect(classify({ code: "MODEL_STREAM_INTERRUPTED" })).toBe(true);
  });

  it.each([400, 401, 403, 404, 422])("does not retry HTTP %s even with transient wording", (status) => {
    expect(classifier()({ status, code: "ETIMEDOUT", message: "network timeout; overloaded" })).toBe(false);
  });

  it.each(["ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "EAI_AGAIN", "ENOTFOUND", "EPIPE", "ERR_NETWORK", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_SOCKET"])("retries network code %s", (code) => {
    expect(classifier()(Object.assign(new Error("transport failure"), { code }))).toBe(true);
  });

  it.each(["TimeoutError", "APIConnectionTimeoutError", "APIConnectionError", "NetworkError"])("retries named transport error %s", (name) => {
    expect(classifier()(Object.assign(new Error("transport failure"), { name }))).toBe(true);
  });

  it.each(["fetch failed", "network error", "socket hang up", "request timed out", "provider overloaded", "server is busy"])("retries transport message %s", (message) => {
    expect(classifier()(new Error(message))).toBe(true);
  });

  it("retries provider overload types and bounded causal transport errors", () => {
    const classify = classifier();
    expect(classify({ type: "overloaded_error" })).toBe(true);
    expect(classify({ error: { type: "overloaded_error" } })).toBe(true);
    expect(classify(new Error("provider failed", { cause: { code: "ECONNRESET" } }))).toBe(true);
    expect(classify(new DOMException("deadline", "TimeoutError"))).toBe(true);
  });

  it.each(["content_filter", "content_policy_violation", "content_refusal", "refusal", "ContentFilterError"])("does not retry content refusal %s even with a 503", (code) => {
    expect(classifier()({ status: 503, code })).toBe(false);
  });

  it("lets nested content refusal and abort evidence defeat transient evidence", () => {
    const classify = classifier();
    expect(classify({ status: 503, error: { type: "content_policy_violation" } })).toBe(false);
    expect(classify(new Error("content policy violation; service unavailable"))).toBe(false);
    expect(classify({ status: 503, cause: { name: "AbortError" } })).toBe(false);
    expect(classify(new DOMException("cancelled", "AbortError"))).toBe(false);
  });

  it("keeps refusal and cancellation vetoes ahead of 5xx and stream interruption", () => {
    const classify = classifier();
    for (const veto of [{ type: "content_refusal" }, { name: "AbortError" }]) {
      expect(classify({ status: 524, cause: veto })).toBe(false);
      const interrupted = new ModelStreamInterruptedError("first", "chat-completions", "finish_reason or [DONE]");
      expect(classify(Object.assign(interrupted, { cause: veto }))).toBe(false);
    }
  });

  it("returns false for unknown values, cycles and unreadable fields", () => {
    const classify = classifier();
    const cyclic: { cause?: unknown } = {};
    cyclic.cause = cyclic;
    const unreadable = Object.defineProperty({}, "status", { get() { throw new Error("unreadable"); } });
    for (const error of [undefined, null, 17, "unexpected", {}, new Error("unexpected"), cyclic, unreadable]) {
      expect(classify(error)).toBe(false);
    }
  });

  it("does not classify errors from Object.prototype fields", () => {
    const classify = classifier();
    const existing = Object.getOwnPropertyDescriptor(Object.prototype, "status");
    let reads = 0;
    let result: boolean;
    try {
      Object.defineProperty(Object.prototype, "status", { configurable: true, get() { reads += 1; return 503; } });
      result = classify({});
    } finally {
      if (existing) Object.defineProperty(Object.prototype, "status", existing);
      else Reflect.deleteProperty(Object.prototype, "status");
    }
    expect(result!).toBe(false);
    expect(reads).toBe(0);
  });
});
