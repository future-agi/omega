import { afterEach, describe, expect, it, vi } from "vitest";
import { createProviderFromModel } from "./models.js";
import { modelRouter } from "./framework.js";
import { createProviderFailover } from "./harness-os/device/failover.js";
import { createRetryingModelProvider, type ModelRetryOptions } from "./model-retry.js";
import { createRunCappedModelProvider, createSpendBudgetedModelProvider, createSpendBudgetLedger, type OmegaSpendLedgerEvent } from "./spend-budget.js";
import { isOneKeyReplayForbidden, oneKeyGatewayEvidenceOf } from "./one-key-gateway-evidence.js";
import { modelRequestDispatchState } from "./model-provider-http-error.js";
import { isOneKeyFailoverForbidden, OneKeyGatewayError, resetOneKeyCatalogueCacheForTests } from "./one-key-gateway.js";
import { resetKnownSecretValuesSourcesForTests } from "./provider-secret-mask.js";
import type { ModelProvider, ModelRequest } from "./types.js";

// Only synthetic configuration and injected transport. No network or durable sink is used.
const ROOT = "https://fix4d.example.invalid/v1";
const KEY = ["sk", "agentcc", "fix4d-public-fixture"].join("-");
const request = (): ModelRequest => ({ agent: { name: "fix4d", instructions: "", model: "fix4d" },
  messages: [{ role: "user", content: "hello" }], modalities: ["text"], tools: [], maxOutputTokens: 16,
  signal: new AbortController().signal });
