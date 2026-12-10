import { afterEach, describe, expect, it, vi } from "vitest";
import { createProviderFromModel } from "./models.js";
import { createRetryingModelProvider, type ModelRetryOptions } from "./model-retry.js";
import { modelRequestDispatchState } from "./model-provider-http-error.js";
import { resetOneKeyCatalogueCacheForTests } from "./one-key-gateway.js";
import {
  captureOneKeyGatewayDiagnosticMask,
  captureOneKeyGatewayEvidence,
  carryOneKeyGatewayEvidence,
  maskOneKeyGatewayDiagnostic,
  oneKeyGatewayEvidenceOf,
  oneKeyGatewayFailure,
  withOneKeyGatewayEvidence
} from "./one-key-gateway-evidence.js";
import { resetKnownSecretValuesSourcesForTests } from "./provider-secret-mask.js";
import type { ModelProvider, ModelRequest } from "./types.js";

// Public synthetic fixtures only. Every physical request uses an injected fetch; no endpoint is contacted.
const KEY = ["sk", "agentcc", "c26-final-resend-public-fixture"].join("-");
const ROOT = "https://c26-final-resend.example.invalid/v1";
const SPEC = "futureagi:openai/gpt-4o-mini";
const DIRECT = "openai:gpt-4o-mini";
const METHODS = ["generate", "stream"] as const;
const FAILURES = ["parse", "body-reset"] as const;
type Method = (typeof METHODS)[number];
type Failure = (typeof FAILURES)[number];
const request = (model: string): ModelRequest => ({
  agent: { name: "final-resend", instructions: "", model },
  messages: [{ role: "user", content: "hello" }], tools: [], modalities: ["text"], maxOutputTokens: 16
});
const headers = { "x-agentcc-dispatched": "false" };
// The additive capture argument is callable on the unpatched base too (where it is ignored).
// Keep the RED population loadable: no test imports an export introduced only by this patch.
const captureFinal: (response: Response, final?: boolean) => ReturnType<typeof captureOneKeyGatewayEvidence> = captureOneKeyGatewayEvidence;
function inFlight(): Response {
  return new Response(JSON.stringify({ error: {
    code: "managed_credits_insufficient", message: "public fixture refusal",
    metadata: { limit_source: "agentcc_in_flight", remedy_hint: "retry" }
  } }), { status: 402, headers: { ...headers, "retry-after": "0" } });
}
function broken(method: Method, failure: Failure, reason: unknown): Response {
  return new Response(failure === "parse" ? (method === "generate" ? "{" : "data: {\n\n")
    : new ReadableStream<Uint8Array>({ start(controller) { controller.error(reason); } }),
  { status: 200, headers });
}
function success(method: Method, direct = false): Response {
  // DIRECT (openai:*) is the OpenAI Responses API at <baseUrl>/responses, so it answers in that wire shape.
  if (direct) return new Response(method === "generate"
    ? JSON.stringify({ object: "response", status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "answer" }] }] })
    : 'data: {"type":"response.output_text.delta","delta":"answer"}\n\ndata: {"type":"response.completed","response":{"status":"completed"}}\n\n',
  { status: 200, headers });
  return new Response(method === "generate"
    ? JSON.stringify({ choices: [{ message: { role: "assistant", content: "answer" }, finish_reason: "stop" }] })
    : 'data: {"choices":[{"delta":{"content":"answer"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
  { status: 200, headers });
}
function hooks() {
  return {
    maxRetries: 1, baseDelayMs: 0, maxDelayMs: 0,
    sleep: vi.fn<(ms: number) => Promise<void>>().mockResolvedValue(undefined),
    isTransient: vi.fn<(error: unknown) => boolean>(() => true),
    isAdditionalReplaySafe: vi.fn<(error: unknown) => boolean>(() => true),
    onRetry: vi.fn<NonNullable<ModelRetryOptions["onRetry"]>>()
  } satisfies ModelRetryOptions;
}
function build(fetch: typeof globalThis.fetch, retry: ModelRetryOptions, direct = false): ModelProvider {
  return createProviderFromModel(direct ? DIRECT : SPEC, {
    env: direct ? { OPENAI_API_KEY: ["public", "synthetic", "direct", "fixture"].join("-") }
      : { AGENTCC_API_KEY: KEY, AGENTCC_BASE_URL: ROOT },
    fetch, retry, timeoutMs: 0
  });
}
async function invoke(provider: ModelProvider, method: Method): Promise<void> {
  if (method === "generate") { await provider.generate(request(provider.id)); return; }
  for await (const _event of provider.stream!(request(provider.id))) { /* consume */ }
}
async function caught(work: () => Promise<unknown>): Promise<unknown> {
  try { await work(); return undefined; } catch (error) { return error; }
}
afterEach(() => {
  resetOneKeyCatalogueCacheForTests(); resetKnownSecretValuesSourcesForTests(); vi.restoreAllMocks();
});

