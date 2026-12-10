import { afterEach, describe, expect, it, vi } from "vitest";
import { modelRouter } from "./framework.js";
import { createProviderFromModel, ModelProviderOperationDeadlineError, withModelProviderOperationDeadline } from "./models.js";
import { createProviderFailover } from "./harness-os/device/failover.js";
import { createRetryingModelProvider, isTransientModelError, modelErrorHttpStatus, type ModelRetryOptions } from "./model-retry.js";
import { withToolChoiceNoneRecovery } from "./tool-choice-none-recovery.js";
import { isOneKeyReplayForbidden } from "./one-key-gateway-evidence.js";
import { modelRequestDispatchState } from "./model-provider-http-error.js";
import { resetOneKeyCatalogueCacheForTests } from "./one-key-gateway.js";
import { resetKnownSecretValuesSourcesForTests } from "./provider-secret-mask.js";
import type { ModelProvider, ModelRequest, ModelResponse, ModelStreamEvent } from "./types.js";

// C2 contract matrix. Injected fetch only; no private authority injection or network.
// Existing FIX4-2 composition tests already own preheaders/{true,unknown} for three
// deadline shapes (generate/live, fallback=true), plus the corresponding direct controls.
// Those 18 logical cells are referenced in MATRIX.json, not duplicated or skipped here.
const COMPOSITES = [
  "router", "router-router", "deadline-inside-inner", "deadline-around-inner", "device-failover",
  "failover-always", "failover-selective", "router-inside-failover", "retry-inside-router",
  "retry-around-router", "retry-layered", "tool-recovery-in-router", "router-cause", "router-aggregate"
] as const;
const OPERATIONS = ["generate", "live"] as const;
const EVIDENCE = ["true", "unknown", "false", "missing", "false, true"] as const;
const FAILURES = ["http-429", "http-503", "body-reset-error", "body-reset-success", "preheader-deadline", "caller-abort"] as const;
type Composite = (typeof COMPOSITES)[number];
type Operation = (typeof OPERATIONS)[number];
type Evidence = (typeof EVIDENCE)[number];
type Failure = (typeof FAILURES)[number];
type TransportFailure = Failure | "tool-refusal-400" | "validation-400" | "invalid-body-400";
type Cell = { operation: Operation; evidence: Evidence; failure: Failure };
const PRIOR_DEADLINE_SHAPES = new Set<Composite>(["deadline-inside-inner", "deadline-around-inner", "device-failover"]);
const KEY = ["sk", "agentcc", "c2-matrix-public-fixture"].join("-");
const ROOT = "https://c2-matrix.example.invalid/v1";
const REFUSAL = "Tool choice is none, but model called a tool";

function request(signal: AbortSignal): ModelRequest {
  return { agent: { name: "c2-matrix", instructions: "", model: "c2-matrix" },
    messages: [{ role: "user", content: "synthetic request" }], modalities: ["text"],
    tools: [{ name: "synthetic_lookup", description: "Synthetic fixture only.", inputSchema: { type: "object", properties: {} } }],
    toolChoice: "none", maxOutputTokens: 16, signal };
}
function deferred() {
  let resolve!: () => void;
  return { promise: new Promise<void>((done) => { resolve = done; }), resolve: () => resolve() };
}
function managedRows(composite: Composite): Cell[] {
  return OPERATIONS.flatMap((operation) => EVIDENCE.flatMap((evidence) => FAILURES
    .filter((failure) => !(PRIOR_DEADLINE_SHAPES.has(composite) && failure === "preheader-deadline" && (evidence === "true" || evidence === "unknown")))
    .map((failure) => ({ operation, evidence, failure }))));
}
function directRows(composite: Composite) {
  return OPERATIONS.flatMap((operation) => FAILURES
    .filter((failure) => !(PRIOR_DEADLINE_SHAPES.has(composite) && failure === "preheader-deadline"))
    .map((failure) => ({ operation, failure })));
}
function hooks() {
  return { maxRetries: 1, baseDelayMs: 0, maxDelayMs: 0,
    sleep: vi.fn<(ms: number) => Promise<void>>().mockResolvedValue(undefined),
    isTransient: vi.fn((_error: unknown) => true), isAdditionalReplaySafe: vi.fn((_error: unknown) => true),
    onRetry: vi.fn<NonNullable<ModelRetryOptions["onRetry"]>>() } satisfies ModelRetryOptions;
}
function backup(id: string) {
  return { id, supports: ["text"] as const, billing: "paid" as const,
    generate: vi.fn<ModelProvider["generate"]>().mockResolvedValue({ content: "paid backup" }) };
}

