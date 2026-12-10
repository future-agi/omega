import { afterEach, describe, expect, it, vi } from "vitest";
import { createProviderFromModel, withModelProviderOperationDeadline } from "./models.js";
import { modelRouter } from "./framework.js";
import { oneKeyGatewayRoute, resetOneKeyCatalogueCacheForTests } from "./one-key-gateway.js";
import { createOneKeyGatewayReplayScope, isOneKeyReplayForbidden, oneKeyGatewayEvidenceOf } from "./one-key-gateway-evidence.js";
import { modelRequestDispatchState } from "./model-provider-http-error.js";
import { resetKnownSecretValuesSourcesForTests } from "./provider-secret-mask.js";
import type { ModelProvider, ModelRequest, ModelResponse } from "./types.js";

// C2 reset cross-product is in the matrix. These schedules pin header-time release and
// provenance across successful-body resets, cancellation and shipped deadline adapters.
const ROOT = "https://fix4c-body.example.invalid/v1";
const KEY = ["sk", "agentcc", "fix4c-public-synthetic-key"].join("-");
const env = () => ({ AGENTCC_API_KEY: KEY, AGENTCC_BASE_URL: ROOT });
const EVIDENCE = ["true", "unknown", "false", "missing", "false, true"] as const;
type Evidence = (typeof EVIDENCE)[number];
const headers = (evidence: Evidence) => ({ "content-type": "application/json", "x-agentcc-request-id": "fix4c-body",
  ...(evidence === "missing" ? {} : { "x-agentcc-dispatched": evidence }) });
function request(signal: AbortSignal): ModelRequest {
  return { agent: { name: "fix4c", instructions: "", model: "fix4c" }, messages: [], tools: [], modalities: ["text"], signal };
}
function deferred() { let resolve!: () => void; return { promise: new Promise<void>((r) => { resolve = r; }), resolve: () => resolve() }; }
async function caught(work: () => Promise<unknown>): Promise<unknown> { try { await work(); return undefined; } catch (error) { return error; } }
function route(fetch: typeof globalThis.fetch, retry: false | { sleep: (ms: number) => Promise<void> } = false) {
  const selected = oneKeyGatewayRoute("futureagi:openai/gpt-4o-mini", { env: env() }, () => undefined);
  if (selected === undefined) throw new Error("Synthetic managed route was not selected.");
  return selected.fetch(fetch, retry);
}
function owned(error: unknown, evidence: Evidence = "false") {
  expect(error).toBeDefined();
  expect(isOneKeyReplayForbidden(error)).toBe(true);
  expect(modelRequestDispatchState(error, true)).toBe(evidence === "true" ? true : evidence === "false" ? false : "unknown");
  expect(isOneKeyReplayForbidden(new Error("causal carrier", { cause: error }))).toBe(true);
  expect(isOneKeyReplayForbidden(new AggregateError([new Error("unrelated"), error]))).toBe(true);
}
function send(fetch: typeof globalThis.fetch) { return fetch(ROOT + "/chat/completions", { method: "POST", body: "{}" }); }
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); resetOneKeyCatalogueCacheForTests(); resetKnownSecretValuesSourcesForTests(); });