describe("c2.6 final internal resend owns the entire response lifecycle", () => {
  for (const method of METHODS) for (const failure of FAILURES) {
    it(`${method} final 2xx ${failure}: exactly one physical resend despite permissive outer hooks`, async () => {
      const reason = Object.freeze(Object.assign(new Error("public fixture body reset"), { code: "ECONNRESET" }));
      const responses: Response[] = [];
      let calls = 0;
      const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => {
        // An erroneous outer retry would start a second two-send cycle, not merely hit a mock's exhausted queue.
        const response = ++calls % 2 === 1 ? inFlight() : broken(method, failure, reason);
        responses.push(response);
        return response;
      });
      const retry = hooks();
      const error = await caught(() => invoke(build(fetch, retry), method));
      expect(error).toBeDefined();
      expect(fetch).toHaveBeenCalledTimes(2); // initial dispatch plus exactly one internal resend
      expect(retry.sleep).toHaveBeenCalledTimes(1); // the in-flight wait, never an outer backoff
      expect(retry.onRetry).not.toHaveBeenCalled();
      expect(retry.isAdditionalReplaySafe).not.toHaveBeenCalled();
      expect(retry.isTransient).not.toHaveBeenCalled();
      expect(oneKeyGatewayEvidenceOf(responses[0])).toEqual({ dispatched: false });
      const final = oneKeyGatewayEvidenceOf(responses[1]);
      expect(final).toEqual({ dispatched: false });
      expect(final).toHaveProperty("final", true);
      expect(Object.getOwnPropertyDescriptor(final!, "final")).toMatchObject({ value: true, enumerable: false, writable: false, configurable: false });
      expect(Object.isFrozen(final)).toBe(true);
      expect(oneKeyGatewayEvidenceOf(error)).toBe(final);
      expect(modelRequestDispatchState(error, true)).toBe(false); // final is not dispatch/billing evidence
      expect(Object.hasOwn(reason, "gatewayEvidence")).toBe(false);
      expect(Object.hasOwn(reason, "replaySafe")).toBe(false);
    });

    for (const direct of [false, true]) it(`${method} non-final ${direct ? "direct" : "gateway"} ${failure}: caller retry remains available`, async () => {
      const reason = Object.freeze(new Error("public fixture non-final reset"));
      const responses: Response[] = [];
      let calls = 0;
      const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => {
        const response = ++calls === 1 ? broken(method, failure, reason) : success(method, direct);
        // Even a vendor header claiming finality must not manufacture local gateway authority.
        response.headers.set("x-agentcc-final", "true");
        responses.push(response);
        return response;
      });
      const retry = hooks();
      expect(await caught(() => invoke(build(fetch, retry, direct), method))).toBeUndefined();
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(retry.sleep).toHaveBeenCalledTimes(1);
      expect(retry.onRetry).toHaveBeenCalledTimes(1);
      expect(retry.isAdditionalReplaySafe).toHaveBeenCalled();
      expect(retry.isTransient).toHaveBeenCalledTimes(1);
      for (const response of responses) {
        expect(oneKeyGatewayEvidenceOf(response)).toEqual(direct ? undefined : { dispatched: false });
      }
    });
  }

  for (const method of METHODS) it(`${method}: a successful final response does not taint the next invocation`, async () => {
    let calls = 0;
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => {
      calls += 1;
      if (calls === 1) return inFlight();
      if (calls === 3) return broken(method, "parse", undefined);
      return success(method);
    });
    const retry = hooks();
    const provider = build(fetch, retry);
    await invoke(provider, method);
    expect(fetch).toHaveBeenCalledTimes(2);
    await invoke(provider, method);
    expect(fetch).toHaveBeenCalledTimes(4);
    expect(retry.sleep).toHaveBeenCalledTimes(2); // first call's internal wait and second call's outer backoff
    expect(retry.onRetry).toHaveBeenCalledTimes(1);
  });
});

