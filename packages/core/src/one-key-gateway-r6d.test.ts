import { afterEach, describe, expect, it, vi } from "vitest";
import * as core from "./index.js";
import * as gateway from "./one-key-gateway.js";
import { ChatCompletionsCompatibleProvider } from "./models.js";
import { ModelProviderHttpError } from "./model-provider-http-error.js";
import { createProviderFailover } from "./harness-os/device/failover.js";
import { collectModelStream, modelStreamEventToJson, streamModelResponse } from "./streaming.js";
import type { ModelProvider, ModelRequest, ModelStreamEvent } from "./types.js";

// Public synthetic literals, injected fetch only. These are not credentials or live endpoints.
const KEY = "sk-agentcc-onekey-r6d-public-fixture";
const ROOT = "https://onekey-r6d.example.invalid/v1";
const SPEC = "futureagi:openai/gpt-4o-mini";
const REQUEST_ID = "01J00000000000000000000001";
const CLIENT_ID = "r6d-public-client-correlation";
const ID = { "x-agentcc-request-id": REQUEST_ID };
const HEADERS = { ...ID, "x-agentcc-client-request-id": CLIENT_ID, "x-agentcc-dispatched": "true" };
const EVIDENCE = { dispatched: true, requestId: REQUEST_ID, clientRequestId: CLIENT_ID } as const;
type Evidence = { readonly dispatched: true | false | "unknown"; readonly requestId?: string; readonly clientRequestId?: string };
type Carrier = { readonly gatewayEvidence?: Evidence };
const METHODS = ["generate", "stream"] as const;
type Method = (typeof METHODS)[number];
const request = (signal?: AbortSignal): ModelRequest => ({ agent: { name: "r6d", instructions: "", model: SPEC }, messages: [{ role: "user", content: "hello" }], tools: [], modalities: ["text"], ...(signal ? { signal } : {}) });
const read = (headers: Headers): Evidence => (gateway as unknown as { readOneKeyGatewayEvidence: (h: Headers) => Evidence }).readOneKeyGatewayEvidence(headers);
const evidence = (value: unknown): Evidence | undefined => (value as Carrier | undefined)?.gatewayEvidence;
function build(fetch: typeof globalThis.fetch, retry: core.CreateProviderFromModelOptions["retry"] = false, spec = SPEC): ModelProvider {
  return core.createProviderFromModel(spec, { env: { AGENTCC_API_KEY: KEY, AGENTCC_BASE_URL: ROOT }, fetch, retry });
}
function response(status: number, headers: HeadersInit = HEADERS, body: unknown = { error: { code: "permission_denied", metadata: { dispatched: false, request_id: "body-not-authority" } } }): Response {
  return new Response(JSON.stringify(body), { status, headers });
}
function success(method: Method, headers: HeadersInit = HEADERS): Response {
  return method === "generate"
    ? response(200, headers, { choices: [{ message: { content: "ok" }, finish_reason: "stop" }] })
    : new Response('data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', { headers });
}
const wire = (answer: () => Response) => vi.fn<typeof globalThis.fetch>().mockImplementation(async () => answer());
async function invoke(provider: ModelProvider, method: Method): Promise<unknown> {
  if (method === "generate") return provider.generate(request());
  return collectModelStream(provider.stream!(request()));
}
async function caught(action: () => Promise<unknown>): Promise<unknown> {
  try { await action(); } catch (error) { return error; }
  return undefined;
}
const policy = () => ({ maxRetries: 1, baseDelayMs: 0, maxDelayMs: 0, sleep: vi.fn<(ms: number) => Promise<void>>().mockResolvedValue(undefined), onRetry: vi.fn() });
function assertEvidence(value: unknown, expected: Evidence = EVIDENCE): void {
  expect(evidence(value)).toEqual(expected);
  expect(Object.isFrozen(evidence(value))).toBe(true);
  expect(JSON.stringify(evidence(value))).not.toContain(KEY);
}
afterEach(() => { gateway.resetOneKeyCatalogueCacheForTests(); core.resetKnownSecretValuesSourcesForTests(); vi.restoreAllMocks(); });