describe("FIX4f authoritative false headers release replay independently of body completion", () => {
  for (const evidence of EVIDENCE) {
    it(`${evidence}: only exact false releases at headers, data chunk and EOF`, async () => {
      let body!: ReadableStreamDefaultController<Uint8Array>;
      const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(new ReadableStream<Uint8Array>({
        start(controller) { body = controller; }
      }, { highWaterMark: 0 }), { headers: headers(evidence) }));
      const scope = createOneKeyGatewayReplayScope();
      const response = await scope.run(() => send(route(fetch)));
      const atHeaders = scope.failure(new Error("header-time replacement"));
      if (evidence !== "false") owned(atHeaders, evidence);
      else expect(isOneKeyReplayForbidden(atHeaders)).toBe(false);
      expect(scope.run(() => isOneKeyReplayForbidden(undefined))).toBe(evidence !== "false");
      const reader = response.body!.getReader();
      body.enqueue(new TextEncoder().encode("{}"));
      expect((await reader.read()).done).toBe(false);
      expect(scope.run(() => isOneKeyReplayForbidden(undefined))).toBe(evidence !== "false");
      body.close();
      expect((await reader.read()).done).toBe(true);
      reader.releaseLock();
      expect(scope.run(() => isOneKeyReplayForbidden(undefined))).toBe(evidence !== "false");
      // Completing the response cannot alter an already-published deadline/error snapshot.
      expect(isOneKeyReplayForbidden(atHeaders)).toBe(evidence !== "false");
      expect(fetch).toHaveBeenCalledTimes(1);
    });

    it(`${evidence}: reset carries immutable header provenance outside the scope`, async () => {
      let body!: ReadableStreamDefaultController<Uint8Array>;
      const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(new ReadableStream<Uint8Array>({
        start(controller) { body = controller; }
      }, { highWaterMark: 0 }), { headers: headers(evidence) }));
      const scope = createOneKeyGatewayReplayScope();
      const response = await scope.run(() => send(route(fetch)));
      const reader = response.body!.getReader();
      body.enqueue(new TextEncoder().encode('{"choices":['));
      expect((await reader.read()).done).toBe(false);
      const failure = caught(() => reader.read());
      body.error(Object.assign(new Error("synthetic body reset"), { code: "ECONNRESET" }));
      const error = await failure;
      expect(error).toBeDefined();
      if (evidence !== "false") owned(error, evidence);
      else expect(isOneKeyReplayForbidden(error)).toBe(false);
      expect(scope.run(() => isOneKeyReplayForbidden(undefined))).toBe(evidence !== "false");
      if (evidence === "false") {
        const snapshot = oneKeyGatewayEvidenceOf(error)!;
        expect(Object.isFrozen(snapshot)).toBe(true);
        expect(snapshot.replayForbidden).toBeUndefined();
        expect(JSON.stringify(snapshot)).not.toContain("replayForbidden");
      }
      reader.releaseLock();
      expect(fetch).toHaveBeenCalledTimes(1);
    });
  }

  for (const when of ["before-read", "pending-read"] as const) it(`cancel/${when}: cancellation cannot revoke already received false proof`, async () => {
    const entered = deferred();
    const cancel = vi.fn();
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(new ReadableStream<Uint8Array>({
      pull() { entered.resolve(); }, cancel
    }, { highWaterMark: 0 }), { headers: headers("false") }));
    const scope = createOneKeyGatewayReplayScope();
    const response = await scope.run(() => send(route(fetch)));
    const reader = response.body!.getReader();
    const pending = when === "pending-read" ? reader.read() : undefined;
    if (pending !== undefined) await entered.promise;
    await reader.cancel("synthetic cancellation");
    if (pending !== undefined) expect((await pending).done).toBe(true);
    reader.releaseLock();
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(scope.run(() => isOneKeyReplayForbidden(undefined))).toBe(false);
    expect(isOneKeyReplayForbidden(scope.failure(new Error("cancellation replacement")))).toBe(false);
  });

  for (const status of [204, 304]) it(`null body/${status}: a complete bodyless false response releases only its own attempt`, async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(null, { status, headers: headers("false") }));
    const scope = createOneKeyGatewayReplayScope();
    const response = await scope.run(() => send(route(fetch)));
    expect(response.body).toBeNull();
    expect(scope.run(() => isOneKeyReplayForbidden(undefined))).toBe(false);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  for (const state of ["consumed", "locked"] as const) it(`unavailable body/${state}: unreadability cannot revoke false headers`, async () => {
    const response = new Response("{}", { headers: headers("false") });
    const reader = state === "locked" ? response.body!.getReader() : undefined;
    if (state === "consumed") await response.text();
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(response);
    const scope = createOneKeyGatewayReplayScope();
    try {
      const error = await caught(() => scope.run(async () => { const answer = await send(route(fetch)); await answer.text(); }));
      expect(error).toBeDefined();
      expect(isOneKeyReplayForbidden(error)).toBe(false);
      expect(scope.run(() => isOneKeyReplayForbidden(undefined))).toBe(false);
    } finally { reader?.releaseLock(); }
  });

  it("a final internal resend stays terminal even when its false success body completes", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: { code: "managed_credits_insufficient", metadata: {
        limit_source: "agentcc_in_flight", remedy_hint: "retry" } } }), { status: 402, headers: { ...headers("false"), "retry-after": "0" } }))
      .mockResolvedValueOnce(new Response("{}", { headers: headers("false") }));
    const scope = createOneKeyGatewayReplayScope();
    const sleep = vi.fn<(ms: number) => Promise<void>>().mockResolvedValue(undefined);
    const response = await scope.run(() => send(route(fetch, { sleep })));
    expect(await response.text()).toBe("{}");
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(scope.run(() => isOneKeyReplayForbidden(undefined))).toBe(true);
    owned(scope.failure(new Error("final response processing error")));
  });
});

