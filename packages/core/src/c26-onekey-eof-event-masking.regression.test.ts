import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatCompletionsCompatibleProvider, createProviderFromModel } from "./models.js";
import { ModelProviderHttpError, isRefusedModelRequest, modelRequestDispatchState } from "./model-provider-http-error.js";
import { ModelStreamInterruptedError } from "./model-stream-integrity.js";
import {
  captureOneKeyGatewayDiagnosticMask, captureOneKeyGatewayEvidence, oneKeyGatewayEvidenceOf,
  oneKeyGatewayFailure, withOneKeyGatewayEvidence
} from "./one-key-gateway-evidence.js";
import { isOneKeyFailoverForbidden, resetOneKeyCatalogueCacheForTests } from "./one-key-gateway.js";
import { registerKnownSecretValuesSource, resetKnownSecretValuesSourcesForTests } from "./provider-secret-mask.js";
import { collectModelStream, modelStreamEventToJson } from "./streaming.js";
import { createRetryingModelProvider, modelErrorHttpStatus } from "./model-retry.js";
import { createProviderFailover } from "./harness-os/device/failover.js";
import { REQUEST } from "./t0-replay.fixture.js";
import type { ModelProvider, ModelResponse, ModelStreamEvent } from "./types.js";

// Public, deliberately synthetic fixtures only; every fetch is injected.
const ROOT = "https://f3-r2.example.invalid/v1";
const SENT = ["sk", "agentcc", 'f3-r2-public-sent+"slash\\fixture/only%25'].join("-");
const RAW = ` \t${SENT}\n `;
const ROTATED = ["sk", "agentcc", 'f3-r2-public-rotated+"slash\\fixture/only%25'].join("-");
const WATCHED = ["sk", "agentcc", 'f3-r2-public-watched+"slash\\fixture/only%25'].join("-");
const REGISTERED = 'f3-r2-public-registered+"slash\\fixture/only%25';
const NUMERIC = "1234567890123456";
const ORDINARY = "ordinary diagnostics; sk-unregistered-public-lookalike-only";
const VALUES = [RAW, SENT, ROTATED, WATCHED, REGISTERED, NUMERIC];
type Dispatch = "true" | "unknown" | "false";
type Mode = "generate" | "stream";

