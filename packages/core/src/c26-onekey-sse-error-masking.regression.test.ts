import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatCompletionsCompatibleProvider, createProviderFromModel } from "./models.js";
import { ModelProviderHttpError, modelRequestDispatchState } from "./model-provider-http-error.js";
import { ModelStreamInterruptedError } from "./model-stream-integrity.js";
import { oneKeyGatewayEvidenceOf } from "./one-key-gateway-evidence.js";
import { isOneKeyFailoverForbidden, resetOneKeyCatalogueCacheForTests } from "./one-key-gateway.js";
import { registerKnownSecretValuesSource, resetKnownSecretValuesSourcesForTests } from "./provider-secret-mask.js";
import { createRetryingModelProvider } from "./model-retry.js";
import { createProviderFailover } from "./harness-os/device/failover.js";
import { REQUEST } from "./t0-replay.fixture.js";
import type { ModelProvider, ModelResponse, ModelStreamEvent } from "./types.js";

// Public synthetic fixtures only. All transport calls are injected; no network is used.
const ROOT = "https://f3-mask.example.invalid/v1";
const SENT = 'sk-agentcc-f3-public+"slash\\fixture/only%25';
const RAW = ` \t${SENT}\n `;
const ROTATED = "sk-agentcc-f3-public-rotated-fixture-only";
const WATCHED = "sk-agentcc-f3-public-watched-fixture-only";
const REGISTERED = 'f3-registered-public+"secret\\fixture/only';
const FALLBACK: ModelResponse = { content: "fallback" };
type Dispatch = "true" | "unknown" | "false";
type Mode = "generate" | "stream";