describe("r6d header-only public evidence", () => {
  it.each([
    { name: "missing", values: [], want: "unknown" },
    { name: "true", values: ["true"], want: true },
    { name: "false", values: ["false"], want: false },
    { name: "OWS", values: [" \tfalse\t "], want: false },
    { name: "uppercase", values: ["FALSE"], want: "unknown" },
    { name: "numeric", values: ["0"], want: "unknown" },
    { name: "empty", values: [""], want: "unknown" },
    { name: "same duplicates", values: ["false", "false"], want: "unknown" },
    { name: "conflicting duplicates", values: ["false", "true"], want: "unknown" },
    { name: "combined", values: ["true, true"], want: "unknown" },
    { name: "non HTTP whitespace", values: [" false "], want: "unknown" }
  ])("$name", ({ values, want }) => {
    const headers = new Headers();
    for (const value of values) headers.append("X-AgentCC-Dispatched", value);
    expect(read(headers)).toEqual({ dispatched: want });
    expect(Object.isFrozen(read(headers))).toBe(true);
  });
  it("exports the same parser at module and root for Studio", () => {
    const parser = (core as unknown as { readOneKeyGatewayEvidence?: unknown }).readOneKeyGatewayEvidence;
    expect(typeof parser).toBe("function");
    expect(parser).toBe((gateway as unknown as { readOneKeyGatewayEvidence?: unknown }).readOneKeyGatewayEvidence);
  });
  it("keeps request identity separate from the client echo and ignores unrelated headers", () => {
    const headers = new Headers({ ...HEADERS, "x-request-id": "not-the-gateway", authorization: `Bearer ${KEY}` });
    const snapshot = read(headers);
    expect(snapshot).toEqual(EVIDENCE);
    headers.set("x-agentcc-dispatched", "false");
    headers.set("x-agentcc-request-id", "changed");
    expect(snapshot).toEqual(EVIDENCE);
    expect(Object.isFrozen(snapshot)).toBe(true);
    expect(read(new Headers({ "x-agentcc-client-request-id": CLIENT_ID }))).toEqual({ dispatched: "unknown", clientRequestId: CLIENT_ID });
  });
  it("omits known secret spellings from identity fields without converting dispatch to false", () => {
    const dispose = core.registerKnownSecretValuesSource(() => [KEY]);
    try {
      expect(read(new Headers({ "x-agentcc-request-id": KEY, "x-agentcc-client-request-id": encodeURIComponent(KEY) }))).toEqual({ dispatched: "unknown" });
    } finally { dispose(); }
  });
});

describe("r6d every one-key response boundary", () => {
  for (const method of METHODS) {
    it.each([
      { name: "typed", status: 403, body: { error: { code: "permission_denied", metadata: { dispatched: false } } } },
      { name: "no-code", status: 503, body: { error: { metadata: { dispatched: false } } } },
      { name: "unknown-code", status: 400, body: { error: { code: "r6d_future_code", metadata: { dispatched: false } } } }
    ])(`${method}: $name refusal retains frozen headers`, async ({ status, body }) => {
      const error = await caught(() => invoke(build(wire(() => response(status, HEADERS, body))), method));
      expect(error).toBeInstanceOf(ModelProviderHttpError);
      assertEvidence(error);
    });
    it(`${method}: successful response retains evidence`, async () => {
      const result = await invoke(build(wire(() => success(method))), method);
      assertEvidence(result);
    });
    it.each(["invalid_api_key", "key_scope_denied", "r6d_future_code", "malformed-list"])(`${method}: catalogue %s retains its own response evidence`, async (code) => {
      const fetch = wire(() => response(code === "malformed-list" ? 200 : code === "invalid_api_key" ? 401 : 403, HEADERS, { error: { code } }));
      const error = await caught(() => invoke(build(fetch, false, "groq:llama-3.3-70b"), method));
      expect(error).toBeInstanceOf(gateway.OneKeyGatewayError);
      expect(fetch).toHaveBeenCalledTimes(1);
      assertEvidence(error);
    });
    it(`${method}: capture precedes a refusal body read that mutates the original headers`, async () => {
      const answer = response(403);
      const text = answer.text.bind(answer);
      answer.text = async () => {
        answer.headers.set("x-agentcc-dispatched", "false");
        answer.headers.set("x-agentcc-request-id", "mutated-after-headers");
        return text();
      };
      assertEvidence(await caught(() => invoke(build(wire(() => answer)), method)));
    });
    it(`${method}: final in-flight answer uses its own headers, not the first refusal or body`, async () => {
      const fetch = vi.fn<typeof globalThis.fetch>()
        .mockResolvedValueOnce(response(402, { ...HEADERS, "x-agentcc-request-id": "first-request", "x-agentcc-dispatched": "false", "retry-after": "0" }, { error: { code: "managed_credits_insufficient", metadata: { limit_source: "agentcc_in_flight", remedy_hint: "retry" } } }))
        .mockResolvedValueOnce(response(418, HEADERS, { error: { code: "r6d_unknown_final" } }));
      const error = await caught(() => invoke(build(fetch, policy()), method));
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(error).toMatchObject({ replaySafe: false });
      assertEvidence(error);
    });
  }
});