function spellings(value: string): string[] {
  const result = [value];
  for (let i = 0; i < 3; i++) result.push(JSON.stringify(result.at(-1)!).slice(1, -1));
  const encoded = encodeURIComponent(value);
  let lower = false;
  result.push(encoded, encoded.replace(/%[0-9A-F]{2}/g, (part) => part.toLowerCase()),
    encoded.replace(/%[0-9A-F]{2}/g, (part) => (lower = !lower) ? part.toLowerCase() : part));
  return [...new Set(result)];
}
const ECHO = VALUES.flatMap(spellings).join(" | ");
function headers(dispatch: Dispatch): Record<string, string> {
  return {
    "content-type": "text/event-stream", "x-agentcc-request-id": "f3-r2-request",
    "x-agentcc-client-request-id": "f3-r2-client",
    ...(dispatch === "unknown" ? {} : { "x-agentcc-dispatched": dispatch })
  };
}
function frame(value: unknown): string { return `data: ${JSON.stringify(value)}\n\n`; }
function diagnosticChunk(): Record<string, unknown> {
  return {
    [SENT]: ECHO,
    choices: [{ delta: { content: "" } }],
    ordinary: ORDINARY,
    echo: [ECHO, { [spellings(REGISTERED).at(3)!]: ECHO, numeric: Number(NUMERIC) }],
    ...Object.fromEntries(VALUES.flatMap(spellings).map((key) => [key, ECHO]))
  };
}
function gateway(response: () => Response) {
  const env = { AGENTCC_API_KEY: RAW, AGENTCC_BASE_URL: ROOT };
  registerKnownSecretValuesSource(() => [REGISTERED, NUMERIC]);
  const watchedEnv = { AGENTCC_API_KEY: WATCHED, AGENTCC_BASE_URL: ROOT };
  const watched = createProviderFromModel("futureagi:openai/gpt-4o-mini", {
    env: watchedEnv, retry: false, fetch: vi.fn<typeof fetch>().mockRejectedValue(new Error("unused fixture route"))
  });
  const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async (input, init) => {
    expect(String(input)).toBe(`${ROOT}/chat/completions`);
    expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${SENT}`);
    env.AGENTCC_API_KEY = ROTATED;
    return response();
  });
  const provider = createProviderFromModel("futureagi:openai/gpt-4o-mini", { env, fetch, retry: false });
  return { provider, fetch, watched, watchedEnv };
}

async function observe(provider: ModelProvider, mode: Mode = "stream", onEvent?: (event: ModelStreamEvent) => void) {
  const events: ModelStreamEvent[] = [];
  const copies: unknown[] = [];
  const eventJson: string[] = [];
  const traceJson: string[] = [];
  let response: ModelResponse | undefined;
  let error: unknown;
  try {
    response = mode === "generate" ? await provider.generate(REQUEST)
      : await collectModelStream(provider.stream!(REQUEST), { onEvent(event) {
        // Capture at the callback boundary, before later mutation or stream failure can hide a leak.
        events.push(event);
        copies.push(structuredClone(event), JSON.parse(JSON.stringify(event)));
        eventJson.push(JSON.stringify(event));
        traceJson.push(JSON.stringify(modelStreamEventToJson(event)));
        onEvent?.(event);
      } });
  } catch (reason) { error = reason; }
  return { response, error, events, copies, eventJson, traceJson };
}
function noEcho(value: unknown, forbidden: readonly string[] = VALUES.flatMap(spellings)): void {
  const seen = new Set<unknown>();
  const walk = (item: unknown): void => {
    if (typeof item === "string") {
      for (const spelling of forbidden) expect(item).not.toContain(spelling);
      return;
    }
    if (typeof item === "number") { walk(JSON.stringify(item)); return; }
    if (item === null || typeof item !== "object" || seen.has(item)) return;
    seen.add(item);
    for (const [key, child] of Object.entries(item)) { walk(key); walk(child); }
    if (item instanceof Error) {
      walk(String(item)); walk(item.message); walk(item.stack); walk(item.cause);
    }
  };
  walk(value);
}
function authority(error: unknown, dispatch: Dispatch): void {
  const evidence = oneKeyGatewayEvidenceOf(error);
  expect(evidence).toEqual({
    dispatched: dispatch === "true" ? true : dispatch === "false" ? false : "unknown",
    requestId: "f3-r2-request", clientRequestId: "f3-r2-client"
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

describe("C26 F3-R2 copied EOF diagnostics", () => {
  for (const fault of ["eof", "reader"] as const) for (const dispatch of ["true", "unknown", "false"] as const) {
    it(`${fault}, dispatch ${dispatch}: callbacks, detached copies and trace keys are masked before failure`, async () => {
      let release!: () => void;
      const rawObserved = new Promise<void>((resolve) => { release = resolve; });
      let pulls = 0;
      const chunk = diagnosticChunk();
      const inputBefore = JSON.stringify(chunk);
      const original = Object.freeze(new Error(ECHO, { cause: new Error(ECHO) }));
      const h = gateway(() => new Response(new ReadableStream<Uint8Array>({
        async pull(controller) {
          if (pulls++ === 0) { controller.enqueue(new TextEncoder().encode(frame(chunk))); return; }
          if (fault === "reader") { await rawObserved; controller.error(original); }
          else controller.close();
        }
      }, { highWaterMark: 0 }), { headers: headers(dispatch) }));
      const result = await observe(h.provider, "stream", (event) => { if (event.kind === "model.stream.raw") release(); });
      expect(result.response).toBeUndefined();
      expect(result.events.filter((event) => event.kind === "model.stream.raw")).toHaveLength(1);
      expect(result.error).toBeInstanceOf(fault === "eof" ? ModelStreamInterruptedError : Error);
      noEcho(result.events); noEcho(result.copies); noEcho(result.eventJson); noEcho(result.traceJson); noEcho(result.error);
      const raw = result.events.find((event) => event.kind === "model.stream.raw")!.raw as Record<string, unknown>;
      expect(raw.ordinary).toBe(ORDINARY);
      expect(JSON.stringify(raw)).toContain("[redacted]");
      expect(JSON.stringify(chunk)).toBe(inputBefore);
      if (fault === "reader") {
        expect((result.error as Error).cause).not.toBe(original);
        expect(original.message).toBe(ECHO);
        expect(oneKeyGatewayEvidenceOf(original)).toBeUndefined();
      }
      authority(result.error, dispatch);
      expect(result.events[0]!.gatewayEvidence).toBe(oneKeyGatewayEvidenceOf(result.error));
      expect(h.fetch).toHaveBeenCalledTimes(1);
      expect(h.watchedEnv.AGENTCC_API_KEY).toBe(WATCHED);
    });
  }

  it("withholds a diagnostic copy when a known spelling spans serialized fields", async () => {
    const seam = '"left":"public-a","right":"public-b"';
    registerKnownSecretValuesSource(() => [seam]);
    const h = gateway(() => new Response(frame({ choices: [], left: "public-a", right: "public-b" }), { headers: headers("true") }));
    const result = await observe(h.provider);
    expect(result.error).toBeInstanceOf(ModelStreamInterruptedError);
    expect(result.events.find((event) => event.kind === "model.stream.raw")!.raw).toBeUndefined();
    noEcho(result.events, [seam]); noEcho(result.copies, [seam]);
  });

  it("withholds raw diagnostics when a source becomes incomplete after header capture", async () => {
    let complete = true;
    registerKnownSecretValuesSource(() => ({ values: [], complete }));
    let sent = false;
    const h = gateway(() => new Response(new ReadableStream<Uint8Array>({ pull(controller) {
      if (sent) { controller.close(); return; }
      sent = true; complete = false;
      controller.enqueue(new TextEncoder().encode(frame({ choices: [], echo: ORDINARY })));
    } }, { highWaterMark: 0 }), { headers: headers("true") }));
    const result = await observe(h.provider);
    expect(result.error).toBeInstanceOf(Error);
    expect(result.events.find((event) => event.kind === "model.stream.raw")!.raw).toBeUndefined();
    noEcho(result.events, [ORDINARY]); noEcho(result.copies, [ORDINARY]); noEcho(result.traceJson, [ORDINARY]);
    expect(h.fetch).toHaveBeenCalledTimes(1);
  });

  for (const mode of ["generate", "stream"] as const) {
    it(`${mode}: genuine successful content and tool arguments still use the original parsing state`, async () => {
      const args = { answer: SENT, ordinary: ORDINARY };
      const chunk = {
        choices: [{ delta: { content: ECHO, tool_calls: [{ index: 0, id: "call-r2", function: { name: "fixture", arguments: JSON.stringify(args) } }] }, finish_reason: "tool_calls" }],
        diagnostic: ECHO
      };
      const h = gateway(() => new Response(frame(chunk) + "data: [DONE]\n\n", { headers: headers("true") }));
      const result = await observe(h.provider, mode);
      expect(result.error).toBeUndefined();
      expect(result.response!.content).toBe(ECHO);
      expect(result.response!.toolCalls![0]!.arguments).toEqual(args);
      if (mode === "stream") {
        expect(result.events.find((event) => event.kind === "model.stream.delta")!.content).toBe(ECHO);
        noEcho(result.events.filter((event) => event.kind === "model.stream.raw"));
      }
      expect(h.fetch).toHaveBeenCalledTimes(1);
    });
  }

  it("does not pattern-guess ordinary diagnostics or modify direct-vendor raw events", async () => {
    const plain = { choices: [], api_key: ORDINARY, nested: [{ note: "ordinary text" }] };
    const h = gateway(() => new Response(frame(plain), { headers: headers("true") }));
    const gatewayResult = await observe(h.provider);
    expect(gatewayResult.events.find((event) => event.kind === "model.stream.raw")!.raw).toEqual(plain);
    const chunk = diagnosticChunk();
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(frame(chunk), { headers: headers("true") }));
    const direct = new ChatCompletionsCompatibleProvider({ id: "direct-r2-fixture", model: "fixture", baseUrl: ROOT, fetch });
    const result = await observe(direct);
    expect(result.events.find((event) => event.kind === "model.stream.raw")!.raw).toEqual(chunk);
    expect(result.error).toBeInstanceOf(ModelStreamInterruptedError);
    expect(oneKeyGatewayEvidenceOf(result.error)).toBeUndefined();
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});

describe("C26 F3-R2 incomplete-source typed roots", () => {
  for (const mode of ["generate", "stream"] as const) for (const dispatch of ["true", "unknown", "false"] as const)
    for (const status of [429, 503, 500]) for (const fault of ["incomplete", "throwing"] as const) {
      it(`${mode}, ${dispatch}, ${status}, ${fault}: preserve status, refusal and identical evidence without diagnostics`, async () => {
        let complete = true;
        let incompleteReads = 0;
        registerKnownSecretValuesSource(() => {
          if (!complete) {
            incompleteReads++;
            if (fault === "throwing") throw new Error(ECHO);
          }
          return { values: [REGISTERED], complete };
        });
        let transportResponse!: Response;
        let sent = false;
        const h = gateway(() => {
          expect(complete).toBe(true);
          transportResponse = new Response(new ReadableStream<Uint8Array>({ pull(controller) {
            if (sent) { controller.close(); return; }
            sent = true; complete = false;
            controller.enqueue(new TextEncoder().encode(frame({ error: { code: status, message: `${ORDINARY} ${ECHO}` } })));
          } }, { highWaterMark: 0 }), { headers: headers(dispatch) });
          return transportResponse;
        });
        const result = await observe(h.provider, mode);
        expect(incompleteReads).toBeGreaterThan(0);
        expect(result.response).toBeUndefined();
        expect(result.error).toBeInstanceOf(ModelProviderHttpError);
        expect(modelErrorHttpStatus(result.error)).toBe(status);
        expect((result.error as ModelProviderHttpError).status).toBe(status);
        expect((result.error as ModelProviderHttpError).refused).toBe(status !== 500);
        expect(isRefusedModelRequest(result.error)).toBe(dispatch === "false" && status !== 500);
        expect((result.error as Error).cause).toBeUndefined();
        expect((result.error as Error).message).not.toContain(ORDINARY);
        noEcho(result.error); noEcho(result.events); noEcho(result.copies); noEcho(result.traceJson);
        authority(result.error, dispatch);
        expect(oneKeyGatewayEvidenceOf(result.error)).toBe(oneKeyGatewayEvidenceOf(transportResponse));
        if (mode === "stream") expect(result.events[0]!.gatewayEvidence).toBe(oneKeyGatewayEvidenceOf(result.error));
        expect(h.fetch).toHaveBeenCalledTimes(1);
      });
    }

  for (const fault of ["incomplete", "refusing"] as const) {
    it(`${fault}: reconstruction preserves an owned quota refusal=false and never copies unsafe fields or causes`, () => {
      const response = new Response(null, { headers: headers("false") });
      const evidence = captureOneKeyGatewayEvidence(response);
      captureOneKeyGatewayDiagnosticMask(response, () => {
        if (fault === "refusing") throw new Error(ECHO);
        return "[redacted]";
      });
      const original = withOneKeyGatewayEvidence(new ModelProviderHttpError(`out of credits ${ECHO}`, 429, 17, ECHO), evidence);
      Object.assign(original, { diagnostic: ECHO, cause: new Error(ECHO), [SENT]: ECHO });
      Object.freeze(original);
      const result = oneKeyGatewayFailure(original, evidence);
      expect(result).toBeInstanceOf(ModelProviderHttpError);
      expect(result).not.toBe(original);
      expect((result as ModelProviderHttpError).status).toBe(429);
      expect((result as ModelProviderHttpError).retryAfterMs).toBe(17);
      expect((result as ModelProviderHttpError).refused).toBe(false);
      expect(isRefusedModelRequest(result)).toBe(false);
      expect((result as Error).cause).toBeUndefined();
      expect((result as ModelProviderHttpError).errorType).toBeUndefined();
      expect(oneKeyGatewayEvidenceOf(result)).toBe(evidence);
      noEcho(result);
      expect(original.message).toContain(ECHO);
      expect(original.errorType).toBe(ECHO);
      expect(oneKeyGatewayFailure(original, undefined)).toBe(original);
    });
  }

  it("retains an already-owned safe typed error by identity", () => {
    const evidence = captureOneKeyGatewayEvidence(new Response(null, { headers: headers("false") }));
    const original = withOneKeyGatewayEvidence(new ModelProviderHttpError("ordinary refusal", 503), evidence);
    expect(oneKeyGatewayFailure(original, evidence)).toBe(original);
    expect(isRefusedModelRequest(original)).toBe(true);
  });

  for (const mode of ["generate", "stream"] as const) for (const dispatch of ["true", "unknown"] as const) {
    it(`${mode}, ${dispatch}: incomplete sources cannot reopen retry or failover`, async () => {
      let complete = true;
      registerKnownSecretValuesSource(() => ({ values: [], complete }));
      let sent = false;
      const h = gateway(() => new Response(new ReadableStream<Uint8Array>({ pull(controller) {
        if (sent) { controller.close(); return; }
        sent = true; complete = false;
        controller.enqueue(new TextEncoder().encode(frame({ error: { code: 503, message: ECHO } })));
      } }, { highWaterMark: 0 }), { headers: headers(dispatch) }));
      const sleep = vi.fn<(ms: number) => Promise<void>>().mockResolvedValue(undefined);
      const onRetry = vi.fn();
      const onFailover = vi.fn();
      const fallback = vi.fn().mockResolvedValue({ content: "fallback" });
      const backup: ModelProvider = {
        id: "f3-r2:backup", supports: ["text"], generate: fallback,
        async *stream() { fallback(); yield { kind: "model.stream.completed", response: { content: "fallback" } }; }
      };
      const retrying = createRetryingModelProvider(h.provider, {
        maxRetries: 1, baseDelayMs: 0, maxDelayMs: 0, sleep, onRetry,
        isTransient: () => true, isAdditionalReplaySafe: () => true
      });
      const provider = createProviderFailover({ providers: [retrying, backup], isHardFailure: () => true, onFailover });
      const result = await observe(provider, mode);
      expect(result.error).toBeInstanceOf(ModelProviderHttpError);
      authority(result.error, dispatch);
      noEcho(result.error);
      expect(h.fetch).toHaveBeenCalledTimes(1);
      expect(sleep).not.toHaveBeenCalled(); expect(onRetry).not.toHaveBeenCalled();
      expect(onFailover).not.toHaveBeenCalled(); expect(fallback).not.toHaveBeenCalled();
    });
  }
});