function spellings(value: string): string[] {
  const values = [value];
  for (let i = 0; i < 3; i++) values.push(JSON.stringify(values.at(-1)!).slice(1, -1));
  const encoded = encodeURIComponent(value);
  values.push(encoded, encoded.replace(/%[0-9A-F]{2}/g, (escape) => escape.toLowerCase()));
  let lower = false;
  values.push(encoded.replace(/%[0-9A-F]{2}/g, (escape) => (lower = !lower) ? escape.toLowerCase() : escape));
  return [...new Set(values)];
}
const VALUES = [SENT, RAW, ROTATED, WATCHED, REGISTERED];
const ECHO = VALUES.flatMap(spellings).join(" | ");
function headers(dispatch: Dispatch, sse = true): Record<string, string> {
  return {
    "content-type": sse ? "text/event-stream" : "application/json",
    "x-agentcc-request-id": "f3-request",
    "x-agentcc-client-request-id": "f3-client",
    ...(dispatch === "unknown" ? {} : { "x-agentcc-dispatched": dispatch })
  };
}
function errorBody(status: number): string {
  return JSON.stringify({ error: { code: status, message: ECHO }, [SENT]: { [spellings(REGISTERED).at(2)!]: ECHO } });
}
function sseError(dispatch: Dispatch, status = 503): Response {
  return new Response(`data: ${errorBody(status)}\n\n`, { headers: headers(dispatch) });
}
function gateway(response: () => Response) {
  const env = { AGENTCC_API_KEY: RAW, AGENTCC_BASE_URL: ROOT };
  registerKnownSecretValuesSource(() => [REGISTERED]);
  // A second route registers a watched env without sending anything.
  const watched = createProviderFromModel("futureagi:openai/gpt-4o-mini", {
    env: { AGENTCC_API_KEY: WATCHED, AGENTCC_BASE_URL: ROOT }, retry: false,
    fetch: vi.fn<typeof fetch>().mockRejectedValue(new Error("unused synthetic route"))
  });
  const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async (input, init) => {
    expect(String(input)).toBe(`${ROOT}/chat/completions`);
    expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${SENT}`);
    // Rotate after dispatch, before either response parsing or error construction.
    env.AGENTCC_API_KEY = ROTATED;
    return response();
  });
  const provider = createProviderFromModel("futureagi:openai/gpt-4o-mini", { env, fetch, retry: false });
  return { provider, fetch, watched };
}
async function run(provider: ModelProvider, mode: Mode): Promise<{
  error?: unknown; response?: ModelResponse; events: ModelStreamEvent[];
}> {
  const events: ModelStreamEvent[] = [];
  try {
    if (mode === "generate") return { response: await provider.generate(REQUEST), events };
    let response: ModelResponse | undefined;
    for await (const event of provider.stream!(REQUEST)) {
      events.push(event);
      if (event.kind === "model.stream.completed") response = event.response;
    }
    return { response, events };
  } catch (error) { return { error, events }; }
}
function noSecrets(error: unknown, values: readonly string[] = VALUES): void {
  expect(error).toBeInstanceOf(Error);
  const pending: unknown[] = [error];
  const seen = new Set<unknown>();
  while (pending.length > 0) {
    const item = pending.shift();
    if (seen.has(item)) continue;
    seen.add(item);
    if (item === null || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    const fields = Object.fromEntries(Object.entries(record));
    const inspection = [String(item), String(record.message ?? ""), String(record.stack ?? ""), JSON.stringify(fields)];
    for (const value of values.flatMap(spellings)) for (const text of inspection) expect(text).not.toContain(value);
    pending.push(record.cause);
    if (Array.isArray(record.errors)) pending.push(...record.errors);
  }
}
function authority(error: unknown, dispatch: Dispatch): void {
  const evidence = oneKeyGatewayEvidenceOf(error);
  expect(evidence).toEqual({
    dispatched: dispatch === "true" ? true : dispatch === "false" ? false : "unknown",
    requestId: "f3-request", clientRequestId: "f3-client"
  });
  expect(Object.isFrozen(evidence)).toBe(true);
  expect((error as { gatewayEvidence?: unknown }).gatewayEvidence).toBe(evidence);
  expect(modelRequestDispatchState(error)).toBe(evidence!.dispatched);
  expect(isOneKeyFailoverForbidden(error)).toBe(dispatch !== "false");
}

afterEach(() => {
  resetOneKeyCatalogueCacheForTests();
  resetKnownSecretValuesSourcesForTests();
  vi.restoreAllMocks();
});

describe("C26 F3 gateway response diagnostic masking", () => {
  for (const mode of ["generate", "stream"] as const) for (const dispatch of ["true", "unknown", "false"] as const) {
    for (const status of [429, 503]) {
      it(`${mode} SSE status ${status}, dispatch ${dispatch}: typed, masked, rotated credential snapshot`, async () => {
        const h = gateway(() => sseError(dispatch, status));
        const result = await run(h.provider, mode);
        expect(result.response).toBeUndefined();
        expect(result.error).toBeInstanceOf(ModelProviderHttpError);
        expect((result.error as ModelProviderHttpError).status).toBe(status);
        expect((result.error as ModelProviderHttpError).refused).toBe(true);
        expect((result.error as Error).message).toContain("[redacted]");
        expect((result.error as Error).cause).toBeUndefined();
        noSecrets(result.error);
        authority(result.error, dispatch);
        expect(h.fetch).toHaveBeenCalledTimes(1);
        expect(h.watched.id).toBe("futureagi:openai/gpt-4o-mini");
        expect(result.events.some((event) => event.kind === "model.stream.raw")).toBe(false);
        if (mode === "stream") expect(result.events[0]?.gatewayEvidence).toBe(oneKeyGatewayEvidenceOf(result.error));
      });
    }
    for (const fault of ["malformed", "eof", "shape", "reader"] as const) {
      it(`${mode} ${fault}, dispatch ${dispatch}: no diagnostic or causal secret`, async () => {
        const original = Object.freeze(Object.assign(new Error(`outer ${ECHO}`, { cause: new Error(ECHO) }), { diagnostic: ECHO }));
        const h = gateway(() => {
          if (fault === "reader") return new Response(new ReadableStream<Uint8Array>({ start(controller) { controller.error(original); } }), { headers: headers(dispatch, mode === "stream") });
          const data = fault === "malformed" ? `{"${SENT}" garbage ${ECHO}`
            : fault === "shape" ? JSON.stringify([ECHO])
            : JSON.stringify({ choices: [{ delta: { content: "" } }], echo: ECHO });
          // EOF is an actual SSE stream in either API, not a made-up JSON success.
          const sse = mode === "stream" || fault === "eof";
          return new Response(sse ? `data: ${data}\n\n` : fault === "shape" ? "null" : data, { headers: headers(dispatch, sse) });
        });
        const result = await run(h.provider, mode);
        expect(result.response).toBeUndefined();
        noSecrets(result.error);
        authority(result.error, dispatch);
        if (fault === "eof") expect(result.error).toBeInstanceOf(ModelStreamInterruptedError);
        if (fault === "reader") {
          expect((result.error as Error).cause).not.toBe(original);
          expect(original.message).toContain(SENT);
          expect(oneKeyGatewayEvidenceOf(original)).toBeUndefined();
        }
        expect(h.fetch).toHaveBeenCalledTimes(1);
      });
    }
  }

  for (const dispatch of ["true", "unknown", "false"] as const) {
    it(`generate JSON error envelope, dispatch ${dispatch}: preserve payload status`, async () => {
      const h = gateway(() => new Response(errorBody(503), { headers: headers(dispatch, false) }));
      const result = await run(h.provider, "generate");
      expect(result.error).toBeInstanceOf(ModelProviderHttpError);
      expect((result.error as ModelProviderHttpError).status).toBe(503);
      noSecrets(result.error);
      authority(result.error, dispatch);
    });
  }

  for (const mode of ["generate", "stream"] as const) for (const dispatch of ["true", "unknown"] as const) {
    it(`${mode}, dispatch ${dispatch}: explicit permissive retry and failover cannot resend`, async () => {
      const h = gateway(() => sseError(dispatch));
      const sleep = vi.fn<(ms: number) => Promise<void>>().mockResolvedValue(undefined);
      const onRetry = vi.fn();
      const onFailover = vi.fn();
      const fallback = vi.fn().mockResolvedValue(FALLBACK);
      const backup: ModelProvider = {
        id: "f3:backup", supports: ["text"], generate: fallback,
        async *stream() { fallback(); yield { kind: "model.stream.completed", response: FALLBACK }; }
      };
      const retrying = createRetryingModelProvider(h.provider, {
        maxRetries: 1, baseDelayMs: 0, maxDelayMs: 0, sleep, onRetry,
        isTransient: () => true, isAdditionalReplaySafe: () => true
      });
      const provider = createProviderFailover({ providers: [retrying, backup], isHardFailure: () => true, onFailover });
      const result = await run(provider, mode);
      expect(result.error).toBeInstanceOf(ModelProviderHttpError);
      noSecrets(result.error);
      authority(result.error, dispatch);
      expect(h.fetch).toHaveBeenCalledTimes(1);
      expect(sleep).not.toHaveBeenCalled();
      expect(onRetry).not.toHaveBeenCalled();
      expect(onFailover).not.toHaveBeenCalled();
      expect(fallback).not.toHaveBeenCalled();
    });
  }

  for (const mode of ["generate", "stream"] as const) {
    it(`${mode}: malformed tool arguments mask diagnostics without changing valid content`, async () => {
      const args = `"${SENT}" garbage`;
      const h = gateway(() => mode === "generate"
        ? new Response(JSON.stringify({ choices: [{ message: { content: "safe output", tool_calls: [{ id: "call-f3", type: "function", function: { name: "fixture", arguments: args } }] } }] }), { headers: headers("false", false) })
        : new Response(`data: ${JSON.stringify({ choices: [{ delta: { content: "safe output", tool_calls: [{ index: 0, id: "call-f3", function: { name: "fixture", arguments: args } }] }, finish_reason: "tool_calls" }] })}\n\ndata: [DONE]\n\n`, { headers: headers("false") }));
      const result = await run(h.provider, mode);
      expect(result.error).toBeUndefined();
      expect(result.response?.content).toBe("safe output");
      const diagnostic = result.response?.toolCalls?.[0]?.argumentsError;
      expect(typeof diagnostic).toBe("string");
      for (const spelling of VALUES.flatMap(spellings)) expect(diagnostic).not.toContain(spelling);
      expect(result.response?.toolCalls?.[0]?.name).toBe("fixture");
    });
  }
});

describe("C26 F3 direct-vendor twins", () => {
  for (const dispatch of ["true", "unknown", "false"] as const) {
    it(`direct SSE ${dispatch}: no gateway authority; known-secret mask only`, async () => {
      registerKnownSecretValuesSource(() => [REGISTERED]);
      const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(`data: ${JSON.stringify({ error: { code: 503, message: `${SENT} ${REGISTERED}` } })}\n\n`, { headers: headers(dispatch) }));
      const provider = new ChatCompletionsCompatibleProvider({ id: "direct-fixture", model: "fixture", baseUrl: ROOT, fetch });
      const result = await run(provider, "stream");
      expect(result.error).toBeInstanceOf(ModelProviderHttpError);
      expect((result.error as ModelProviderHttpError).status).toBe(503);
      expect((result.error as ModelProviderHttpError).refused).toBe(true);
      noSecrets(result.error, [REGISTERED]);
      expect((result.error as Error).message).toContain(JSON.stringify(SENT).slice(1, -1));
      expect(oneKeyGatewayEvidenceOf(result.error)).toBeUndefined();
      expect(modelRequestDispatchState(result.error)).toBeUndefined();
      expect(isOneKeyFailoverForbidden(result.error)).toBe(false);
      expect(fetch).toHaveBeenCalledTimes(1);
    });
  }
  for (const mode of ["generate", "stream"] as const) {
    it(`direct ${mode}: unregistered reader reason retains identity`, async () => {
      const original = Object.freeze(new Error(SENT, { cause: new Error(SENT) }));
      const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => new Response(new ReadableStream<Uint8Array>({ start(controller) { controller.error(original); } }), { headers: headers("true", mode === "stream") }));
      const provider = new ChatCompletionsCompatibleProvider({ id: "direct-fixture", model: "fixture", baseUrl: ROOT, fetch });
      const result = await run(provider, mode);
      expect(result.error).toBe(original);
      expect(oneKeyGatewayEvidenceOf(result.error)).toBeUndefined();
      expect(isOneKeyFailoverForbidden(result.error)).toBe(false);
    });
  }
  it("direct generate: an unexpected SSE body remains a JSON parse failure", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(sseError("true"));
    const provider = new ChatCompletionsCompatibleProvider({ id: "direct-fixture", model: "fixture", baseUrl: ROOT, fetch });
    const result = await run(provider, "generate");
    expect(result.error).toBeInstanceOf(SyntaxError);
    expect(oneKeyGatewayEvidenceOf(result.error)).toBeUndefined();
  });
});