type Mode = "generate" | "stream";
type Budget = "shared" | "run";
function leaf(fetch: typeof globalThis.fetch, route: "gateway" | "catalogue" | "direct" = "gateway"): ModelProvider {
  return createProviderFromModel(route === "gateway" ? "futureagi:openai/gpt-4o-mini" : "openai:gpt-4o-mini", {
    env: route === "direct" ? { OPENAI_API_KEY: "public-direct-fixture" } : { AGENTCC_API_KEY: KEY, AGENTCC_BASE_URL: ROOT },
    ...(route === "catalogue" ? { oneKey: true } : {}), fetch, retry: false, timeoutMs: 0
  });
}
function policy() {
  return { maxRetries: 1, baseDelayMs: 0, maxDelayMs: 0,
    sleep: vi.fn<(ms: number) => Promise<void>>().mockResolvedValue(undefined),
    isTransient: vi.fn(() => true), isAdditionalReplaySafe: vi.fn(() => true),
    onRetry: vi.fn<NonNullable<ModelRetryOptions["onRetry"]>>() } satisfies ModelRetryOptions;
}
function budgeted(provider: ModelProvider, kind: Budget, onSettle: () => Promise<void>) {
  const ledger = createSpendBudgetLedger({ policy: { maxRunTokens: 1_000_000, maxRunUsd: 10,
    reserveOutputTokens: 16, priceTable: { [provider.id]: { inputPerMillionUsd: 1, outputPerMillionUsd: 2 } } }, onSettle });
  const events: OmegaSpendLedgerEvent[] = [];
  ledger.subscribe((event) => { events.push(event); });
  return { provider: kind === "shared" ? createSpendBudgetedModelProvider(provider, ledger) : createRunCappedModelProvider(provider, ledger), ledger, events };
}
function success(mode: Mode, dispatched: string | undefined): Response {
  const headers = { ...(dispatched === undefined ? {} : { "x-agentcc-dispatched": dispatched }), "x-agentcc-request-id": "physical-chat" };
  const usage = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 };
  return mode === "generate"
    ? Response.json({ choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "ok" } }], usage }, { headers })
    : new Response(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }], usage })}\n\ndata: [DONE]\n\n`, {
      headers: { ...headers, "content-type": "text/event-stream" }
    });
}
async function invoke(provider: ModelProvider, mode: Mode, input = request()): Promise<void> {
  if (mode === "generate") { await provider.generate(input); return; }
  for await (const _event of provider.stream!(input)) { /* drain through settlement */ }
}
async function failure(work: () => Promise<unknown>): Promise<unknown> {
  try { await work(); return undefined; } catch (error) { return error; }
}
afterEach(() => { vi.restoreAllMocks(); resetOneKeyCatalogueCacheForTests(); resetKnownSecretValuesSourcesForTests(); });

describe("FIX4d retry owns authority through shipped post-send settlement wrappers", () => {
  for (const mode of ["generate", "stream"] as const) for (const kind of ["shared", "run"] as const) {
    for (const dispatched of ["true", undefined]) for (const reasonKind of ["error", "frozen", "primitive"] as const) {
      it(`${mode}/${kind}/${dispatched ?? "unknown"}/${reasonKind}: replacement cannot authorize a second send`, async () => {
        const reason = reasonKind === "primitive" ? "synthetic settlement failed"
          : reasonKind === "frozen" ? Object.freeze(new Error("synthetic settlement failed")) : new Error("synthetic settlement failed");
        const transport = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => success(mode, dispatched));
        let settlements = 0;
        const onSettle = vi.fn(async () => { if (++settlements === 1) throw reason; });
        const budget = budgeted(leaf(transport), kind, onSettle);
        const hooks = policy();
        const error = await failure(() => invoke(createRetryingModelProvider(budget.provider, hooks), mode));
        expect(error).toBeDefined();
        expect(isOneKeyReplayForbidden(error)).toBe(true);
        expect(modelRequestDispatchState(error, true)).toBe(dispatched === "true" ? true : "unknown");
        expect(oneKeyGatewayEvidenceOf(error)?.requestId).toBe("physical-chat");
        expect(isOneKeyReplayForbidden(new Error("outer", { cause: error }))).toBe(true);
        expect(isOneKeyReplayForbidden(new AggregateError([error], "outer"))).toBe(true);
        expect(transport).toHaveBeenCalledTimes(1);
        expect(onSettle).toHaveBeenCalledTimes(2);
        expect(budget.ledger.reservedSnapshot().totalTokens).toBe(0);
        expect(hooks.isAdditionalReplaySafe).not.toHaveBeenCalled();
        expect(hooks.isTransient).not.toHaveBeenCalled();
        expect(hooks.sleep).not.toHaveBeenCalled();
        expect(hooks.onRetry).not.toHaveBeenCalled();
        // Caller-owned reason is not mutated into authority, even if reused by another invocation.
        expect(oneKeyGatewayEvidenceOf(reason)).toBeUndefined();
        expect(isOneKeyReplayForbidden(reason)).toBe(false);
      });
    }
  }
  for (const kind of ["shared", "run"] as const) for (const route of ["gateway", "direct"] as const) {
    it(`${kind}/${route}: complete false or direct success preserves explicit retry policy`, async () => {
      const transport = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => success("generate", route === "gateway" ? "false" : "true"));
      let settlements = 0;
      const budget = budgeted(leaf(transport, route), kind, async () => { if (++settlements === 1) throw new Error("synthetic settlement failed"); });
      const hooks = policy();
      await expect(invoke(createRetryingModelProvider(budget.provider, hooks), "generate")).resolves.toBeUndefined();
      expect(transport).toHaveBeenCalledTimes(2);
      expect(hooks.isAdditionalReplaySafe).toHaveBeenCalledTimes(1);
      expect(hooks.onRetry).toHaveBeenCalledTimes(1);
    });
  }
  it("attempt scopes are invocation-local on a reused retry provider", async () => {
    const transport = vi.fn<typeof globalThis.fetch>().mockImplementation(async (_input, init) => {
      const body = JSON.parse(String(init?.body)) as { messages: { content?: string }[] };
      const falseCall = body.messages.some((message) => message.content === "false-control");
      return success("generate", falseCall ? "false" : "true");
    });
    const inner = leaf(transport);
    const sharedReason = Object.freeze(new Error("post-send fixture"));
    // A native scope must also outlive an arbitrary post-send decorator that returns a fresh reason.
    const decorated: ModelProvider = { id: inner.id, supports: inner.supports, async generate(input) {
      const response = await inner.generate(input);
      if (input.messages.some((message) => message.content === "false-control")) return response;
      throw sharedReason;
    } };
    const retry = createRetryingModelProvider(decorated, policy());
    const [terminal, control] = await Promise.all([
      failure(() => retry.generate(request())),
      failure(() => retry.generate({ ...request(), messages: [{ role: "user", content: "false-control" }] }))
    ]);
    expect(isOneKeyReplayForbidden(terminal)).toBe(true);
    expect(control).toBeUndefined();
    expect(isOneKeyReplayForbidden(sharedReason)).toBe(false);
    expect(transport).toHaveBeenCalledTimes(2);
  });
});

describe("FIX4d catalogue failures are policy, never physical chat authority", () => {
  for (const mode of ["generate", "stream"] as const) for (const shape of ["503", "401", "403", "malformed", "reset", "reject", "missing-model"] as const) {
    for (const header of ["true", "false", undefined]) it(`${mode}/${shape}/${header ?? "unknown"}: no chat snapshot`, async () => {
      const transport = vi.fn<typeof globalThis.fetch>().mockImplementation(async (input) => {
        expect(String(input)).toBe(ROOT + "/models");
        if (shape === "reject") throw new Error("synthetic catalogue unavailable");
        const headers = { ...(header === undefined ? {} : { "x-agentcc-dispatched": header }), "x-agentcc-request-id": "catalogue-only" };
        if (shape === "reset") return new Response(new ReadableStream<Uint8Array>({ start(controller) { controller.error(new Error("catalogue reset")); } }), { status: 503, headers });
        if (shape === "malformed") return new Response("not a catalogue", { headers });
        if (shape === "missing-model") return Response.json({ data: [] }, { headers });
        return Response.json({ error: { code: shape === "401" ? "invalid_api_key" : shape === "403" ? "key_scope_denied" : "unavailable" } }, { status: Number(shape), headers });
      });
      const budget = budgeted(leaf(transport, "catalogue"), "shared", async () => {});
      const hooks = policy();
      const error = await failure(() => invoke(createRetryingModelProvider(budget.provider, hooks), mode));
      expect(error).toBeInstanceOf(OneKeyGatewayError);
      if (shape !== "reject" && shape !== "missing-model") {
        expect(error).toHaveProperty("gatewayEvidence", {
          dispatched: header === undefined ? "unknown" : header === "true", requestId: "catalogue-only"
        });
      }
      expect(oneKeyGatewayEvidenceOf(error)).toBeUndefined();
      expect(modelRequestDispatchState(error)).toBeUndefined();
      expect(isOneKeyReplayForbidden(error)).toBe(false);
      expect(isOneKeyFailoverForbidden(error)).toBe(true);
      expect(error).toMatchObject({ replaySafe: false, retry: "no-retry" });
      expect(transport).toHaveBeenCalledTimes(1);
      expect(hooks.isAdditionalReplaySafe).not.toHaveBeenCalled();
      expect(hooks.onRetry).not.toHaveBeenCalled();
      // Preserve the ledger's existing plain pre-chat error policy; no arithmetic changes.
      expect(budget.events.filter((event) => event.kind === "settled")).toHaveLength(1);
      expect(budget.events.find((event) => event.kind === "settled")).toMatchObject({ settlement: { outcome: "failed" } });
    });
  }
  for (const mode of ["generate", "stream"] as const) it(`${mode}: aborted catalogue fetch never creates unknown chat evidence`, async () => {
    const controller = new AbortController();
    const reason = new Error("synthetic catalogue cancelled");
    const transport = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => { controller.abort(reason); throw reason; });
    const error = await failure(() => invoke(createRetryingModelProvider(leaf(transport, "catalogue"), policy()), mode, { ...request(), signal: controller.signal }));
    expect(error).toBeDefined();
    expect(oneKeyGatewayEvidenceOf(error)).toBeUndefined();
    expect(modelRequestDispatchState(error)).toBeUndefined();
    expect(isOneKeyReplayForbidden(error)).toBe(false);
    expect(transport).toHaveBeenCalledTimes(1);
  });
  it("the pre-chat error constructor preserves public diagnostics without registering chat authority", () => {
    const error = new OneKeyGatewayError({ code: "ONE_KEY_CATALOGUE_UNAVAILABLE", gatewayEvidence: { dispatched: "unknown", requestId: "not-chat" } });
    expect(oneKeyGatewayEvidenceOf(error)).toBeUndefined();
    expect(error.gatewayEvidence).toEqual({ dispatched: "unknown", requestId: "not-chat" });
    expect(Object.isFrozen(error.gatewayEvidence)).toBe(true);
    expect(isOneKeyReplayForbidden(error)).toBe(false);
    expect(isOneKeyFailoverForbidden(error)).toBe(true);
  });
});

// A stream factory may start work before returning its iterator. Scope that call as well as pulls.
describe("FIX4f stream-factory attempt ownership", () => {
  for (const composite of ["router", "failover"] as const) for (const dispatched of ["true", undefined, "false"]) {
    it(`${composite}/${dispatched ?? "unknown"}: factory-started chat survives a replacement error`, async () => {
      const transport = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => success("generate", dispatched));
      const raw = leaf(transport);
      const primary: ModelProvider = {
        id: raw.id, supports: raw.supports, generate: (input) => raw.generate(input),
        stream(input) {
          const operation = raw.generate(input);
          return (async function* () { await operation; throw new Error("synthetic post-send factory failure"); })();
        }
      };
      const paid = { id: "factory-backup", supports: ["text"] as const,
        generate: vi.fn<ModelProvider["generate"]>().mockResolvedValue({ content: "backup" }) };
      const provider = composite === "router"
        ? modelRouter({ providers: [primary, paid], streamLive: true, fallbackOnError: true })
        : createProviderFailover({ providers: [primary, paid], isHardFailure: () => true });
      const error = await failure(() => invoke(provider, "stream"));
      expect(transport).toHaveBeenCalledTimes(1);
      if (dispatched === "false") {
        expect(error).toBeUndefined();
        expect(paid.generate).toHaveBeenCalledTimes(1);
      } else {
        expect(isOneKeyReplayForbidden(error)).toBe(true);
        expect(paid.generate).not.toHaveBeenCalled();
      }
    });
  }
});