describe("c2.6 final marker propagation and private authority", () => {
  for (const wrapper of ["root", "cause", "aggregate"] as const) for (const final of [false, true]) {
    it(`${wrapper} final=${final}: a captured marker overrides caller hooks without changing false dispatch`, async () => {
      const response = new Response("", { headers });
      const evidence = captureFinal(response, final);
      const error = oneKeyGatewayFailure(Object.freeze(new Error("public fixture processing error")), evidence);
      const nonFinal = withOneKeyGatewayEvidence(new Error("public fixture other branch"), { dispatched: false });
      const wrapped = wrapper === "cause" ? new Error("public fixture wrapper", { cause: error })
        : wrapper === "aggregate" ? new AggregateError([nonFinal, error], "public fixture aggregate") : error;
      expect(modelRequestDispatchState(wrapped, true)).toBe(false);
      const generate = vi.fn<ModelProvider["generate"]>().mockRejectedValue(wrapped);
      const retry = hooks();
      const provider = createRetryingModelProvider({ id: SPEC, supports: ["text"], generate }, retry);
      expect(await caught(() => invoke(provider, "generate"))).toBe(wrapped);
      expect(generate).toHaveBeenCalledTimes(final ? 1 : 2);
      expect(retry.onRetry).toHaveBeenCalledTimes(final ? 0 : 1);
    });
  }

  it("response rebuilding and diagnostic replacement preserve the frozen final snapshot", () => {
    const response = new Response("", { headers });
    const evidence = captureFinal(response, true);
    expect(evidence).toEqual({ dispatched: false });
    expect(evidence).toHaveProperty("final", true);
    captureOneKeyGatewayDiagnosticMask(response, (text) => text.replaceAll("private fixture detail", "withheld"));
    const rebuilt = carryOneKeyGatewayEvidence(response, new Response("", { headers }));
    const raw = Object.freeze(new Error("private fixture detail"));
    const error = oneKeyGatewayFailure(raw, oneKeyGatewayEvidenceOf(rebuilt));
    expect(oneKeyGatewayEvidenceOf(rebuilt)).toBe(evidence);
    expect(oneKeyGatewayEvidenceOf(error)).toBe(evidence);
    expect(String(error)).not.toContain("private fixture detail");
    expect(raw.message).toBe("private fixture detail");
    expect(Object.hasOwn(raw, "gatewayEvidence")).toBe(false);
  });

  it("recapture may promote finality but never reparses headers or loses the diagnostic mask", () => {
    const response = new Response("", { headers });
    const initial = captureOneKeyGatewayEvidence(response);
    captureOneKeyGatewayDiagnosticMask(response, (text) => text.replaceAll("private fixture detail", "withheld"));
    response.headers.set("x-agentcc-dispatched", "true");
    const final = captureFinal(response, true);
    expect(initial).toEqual({ dispatched: false });
    expect(final).toEqual({ dispatched: false });
    expect(final).toHaveProperty("final", true);
    expect(JSON.stringify(final)).toBe('{"dispatched":false}');
    expect(Object.isFrozen(final)).toBe(true);
    expect(captureOneKeyGatewayEvidence(response)).toBe(final);
    expect(maskOneKeyGatewayDiagnostic("private fixture detail", final)).toBe("withheld");
  });

  it("public final-looking fields without captured authority do not block a direct caller's retry", async () => {
    const error = Object.assign(new Error("public fixture direct error"), {
      gatewayEvidence: { dispatched: false, final: true }, final: true
    });
    expect(oneKeyGatewayEvidenceOf(error)).toBeUndefined();
    const generate = vi.fn<ModelProvider["generate"]>().mockRejectedValueOnce(error).mockResolvedValue({ content: "answer" });
    const retry = hooks();
    await invoke(createRetryingModelProvider({ id: DIRECT, supports: ["text"], generate }, retry), "generate");
    expect(generate).toHaveBeenCalledTimes(2);
    expect(retry.onRetry).toHaveBeenCalledTimes(1);
  });
});