const TIMEOUT_CASES = [
  { name: "missing identity", headers: {}, safe: false, dispatched: "unknown" },
  { name: "missing identity true", headers: { "x-agentcc-dispatched": "true" }, safe: false, dispatched: true },
  { name: "present false", headers: { ...ID, "x-agentcc-dispatched": "false" }, safe: false, dispatched: false },
  { name: "present missing dispatch", headers: ID, safe: false, dispatched: "unknown" },
  { name: "present true", headers: { ...ID, "x-agentcc-dispatched": "true" }, safe: false, dispatched: true },
  { name: "present malformed", headers: { ...ID, "x-agentcc-dispatched": "FALSE" }, safe: false, dispatched: "unknown" },
  { name: "present duplicate", headers: { ...ID, "x-agentcc-dispatched": "false, false" }, safe: false, dispatched: "unknown" },
  { name: "present conflict", headers: { ...ID, "x-agentcc-dispatched": "false, true" }, safe: false, dispatched: "unknown" },
  { name: "empty identity", headers: { "x-agentcc-request-id": "" }, safe: false, dispatched: "unknown" },
  { name: "masked identity still present", headers: { "x-agentcc-request-id": KEY }, safe: false, dispatched: "unknown" }
] as const;
describe("r6d typed timeout never borrows the no-code replay exception", () => {
  for (const method of METHODS) {
    it.each(TIMEOUT_CASES)(`${method}: $name`, async ({ headers, safe, dispatched }) => {
      const fetch = wire(() => response(504, headers, { error: { code: "gateway_timeout", metadata: { dispatched: false, request_id: "body-id" } } }));
      const retry = policy();
      const error = await caught(() => invoke(build(fetch, retry), method));
      expect(error).toBeInstanceOf(gateway.OneKeyGatewayRefusalError);
      expect(fetch).toHaveBeenCalledTimes(safe ? 2 : 1);
      expect(retry.onRetry).toHaveBeenCalledTimes(safe ? 1 : 0);
      if (!safe) {
        expect(error).toMatchObject({ replaySafe: false, retry: "no-retry" });
        expect((error as Error).message).toMatch(/check whether it was applied/i);
        expect(gateway.isOneKeyFailoverForbidden(error)).toBe(true);
      }
      expect(evidence(error)?.dispatched).toBe(dispatched);
      expect(Object.isFrozen(evidence(error))).toBe(true);
      expect(JSON.stringify(evidence(error))).not.toContain(KEY);
    });
    it(`${method}: timeout cannot bypass the veto through explicit failover`, async () => {
      const fetch = wire(() => response(504, ID, { error: { code: "gateway_timeout" } }));
      const backup: ModelProvider = { id: "r6d-explicit-backup", supports: ["text"], generate: vi.fn().mockResolvedValue({ content: "backup" }) };
      const provider = createProviderFailover({ providers: [build(fetch), backup], isHardFailure: () => true, breaker: { failureThreshold: 1 } });
      const error = await caught(() => invoke(provider, method));
      expect(error).toMatchObject({ retry: "no-retry" });
      expect(backup.generate).not.toHaveBeenCalled();
      expect(fetch).toHaveBeenCalledTimes(1);
    });
  }
});