async function invoke(provider: ModelProvider, operation: "generate" | "live", input: ModelRequest): Promise<ModelResponse | undefined> {
  if (operation === "generate") return provider.generate(input);
  let response: ModelResponse | undefined;
  for await (const event of provider.stream!(input)) if (event.kind === "model.stream.completed") response = event.response;
  return response;
}

describe.each(["generate", "live"] as const)("FIX4c shipped adapter success-body boundaries / %s", (operation) => {
  for (const boundary of ["idle", "wall", "operation", "caller"] as const) {
    for (const direct of [false, true]) it(`${boundary}/${direct ? "direct" : "managed"}: false headers do not veto replacement errors`, async () => {
      vi.useFakeTimers();
      const entered = deferred();
      let body!: ReadableStreamDefaultController<Uint8Array>;
      const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(new ReadableStream<Uint8Array>({
        start(controller) { body = controller; }, pull() { entered.resolve(); }
      }, { highWaterMark: 0 }), { headers: { ...headers("false"), "content-type": operation === "live" ? "text/event-stream" : "application/json" } }));
      const caller = new AbortController();
      const physical = createProviderFromModel(direct ? "openai:gpt-4o-mini" : "futureagi:openai/gpt-4o-mini", {
        env: direct ? { OPENAI_API_KEY: "fix4c-public-direct-fixture" } : env(), fetch, retry: false,
        timeoutMs: boundary === "idle" ? 10 : 0, totalTimeoutMs: boundary === "wall" ? 10 : 0
      });
      const primary = boundary === "operation" ? withModelProviderOperationDeadline(physical, 10) : physical;
      const paid = { id: "paid-backup", supports: ["text"] as const, generate: vi.fn<ModelProvider["generate"]>().mockResolvedValue({ content: "backup" }) };
      const provider = modelRouter({ providers: [primary, paid], streamLive: operation === "live", fallbackOnError: true });
      const pending = invoke(provider, operation, request(caller.signal)).then(
        (response) => ({ ok: true as const, response }), (error: unknown) => ({ ok: false as const, error }));
      try {
        await Promise.race([entered.promise, pending]);
        if (boundary === "caller") {
          const reason = new DOMException("synthetic caller cancellation", "AbortError");
          caller.abort(reason);
          body.error(reason);
        } else await vi.advanceTimersByTimeAsync(11);
        const result = await pending;
        if (boundary === "caller") {
          expect(result.ok).toBe(false);
          if (result.ok) throw new Error("Unexpected replay after caller cancellation.");
          expect(isOneKeyReplayForbidden(result.error)).toBe(false);
          expect(paid.generate).not.toHaveBeenCalled();
        } else {
          expect(result.ok).toBe(true);
          if (result.ok) expect(result.response?.content).toBe("backup");
          expect(paid.generate).toHaveBeenCalledTimes(1);
        }
        expect(fetch).toHaveBeenCalledTimes(1);
      } finally { try { body.error(new Error("synthetic fixture cleanup")); } catch { /* already errored/cancelled */ } }
    });
  }

  it("complete non-final false success body permits adapter-error fallback, rather than withholding every response", async () => {
    // Invalid JSON or a stream without a finish marker fails only AFTER HTTP EOF. It is not a body reset.
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(operation === "live" ? ": complete heartbeat\n\n" : "{", {
      headers: { ...headers("false"), "content-type": operation === "live" ? "text/event-stream" : "application/json" }
    }));
    const physical = createProviderFromModel("futureagi:openai/gpt-4o-mini", { env: env(), fetch, retry: false, timeoutMs: 0 });
    const paid = { id: "paid-backup", supports: ["text"] as const, generate: vi.fn<ModelProvider["generate"]>().mockResolvedValue({ content: "backup" }) };
    const result = await invoke(modelRouter({ providers: [physical, paid], streamLive: operation === "live", fallbackOnError: true }), operation, request(new AbortController().signal));
    expect(result?.content).toBe("backup");
    expect(paid.generate).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