// Headers are transport-owned, never attached to an Error by a test helper. In the preheader
// schedule even a planned false header is unavailable: the only valid observation is UNKNOWN.
function transport(failure: TransportFailure, evidence: Evidence, operation: Operation) {
  const entered = deferred();
  const bodyRead = deferred();
  const toolChoices: unknown[] = [];
  const disposers: Array<() => void> = [];
  const state = { started: 0, chunks: 0, resets: 0, routes: [] as string[] };
  const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async (input, init) => {
    const route = new URL(String(input)).pathname;
    const responses = route.endsWith("/responses");
    if (!responses && !route.endsWith("/chat/completions")) throw new Error("Unexpected provider route in C2 fixture.");
    if (typeof init?.body !== "string") throw new Error("Expected a synthetic JSON chat body.");
    toolChoices.push((JSON.parse(init.body) as { tool_choice?: unknown }).tool_choice);
    state.routes.push(responses ? "responses" : "chat/completions");
    state.started += 1;
    entered.resolve();
    const signal = init.signal;
    const headers: Record<string, string> = { "x-agentcc-request-id": `c2-chat-${state.started}`, "retry-after": "0",
      ...(evidence === "missing" ? {} : { "x-agentcc-dispatched": evidence }) };
    if (failure === "preheader-deadline") {
      return new Promise<Response>((_resolve, reject) => {
        const abort = () => reject(signal?.reason);
        if (signal?.aborted === true) abort();
        else { signal?.addEventListener("abort", abort, { once: true }); disposers.push(() => signal?.removeEventListener("abort", abort)); }
      });
    }
    if (failure === "invalid-body-400") {
      return new Response("not-json", { status: 400, headers: { ...headers, "content-type": "application/json" } });
    }
    if (failure === "tool-refusal-400" && state.started > 1) {
      const answer = responses
        ? { output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "recovered text" }] }] }
        : { choices: [{ message: { role: "assistant", content: "recovered text" }, finish_reason: "stop" }] };
      return Response.json(answer, { headers });
    }
    if (failure === "http-429" || failure === "http-503" || failure === "tool-refusal-400" || failure === "validation-400") {
      const status = failure === "http-429" ? 429 : failure === "http-503" ? 503 : 400;
      return new Response(JSON.stringify({ error: { message: failure === "tool-refusal-400" ? REFUSAL : "synthetic upstream refusal" },
        // Body claims must never turn absent headers into captured non-dispatch proof.
        dispatched: false }), { status, headers: { ...headers, "content-type": "application/json" } });
    }
    let pulls = 0;
    const successBody = failure === "body-reset-success" || failure === "caller-abort";
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        const abort = () => { try { controller.error(signal?.reason); } catch { /* already closed */ } };
        if (signal?.aborted === true) abort();
        else { signal?.addEventListener("abort", abort, { once: true }); disposers.push(() => signal?.removeEventListener("abort", abort)); }
        disposers.push(() => { try { controller.error(new Error("synthetic fixture cleanup")); } catch { /* already closed */ } });
      },
      pull(controller) {
        // HWM zero makes this a read barrier, not speculative prefetch before header capture.
        bodyRead.resolve();
        if (failure === "caller-abort") return;
        if (pulls++ === 0) {
          state.chunks += 1;
          // A comment is not a model-visible stream event. Direct controls retain fallback.
          const prefix = successBody ? (operation === "live" ? ": incomplete heartbeat\n\n" : '{"choices":[') : '{"error":{"message":"partial';
          controller.enqueue(new TextEncoder().encode(prefix));
        } else {
          state.resets += 1;
          controller.error(Object.assign(new Error("synthetic connection reset mid-body"), { code: "ECONNRESET" }));
        }
      }
    }, { highWaterMark: 0 });
    return new Response(body, { status: successBody ? 200 : 503,
      headers: { ...headers, "content-type": successBody && operation === "live" ? "text/event-stream" : "application/json" } });
  });
  return { fetch, entered, bodyRead, state, toolChoices, dispose: () => { for (const dispose of disposers) dispose(); } };
}
function physical(fetch: typeof globalThis.fetch, direct: boolean, retry: false | ModelRetryOptions): ModelProvider {
  return createProviderFromModel(direct ? "openai:gpt-4o-mini" : "futureagi:openai/gpt-4o-mini", {
    env: direct ? { OPENAI_API_KEY: ["c2", "public", "direct", "fixture"].join("-") }
      : { AGENTCC_API_KEY: KEY, AGENTCC_BASE_URL: ROOT }, fetch, retry, timeoutMs: 0
  });
}