describe("r6d stream headers survive body, cancellation and Studio projection", () => {
  it("yields a frozen headers-start before consuming a byte, with no trailer/body override", async () => {
    let pulls = 0;
    let answer: Response;
    const body = new ReadableStream<Uint8Array>({ pull(controller) {
      pulls += 1;
      answer.headers.set("x-agentcc-dispatched", "false");
      answer.headers.set("x-agentcc-request-id", "late-header");
      controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"partial"}}],"metadata":{"dispatched":false}}\n\n'));
      controller.close();
    } }, { highWaterMark: 0 });
    answer = new Response(body, { headers: HEADERS });
    // Disable deadline prefetch here; the following test covers the default deadline wrapper.
    const provider = core.createProviderFromModel(SPEC, { env: { AGENTCC_API_KEY: KEY, AGENTCC_BASE_URL: ROOT }, fetch: wire(() => answer), retry: false, timeoutMs: 0 });
    const iterator = provider.stream!(request())[Symbol.asyncIterator]();
    const first = await iterator.next();
    expect(first.value?.kind).toBe("model.stream.started");
    expect(pulls).toBe(0);
    assertEvidence(first.value);
    await iterator.next();
    expect(pulls).toBe(1);
    assertEvidence(first.value);
    await iterator.return?.();
  });
  it("default deadlines preserve capture even when their body prefetch mutates headers", async () => {
    let answer: Response;
    const body = new ReadableStream<Uint8Array>({ pull(controller) {
      answer.headers.set("x-agentcc-dispatched", "false");
      controller.enqueue(new TextEncoder().encode('data: [DONE]\n\n'));
      controller.close();
    } }, { highWaterMark: 0 });
    answer = new Response(body, { headers: HEADERS });
    const iterator = build(wire(() => answer)).stream!(request())[Symbol.asyncIterator]();
    const first = await iterator.next();
    expect(first.value?.kind).toBe("model.stream.started");
    assertEvidence(first.value);
    await iterator.return?.();
  });
  it("keeps initial evidence on a mid-stream ModelProviderHttpError despite body disagreement", async () => {
    const fetch = wire(() => new Response('data: {"error":{"code":503,"metadata":{"dispatched":false,"request_id":"body-id"}}}\n\n', { headers: HEADERS }));
    const error = await caught(() => invoke(build(fetch), "stream"));
    expect(error).toBeInstanceOf(ModelProviderHttpError);
    assertEvidence(error);
  });
  it("preserves the same request's snapshot on failed events after partial output and cancellation", async () => {
    const controller = new AbortController();
    const provider = build(wire(() => new Response('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n', { headers: HEADERS })));
    const events: ModelStreamEvent[] = [];
    const error = await caught(async () => {
      for await (const event of streamModelResponse(provider, request(controller.signal))) {
        events.push(event);
        if (event.kind === "model.stream.delta") controller.abort(new Error("r6d cancelled"));
      }
    });
    expect((error as Error).message).toContain("cancelled");
    const start = events.find(event => event.kind === "model.stream.started" && evidence(event));
    const failed = events.find(event => event.kind === "model.stream.failed");
    assertEvidence(start);
    expect(evidence(failed)).toBe(evidence(start));
    expect(modelStreamEventToJson(failed!).gatewayEvidence).toEqual(EVIDENCE);
  });
  it("Studio's shared workflow serializer retains only the typed transport evidence", () => {
    const event = { kind: "model.stream.started", gatewayEvidence: Object.freeze({ ...EVIDENCE }) } as ModelStreamEvent & Carrier;
    expect(modelStreamEventToJson(event)).toEqual({ kind: "model.stream.started", gatewayEvidence: EVIDENCE });
  });
  it("isolates simultaneous calls on the same provider", async () => {
    let count = 0;
    const fetch = wire(() => success("generate", { "x-agentcc-request-id": `request-${++count}`, "x-agentcc-dispatched": count === 1 ? "false" : "true" }));
    const provider = build(fetch);
    const [first, second] = await Promise.all([provider.generate(request()), provider.generate(request())]);
    expect(evidence(first)).toEqual({ dispatched: false, requestId: "request-1" });
    expect(evidence(second)).toEqual({ dispatched: true, requestId: "request-2" });
  });
});

describe("r6d unchanged policy controls", () => {
  for (const method of METHODS) {
    it.each(["managed_model_unpriced", "managed_model_ambiguous", "managed_resource_unsupported"])(`${method}: terminal r4 %s stays terminal even with false`, async code => {
      const fetch = wire(() => response(code === "managed_model_unpriced" ? 403 : 400, { ...ID, "x-agentcc-dispatched": "false" }, { error: { code } }));
      const error = await caught(() => invoke(build(fetch, policy()), method));
      expect(error).toMatchObject({ retry: "no-retry", replaySafe: false });
      expect(fetch).toHaveBeenCalledTimes(1);
    });
    it(`${method}: non-one-key HTTP errors do not acquire gateway authority from spoofed headers`, async () => {
      const provider = new ChatCompletionsCompatibleProvider({ id: "r6d-direct", model: "fixture", baseUrl: ROOT, fetch: wire(() => response(503)) });
      const error = await caught(() => invoke(provider, method));
      expect(error).toBeInstanceOf(ModelProviderHttpError);
      expect(evidence(error)).toBeUndefined();
      expect(gateway.isOneKeyFailoverForbidden(error)).toBe(false);
    });
  }
});
