import { describe, expect, it, vi } from "vitest";
import { StructuredResponsesProvider, type StructuredResponsesOptions } from "./models.js";
import { createRetryingModelProvider } from "./model-retry.js";
import { maskModelRequestForProvider } from "./provider-secret-mask.js";
import { readResponsesTruncation } from "./model-request-truncation.js";
import type { ModelProvider, ModelRequest, ModelStreamEvent } from "./types.js";

// Deterministic wire fixtures only: no provider credentials or network.
function baseRequest(): ModelRequest {
  return {
    agent: { id: "truncation-retry", name: "Truncation retry", model: "responses-fixture", instructions: "Answer." },
    messages: [{ role: "user", content: "Hello" }],
    tools: [],
    modalities: ["text"]
  };
}

/** A failure the transport proves happened before dispatch: explicitly replay-safe and transient. */
function preDispatchFailure(): Error {
  return Object.assign(new Error("pre-dispatch fixture failure"), { status: 503, replaySafe: true });
}

const retryOptions = { maxRetries: 2, baseDelayMs: 1, maxDelayMs: 1, sleep: async () => {} };

function wire(failFirst: number, failure: () => unknown = preDispatchFailure) {
  const bodies: Record<string, unknown>[] = [];
  const fetch = vi.fn<typeof globalThis.fetch>(async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    bodies.push(body);
    if (bodies.length <= failFirst) throw failure();
    if (body.stream === true) {
      return new Response('data: {"type":"response.completed","response":{"status":"completed","output":[]}}\n\n', {
        headers: { "content-type": "text/event-stream" }
      });
    }
    return Response.json({ status: "completed", output: [] });
  });
  const options: StructuredResponsesOptions = {
    id: "responses-fixture", model: "responses-fixture", baseUrl: "https://responses.example.test/v1", fetch
  };
  const structured = new StructuredResponsesProvider(options);
  return { fetch, bodies, structured, provider: createRetryingModelProvider(structured, retryOptions) };
}

/** A real delegating layer with its own methods, so retry wrappers on either side are not flattened. */
function delegating(
  inner: ModelProvider,
  onRequest: (request: ModelRequest) => ModelRequest | Promise<ModelRequest> = (request) => request
): ModelProvider {
  return {
    id: "delegating-fixture",
    get supports() { return inner.supports; },
    async generate(request) { return inner.generate(await onRequest(request)); },
    async *stream(request): AsyncIterable<ModelStreamEvent> {
      if (inner.stream === undefined) throw new Error("Fixture stream is missing.");
      yield* inner.stream(await onRequest(request));
    }
  };
}

/** A layer that replaces each failure with a fresh pre-dispatch failure, as an error-normalizing proxy would. */
function renewingFailures(inner: ModelProvider): ModelProvider {
  return {
    id: "renewing-fixture",
    get supports() { return inner.supports; },
    async generate(request) {
      try { return await inner.generate(request); } catch { throw preDispatchFailure(); }
    },
    async *stream(request): AsyncIterable<ModelStreamEvent> {
      if (inner.stream === undefined) throw new Error("Fixture stream is missing.");
      try { yield* inner.stream(request); } catch { throw preDispatchFailure(); }
    }
  };
}

async function dispatch(provider: ModelProvider, mode: "generate" | "stream", input: ModelRequest) {
  if (mode === "generate") {
    await provider.generate(input);
    return;
  }
  if (provider.stream === undefined) throw new Error("Fixture stream is missing.");
  for await (const _event of provider.stream(input)) { /* drain the synthetic stream */ }
}

/** A non-enumerable accessor that changes its answer on each read. */
function changingTruncation(input: ModelRequest) {
  const answers = ["disabled", "auto", "auto", "auto"] as const;
  let reads = 0;
  const getter = vi.fn(function (this: ModelRequest) {
    return answers[Math.min(reads++, answers.length - 1)];
  });
  Object.defineProperty(input, "truncation", { get: getter, enumerable: false });
  return getter;
}