// These are ordinary provider decorators, not alternate routing implementations. Cause and
// aggregate carriers intentionally do not copy billing/evidence onto the replacement Error.
function carrier(inner: ModelProvider, kind: "cause" | "aggregate", observed: unknown[]): ModelProvider {
  const wrap = (error: unknown) => {
    const cause = new Error("synthetic causal carrier", { cause: error });
    const result = kind === "cause" ? cause : new AggregateError([new Error("unrelated first branch"), cause], "synthetic aggregate carrier");
    observed.push(result);
    return result;
  };
  const wrapped = Object.create(inner) as ModelProvider;
  Object.defineProperty(wrapped, "generate", { value: async (input: ModelRequest) => {
    try { return await inner.generate(input); } catch (error) { throw wrap(error); }
  } });
  if (inner.stream !== undefined) Object.defineProperty(wrapped, "stream", {
    value: async function* (input: ModelRequest): AsyncIterable<ModelStreamEvent> {
      try { yield* inner.stream!(input); } catch (error) { throw wrap(error); }
    }
  });
  return wrapped;
}
function ownMethodLayer(inner: ModelProvider): ModelProvider {
  const layer = Object.create(inner) as ModelProvider;
  Object.defineProperty(layer, "generate", { value: (input: ModelRequest) => inner.generate(input) });
  if (inner.stream !== undefined) Object.defineProperty(layer, "stream", { value: (input: ModelRequest) => inner.stream!(input) });
  return layer;
}
function compose(raw: ModelProvider, composite: Composite, operation: Operation, failure: TransportFailure, direct: boolean,
  policies: ReturnType<typeof hooks>[]) {
  const paid = backup("c2-paid-backup");
  const outerPaid = backup("c2-outer-paid-backup");
  const carriers: unknown[] = [];
  const hard = vi.fn((error: unknown) => composite !== "failover-selective"
    || error instanceof ModelProviderOperationDeadlineError || isTransientModelError(error));
  const router = (id: string, providers: ModelProvider[]) => modelRouter({ id, providers, fallbackOnError: true, streamLive: operation === "live" });
  const retry = (inner: ModelProvider) => { const policy = hooks(); policies.push(policy); return createRetryingModelProvider(inner, policy); };
  const deadline = (inner: ModelProvider) => withModelProviderOperationDeadline(inner, 10);
  const native = (providers: ModelProvider[]) => createProviderFailover({ providers, isHardFailure: hard });
  const leaf = failure === "preheader-deadline" && !PRIOR_DEADLINE_SHAPES.has(composite) ? deadline(raw) : raw;
  let provider: ModelProvider;
  switch (composite) {
    case "router": provider = router("c2-router", [leaf, paid]); break;
    case "router-router": provider = router("c2-outer", [router("c2-inner", [leaf]), paid]); break;
    case "deadline-inside-inner":
      provider = router("c2-outer", [router("c2-inner", [deadline(raw)]), paid]);
      if (!direct) provider = retry(provider);
      break;
    case "deadline-around-inner":
      provider = router("c2-outer", [deadline(router("c2-inner", [raw])), paid]);
      if (!direct) provider = retry(provider);
      break;
    case "device-failover":
      provider = router("c2-outer", [native([deadline(raw), paid]), outerPaid]);
      if (!direct) provider = retry(provider);
      break;
    case "failover-always": case "failover-selective": provider = native([leaf, paid]); break;
    case "router-inside-failover":
      // Inner configured backup remains usable even when its router has emitted a start envelope.
      provider = native([router("c2-inner", [leaf, paid]), outerPaid]); break;
    case "retry-inside-router": provider = router("c2-router", [retry(leaf), paid]); break;
    case "retry-around-router": provider = retry(router("c2-router", [leaf, paid])); break;
    case "retry-layered": {
      // The factory already installed Q. Rewrapping replaces that policy; an own-method
      // inherited layer then preserves Q rather than dropping the layer or multiplying retries.
      const retuned = retry(raw);
      const inner = failure === "preheader-deadline" ? deadline(retuned) : retuned;
      provider = router("c2-router", [retry(ownMethodLayer(inner)), paid]);
      break;
    }
    case "tool-recovery-in-router": provider = router("c2-router", [withToolChoiceNoneRecovery(leaf), paid]); break;
    case "router-cause": provider = router("c2-router", [carrier(leaf, "cause", carriers), paid]); break;
    case "router-aggregate": provider = router("c2-router", [carrier(leaf, "aggregate", carriers), paid]); break;
  }
  return { provider, paid, outerPaid, hard, carriers };
}

type Outcome = { ok: true; response: ModelResponse | undefined } | { ok: false; error: unknown };
async function invoke(provider: ModelProvider, operation: Operation, input: ModelRequest, events: ModelStreamEvent[]): Promise<Outcome> {
  try {
    if (operation === "generate") return { ok: true, response: await provider.generate(input) };
    let response: ModelResponse | undefined;
    for await (const event of provider.stream!(input)) {
      events.push(event);
      if (event.kind === "model.stream.completed") response = event.response;
    }
    return { ok: true, response };
  } catch (error) { return { ok: false, error }; }
}
async function run(composite: Composite, operation: Operation, evidence: Evidence, failure: TransportFailure, direct = false) {
  vi.useFakeTimers();
  const wire = transport(failure, evidence, operation);
  const caller = new AbortController();
  const policies: ReturnType<typeof hooks>[] = [];
  const factoryPolicy = composite === "retry-layered" ? hooks() : false;
  if (factoryPolicy !== false) policies.push(factoryPolicy);
  const tree = compose(physical(wire.fetch, direct, factoryPolicy), composite, operation, failure, direct, policies);
  const events: ModelStreamEvent[] = [];
  let settled = false;
  const pending = invoke(tree.provider, operation, request(caller.signal), events).then((outcome) => { settled = true; return outcome; });
  try {
    // Reject early fixture/setup failures instead of hanging on a send barrier. Completion of
    // invoke() never authorizes a test: physical send count and expected result are asserted below.
    await Promise.race([wire.entered.promise, pending]);
    if (failure === "preheader-deadline") await vi.advanceTimersByTimeAsync(11);
    if (failure === "caller-abort") {
      await Promise.race([wire.bodyRead.promise, pending]);
      // A fallback/setup error before this point must fail the fixture, not impersonate an abort.
      expect(settled, "operation must still be pending at the caller-abort barrier").toBe(false);
      expect(wire.state.started).toBe(1);
      expect(tree.paid.generate).not.toHaveBeenCalled();
      expect(tree.outerPaid.generate).not.toHaveBeenCalled();
      for (const policy of policies) expect(policy.onRetry).not.toHaveBeenCalled();
      caller.abort(new DOMException("synthetic caller cancellation", "AbortError"));
    }
    return { wire, tree, events, policies, outcome: await pending };
  } finally { wire.dispose(); }
}
function hasReceivedReplayableHeaders(failure: Failure): boolean { return failure !== "preheader-deadline" && failure !== "caller-abort"; }
function hasInnerRetry(composite: Composite): boolean { return composite === "retry-inside-router" || composite === "retry-layered"; }
function assertNoRetries(policies: ReturnType<typeof hooks>[]) {
  for (const policy of policies) {
    expect(policy.onRetry).not.toHaveBeenCalled();
    expect(policy.sleep).not.toHaveBeenCalled();
    expect(policy.isTransient).not.toHaveBeenCalled();
    expect(policy.isAdditionalReplaySafe).not.toHaveBeenCalled();
  }
}
function terminalError(outcome: Outcome): unknown {
  expect(outcome.ok).toBe(false);
  if (outcome.ok) throw new Error("Expected terminal failure, not fallback success.");
  expect(outcome.error).toBeDefined();
  return outcome.error;
}
function assertOwnedTerminal(error: unknown, evidence: Evidence, failure: TransportFailure) {
  const dispatched = failure === "preheader-deadline" || (evidence !== "true" && evidence !== "false") ? "unknown" : evidence === "true";
  const veto = !(evidence === "false" && failure === "caller-abort");
  // Cancellation prevents continuation independently; false headers still carry no replay veto.
  expect(isOneKeyReplayForbidden(error)).toBe(veto);
  if (veto) expect(modelRequestDispatchState(error, true)).toBe(dispatched);
  expect(isOneKeyReplayForbidden(new Error("outer cause", { cause: error }))).toBe(veto);
  expect(isOneKeyReplayForbidden(new AggregateError([new Error("unrelated"), new Error("nested", { cause: error })]))).toBe(veto);
}
function assertBodyFault(wire: ReturnType<typeof transport>, failure: Failure) {
  if (failure === "body-reset-error" || failure === "body-reset-success") {
    expect(wire.state.chunks).toBe(wire.state.started);
    expect(wire.state.resets).toBe(wire.state.started);
  }
}
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); resetOneKeyCatalogueCacheForTests(); resetKnownSecretValuesSourcesForTests(); });