describe.each(["generate", "stream"] as const)("Responses truncation across retry attempts: %s", (mode) => {
  it("reads a deferred accessor once for one logical dispatch and sends the same value on every attempt", async () => {
    const fixture = wire(1);
    const input = baseRequest();
    const getter = changingTruncation(input);
    await dispatch(fixture.provider, mode, input);
    expect(fixture.fetch).toHaveBeenCalledTimes(2);
    expect(fixture.bodies.map((body) => body.truncation)).toEqual(["disabled", "disabled"]);
    expect(getter).toHaveBeenCalledTimes(1);
    expect(getter.mock.contexts).toEqual([input]);
  });

  it("reads the accessor afresh for each independent dispatch of the same request object", async () => {
    const fixture = wire(0);
    const input = baseRequest();
    const getter = changingTruncation(input);
    await dispatch(fixture.provider, mode, input);
    await dispatch(fixture.provider, mode, input);
    expect(fixture.bodies.map((body) => body.truncation)).toEqual(["disabled", "auto"]);
    expect(getter).toHaveBeenCalledTimes(2);
    expect(getter.mock.contexts).toEqual([input, input]);
  });

  it("keeps one read when a retry wrapper encloses another through a delegating layer", async () => {
    const fixture = wire(1);
    const outer = createRetryingModelProvider(delegating(fixture.provider), retryOptions);
    const input = baseRequest();
    const getter = changingTruncation(input);
    await dispatch(outer, mode, input);
    expect(fixture.fetch).toHaveBeenCalledTimes(2);
    expect(fixture.bodies.map((body) => body.truncation)).toEqual(["disabled", "disabled"]);
    expect(getter).toHaveBeenCalledTimes(1);
  });

  it("does not reuse a completed dispatch's read for a request a provider retained", async () => {
    const fixture = wire(0);
    let captured: ModelRequest | undefined;
    const retrying = createRetryingModelProvider(delegating(fixture.structured, (request) => (captured = request)), retryOptions);
    const input = baseRequest();
    const getter = changingTruncation(input);
    await dispatch(retrying, mode, input);
    if (captured === undefined) throw new Error("The delegating layer did not see the attempt request.");
    await dispatch(fixture.structured, mode, captured);
    await dispatch(retrying, mode, captured);
    expect(fixture.bodies.map((body) => body.truncation)).toEqual(["disabled", "auto", "auto"]);
    expect(getter).toHaveBeenCalledTimes(3);
    expect(getter.mock.contexts).toEqual([input, input, input]);
  });

  it("keeps an own non-enumerable aborted signal on an already-masked request", async () => {
    const fixture = wire(0);
    const input = baseRequest();
    Object.defineProperty(input, "truncation", { get: () => "auto", enumerable: false });
    const masked = maskModelRequestForProvider(input);
    Object.defineProperty(masked, "signal", { value: AbortSignal.abort(), enumerable: false });
    await expect(dispatch(fixture.provider, mode, masked)).rejects.toThrow();
    expect(fixture.fetch).not.toHaveBeenCalled();
  });

  it("reads afresh in work a dispatch started but that runs after the dispatch ended", async () => {
    const fixture = wire(0);
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let later: Promise<void> | undefined;
    const retrying = createRetryingModelProvider(delegating(fixture.structured, (request) => {
      // Registered inside the dispatch, so it inherits that async context.
      later = gate.then(() => dispatch(fixture.structured, mode, request));
      return request;
    }), retryOptions);
    const input = baseRequest();
    const getter = changingTruncation(input);
    await dispatch(retrying, mode, input);
    release();
    await later;
    expect(fixture.bodies.map((body) => body.truncation)).toEqual(["disabled", "auto"]);
    expect(getter).toHaveBeenCalledTimes(2);
  });

  it("reads again when an outer retry re-invokes an inner retry wrapper (one read per wrapper invocation)", async () => {
    // The inner wrapper rules its failure final; a layer that rethrows a fresh failure lets the outer wrapper retry.
    const fixture = wire(1);
    const innerOnly = createRetryingModelProvider(fixture.structured, { ...retryOptions, maxRetries: 0 });
    const outer = createRetryingModelProvider(renewingFailures(innerOnly), retryOptions);
    const input = baseRequest();
    const getter = changingTruncation(input);
    await dispatch(outer, mode, input);
    expect(fixture.bodies.map((body) => body.truncation)).toEqual(["disabled", "auto"]);
    expect(getter).toHaveBeenCalledTimes(2);
  });

  it.each(["plain", "already-masked"] as const)("reads independently for a separate retried operation started while another is pending (%s input)", async (shape) => {
    const fixture = wire(0);
    const other = wire(0);
    const input = shape === "plain" ? baseRequest() : maskModelRequestForProvider(baseRequest());
    const getter = changingTruncation(input);
    const retrying = createRetryingModelProvider(delegating(fixture.structured, async (request) => {
      // A new operation on the original request, not an attempt this dispatch handed down.
      await dispatch(other.provider, mode, input);
      return request;
    }), retryOptions);
    await dispatch(retrying, mode, input);
    expect(other.bodies.map((body) => body.truncation)).toEqual(["disabled"]);
    expect(fixture.bodies.map((body) => body.truncation)).toEqual(["auto"]);
    expect(getter).toHaveBeenCalledTimes(2);
  });
});

describe("Responses truncation descriptor reads", () => {
  it("never lets an inherited descriptor getter override an own data value", () => {
    // Build both requests first: defining a property while Object.prototype carries `get` would itself throw.
    const enumerable = { truncation: "disabled" };
    const hidden = Object.defineProperty({}, "truncation", { value: "disabled", enumerable: false });
    let inheritedReads = 0;
    const results: unknown[] = [];
    const hadOwn = Object.hasOwn(Object.prototype, "get");
    // Only the reads run while polluted; the test framework's own descriptor calls run after restoring.
    Reflect.defineProperty(Object.prototype, "get", {
      __proto__: null, value: () => { inheritedReads += 1; return "auto"; }, configurable: true, writable: true
    } as PropertyDescriptor);
    try {
      results.push(readResponsesTruncation(enumerable), readResponsesTruncation(hidden));
    } finally {
      if (!hadOwn) Reflect.deleteProperty(Object.prototype, "get");
    }
    expect(results).toEqual(["disabled", "disabled"]);
    expect(inheritedReads).toBe(0);
  });
});