describe.each(COMPOSITES)("FIX4 C2 delta / %s", (composite) => {
  it.each(managedRows(composite))("managed/$operation/$evidence/$failure", async ({ operation, evidence, failure }) => {
    const { wire, tree, events, policies, outcome } = await run(composite, operation, evidence, failure);
    const permitsFallback = evidence === "false" && hasReceivedReplayableHeaders(failure);
    assertBodyFault(wire, failure);
    // Billing permission is necessary, not sufficient: native failover stops after ANY event,
    // including the managed adapter's header-phase started event before the body reset.
    const nativeStreamCutoff = permitsFallback && operation === "live" && failure === "body-reset-success"
      && (composite === "failover-always" || composite === "failover-selective" || composite === "device-failover");
    if (nativeStreamCutoff) {
      expect(wire.fetch).toHaveBeenCalledTimes(1);
      expect(tree.paid.generate).not.toHaveBeenCalled();
      expect(tree.hard).not.toHaveBeenCalled();
      assertNoRetries(policies);
      if (composite === "device-failover") {
        // The outer live router can still use its own backup; native failover cannot switch.
        expect(outcome.ok).toBe(true);
        if (outcome.ok) expect(outcome.response?.content).toBe("paid backup");
        expect(tree.outerPaid.generate).toHaveBeenCalledTimes(1);
      } else {
        const error = terminalError(outcome);
        expect(isOneKeyReplayForbidden(error)).toBe(false);
        expect(modelRequestDispatchState(error, true)).toBe(false);
        expect(tree.outerPaid.generate).not.toHaveBeenCalled();
        expect(events.some((event) => event.kind === "model.stream.started")).toBe(true);
      }
    } else if (permitsFallback) {
      expect(outcome.ok).toBe(true);
      if (outcome.ok) expect(outcome.response?.content).toBe("paid backup");
      expect(tree.paid.generate).toHaveBeenCalledTimes(1);
      expect(tree.outerPaid.generate).not.toHaveBeenCalled();
      expect(wire.fetch).toHaveBeenCalledTimes(hasInnerRetry(composite) ? 2 : 1);
    } else {
      expect(wire.fetch).toHaveBeenCalledTimes(1);
      expect(tree.paid.generate).not.toHaveBeenCalled();
      expect(tree.outerPaid.generate).not.toHaveBeenCalled();
      expect(tree.hard).not.toHaveBeenCalled();
      assertNoRetries(policies);
      assertOwnedTerminal(terminalError(outcome), evidence, failure);
      expect(events.some((event) => event.kind === "model.stream.retracted")).toBe(false);
    }
    expect(wire.state.started).toBe(wire.fetch.mock.calls.length);
    expect(wire.state.routes.every((route) => route === "chat/completions")).toBe(true);
    if (composite === "router-cause" || composite === "router-aggregate") expect(tree.carriers).toHaveLength(1);
  });

  it.each(directRows(composite))("direct-vendor/$operation/$failure (gateway-looking headers confer no authority)", async ({ operation, failure }) => {
    const { wire, tree, policies, outcome } = await run(composite, operation, "true", failure, true);
    assertBodyFault(wire, failure);
    if (failure === "caller-abort") {
      expect(wire.fetch).toHaveBeenCalledTimes(1);
      expect(tree.paid.generate).not.toHaveBeenCalled();
      expect(tree.outerPaid.generate).not.toHaveBeenCalled();
      expect(tree.hard).not.toHaveBeenCalled();
      assertNoRetries(policies);
      const error = terminalError(outcome);
      expect(isOneKeyReplayForbidden(error)).toBe(false);
      expect(modelRequestDispatchState(error, true)).toBeUndefined();
    } else {
      expect(outcome.ok).toBe(true);
      if (outcome.ok) expect(outcome.response?.content).toBe("paid backup");
      expect(tree.paid.generate).toHaveBeenCalledTimes(1);
      expect(tree.outerPaid.generate).not.toHaveBeenCalled();
      expect(wire.fetch).toHaveBeenCalledTimes(hasInnerRetry(composite) && failure !== "preheader-deadline" ? 2 : 1);
    }
    expect(wire.state.started).toBe(wire.fetch.mock.calls.length);
    expect(wire.state.routes.every((route) => route === "responses")).toBe(true);
  });
});

// The requested 429/503 cells alone cannot reach tool recovery: its status predicate accepts
// 400/undefined only. These extra sentinels actually enter that shipped resend branch on BASE.
describe.each(OPERATIONS)("FIX4 C2 active tool-choice-none recovery / %s", (operation) => {
  it.each(EVIDENCE)("managed/%s/complete-terminal-400: no recovery resend", async (evidence) => {
    const { wire, tree, outcome } = await run("tool-recovery-in-router", operation, evidence, "tool-refusal-400");
    expect(wire.fetch).toHaveBeenCalledTimes(1);
    expect(wire.toolChoices).toEqual(["none"]);
    expect(tree.paid.generate).not.toHaveBeenCalled();
    expect(tree.outerPaid.generate).not.toHaveBeenCalled();
    assertOwnedTerminal(terminalError(outcome), evidence, "tool-refusal-400");
  });
  it("direct-vendor/complete-400: configured recovery still resends once", async () => {
    const { wire, tree, outcome } = await run("tool-recovery-in-router", operation, "true", "tool-refusal-400", true);
    expect(outcome.ok).toBe(true);
    if (outcome.ok) expect(outcome.response?.content).toBe("recovered text");
    expect(wire.fetch).toHaveBeenCalledTimes(2);
    expect(wire.toolChoices).toEqual(["none", "auto"]);
    expect(tree.paid.generate).not.toHaveBeenCalled();
    expect(tree.outerPaid.generate).not.toHaveBeenCalled();
  });
  it("selective failover/direct-vendor/400: classifier is genuinely selective", async () => {
    const { wire, tree, outcome } = await run("failover-selective", operation, "true", "validation-400", true);
    expect(modelErrorHttpStatus(terminalError(outcome))).toBe(400);
    expect(wire.fetch).toHaveBeenCalledTimes(1);
    expect(tree.hard).toHaveBeenCalledTimes(1);
    expect(tree.hard).toHaveLastReturnedWith(false);
    expect(tree.paid.generate).not.toHaveBeenCalled();
    expect(tree.outerPaid.generate).not.toHaveBeenCalled();
  });
});

// P-b provenance control: false on a direct transport is NOT a replay grant. The direct
// fallback matrix above uses an explicit caller policy; here there is no such permission.
describe.each(OPERATIONS)("FIX4f non-one-key false body-reset provenance / %s", (operation) => {
  it.each(["body-reset-error", "body-reset-success"] as const)("%s grants no automatic retry", async (failure) => {
    const wire = transport(failure, "false", operation);
    const onRetry = vi.fn();
    const provider = createRetryingModelProvider(physical(wire.fetch, true, false), {
      maxRetries: 1, isTransient: () => true, sleep: async () => {}, onRetry
    });
    try {
      const outcome = await invoke(provider, operation, request(new AbortController().signal), []);
      const error = terminalError(outcome);
      expect(isOneKeyReplayForbidden(error)).toBe(false);
      expect(modelRequestDispatchState(error, true)).toBeUndefined();
      expect(wire.state.started).toBe(1);
      expect(wire.state.routes).toEqual(["responses"]);
      expect(onRetry).not.toHaveBeenCalled();
      assertBodyFault(wire, failure);
    } finally { wire.dispose(); }
  });
});

// Parse failure is not a classified terminal 400 code. Ruling (a) applies to non-2xx too.
describe.each(OPERATIONS)("FIX4f non-2xx parse failure / %s", (operation) => {
  it.each(EVIDENCE)("%s: only authoritative false releases configured fallback", async (evidence) => {
    const { wire, tree, outcome } = await run("router", operation, evidence, "invalid-body-400");
    expect(wire.state.started).toBe(1);
    if (evidence === "false") {
      expect(outcome.ok).toBe(true);
      expect(tree.paid.generate).toHaveBeenCalledTimes(1);
    } else {
      assertOwnedTerminal(terminalError(outcome), evidence, "invalid-body-400");
      expect(tree.paid.generate).not.toHaveBeenCalled();
    }
  });
});
