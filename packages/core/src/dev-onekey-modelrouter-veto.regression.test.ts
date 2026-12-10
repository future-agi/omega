import { afterEach, describe, expect, it, vi } from "vitest";
import { modelRouter } from "./framework.js";
import { createProviderFromModel } from "./models.js";
import { ModelProviderHttpError, modelRequestDispatchState } from "./model-provider-http-error.js";
import { OneKeyGatewayRefusalError, resetOneKeyCatalogueCacheForTests } from "./one-key-gateway.js";
import { resetKnownSecretValuesSourcesForTests } from "./provider-secret-mask.js";
import { createSpendBudgetLedger, createSpendBudgetedModelProvider, type OmegaSpendAttemptSettlement } from "./spend-budget.js";
import type { ModelProvider, ModelRequest, ModelStreamEvent } from "./types.js";

// Public, runtime-assembled fixtures only. All physical I/O uses the injected fetches.
const KEY = ["sk", "agentcc", "router.money.public.fixture"].join("-");
const ROOT = "https://dev-router-money.example.invalid/v1";
const SPEC = "futureagi:openai/gpt-4o-mini";
const DIRECT = "openai:gpt-4o-mini";
const BACKUP = "openai:gpt-4.1-mini";
const PREFIX = "openai:gpt-4.1-nano";
const PRICE = { inputPerMillionUsd: 5, outputPerMillionUsd: 20 };
const PATHS = ["generate", "buffered-stream", "live-stream", "nonstreaming-backup"] as const;
const FAILURES = ["typed429", "http503", "body-reset"] as const;
type Path = (typeof PATHS)[number];
type Failure = (typeof FAILURES)[number];
const request = (): ModelRequest => ({ agent: { name: "router-money", instructions: "", model: "money-router" }, messages: [{ role: "user", content: "hello" }], tools: [], modalities: ["text"], maxOutputTokens: 16 });
const headers = (dispatch: string | undefined): Record<string, string> => dispatch === undefined ? {} : { "x-agentcc-dispatched": dispatch };
function failedResponse(kind: Failure, dispatch: string | undefined): Response {
  if (kind === "body-reset") {
    return new Response(new ReadableStream<Uint8Array>({ start(controller) { controller.error(new Error("fixture body reset")); } }), { headers: headers(dispatch) });
  }
  return new Response(JSON.stringify({ error: { message: "fixture refusal", ...(kind === "typed429" ? { code: "rate_limit_exceeded" } : {}) } }), { status: kind === "typed429" ? 429 : 503, headers: headers(dispatch) });
}
function direct(spec: string, fetch: typeof globalThis.fetch): ModelProvider {
  return createProviderFromModel(spec, { env: { OPENAI_API_KEY: ["public", "router", "direct", "fixture"].join("-") }, fetch, retry: false, timeoutMs: 0 });
}
function tap(provider: ModelProvider, seen: unknown[], noStream = false): ModelProvider {
  // Budgeting happens before this observer, so the error captured here is precisely the router input.
  const observed: ModelProvider = {
    id: provider.id,
    supports: provider.supports,
    async generate(input) {
      try { return await provider.generate(input); } catch (error) { seen.push(error); throw error; }
    }
  };
  if (!noStream && provider.stream !== undefined) {
    observed.stream = async function* (input) {
      try { yield* provider.stream!(input); } catch (error) { seen.push(error); throw error; }
    };
  }
  return observed;
}
async function invoke(provider: ModelProvider, path: Path, events: ModelStreamEvent[]): Promise<unknown> {
  try {
    if (path === "generate") await provider.generate(request());
    else for await (const event of provider.stream!(request())) events.push(event);
    return undefined;
  } catch (error) { return error; }
}
function expectSettlement(row: OmegaSpendAttemptSettlement, free: boolean, route: "gateway" | "direct" = "direct"): void {
  expect(row.outcome).toBe(free ? "not_dispatched" : route === "gateway" ? "outcome_unknown" : "failed");
  expect(row.conservative).toBe(!free);
  if (free) expect(row.chargedSpend).toEqual({ inputTokens: 0, outputTokens: 0, totalTokens: 0, usd: 0 });
  else {
    expect(row.chargedSpend).toEqual(row.reservation.reservedSpend);
    expect(row.chargedSpend.totalTokens).toBeGreaterThan(0);
    expect(row.chargedSpend.usd).toBeGreaterThan(0);
  }
}
afterEach(() => { resetOneKeyCatalogueCacheForTests(); resetKnownSecretValuesSourcesForTests(); vi.restoreAllMocks(); });

describe("DEV modelRouter Q2 dispatch veto and Q1 direct-vendor compatibility", () => {
  for (const route of ["gateway", "direct"] as const) for (const dispatch of ["true", undefined, "false"] as const) {
    for (const path of PATHS) for (const kind of FAILURES) for (const fallbackOnError of [true, false]) {
      it(`${route} ${dispatch ?? "unknown"} ${path} ${kind} fallback=${fallbackOnError}: calls, identity, typed fields and spend`, async () => {
        const primaryFetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => failedResponse(kind, dispatch));
        const backupFetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => new Response(JSON.stringify({ choices: [{ message: { role: "assistant", content: "backup answered" }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })));
        const prefixFetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => failedResponse("http503", "true"));
        const primary = route === "gateway"
          ? createProviderFromModel(SPEC, { env: { AGENTCC_API_KEY: KEY, AGENTCC_BASE_URL: ROOT }, fetch: primaryFetch, retry: false, timeoutMs: 0 })
          : direct(DIRECT, primaryFetch);
        const settlements: OmegaSpendAttemptSettlement[] = [];
        const ledger = createSpendBudgetLedger({ policy: { maxRunUsd: 10, priceTable: { [primary.id]: PRICE, [BACKUP]: PRICE, [PREFIX]: PRICE } }, onSettle: (row) => { settlements.push(row); } });
        const observed: unknown[] = [];
        const pricedPrimary = tap(createSpendBudgetedModelProvider(primary, ledger), observed, path === "nonstreaming-backup");
        const pricedBackup = createSpendBudgetedModelProvider(direct(BACKUP, backupFetch), ledger);
        // With fallback enabled, reach the nonstreaming generate catch as a SECOND route,
        // not just a nonstreaming primary; a third physical route must then remain untouched on veto.
        const prefix = path === "nonstreaming-backup" && fallbackOnError
          ? [createSpendBudgetedModelProvider(direct(PREFIX, prefixFetch), ledger)] : [];
        const router = modelRouter({ id: "money-router", providers: [...prefix, pricedPrimary, { id: BACKUP, supports: ["text"], generate: (input) => pricedBackup.generate(input) }], streamLive: path === "live-stream", fallbackOnError });
        const events: ModelStreamEvent[] = [];
        const error = await invoke(router, path, events);
        const veto = route === "gateway" && dispatch !== "false";
        const reachesBackup = fallbackOnError && !veto;
        expect(primaryFetch).toHaveBeenCalledTimes(1);
        expect(prefixFetch).toHaveBeenCalledTimes(prefix.length);
        expect(backupFetch).toHaveBeenCalledTimes(reachesBackup ? 1 : 0);
        expect(observed).toHaveLength(1);
        const original = observed[0];
        expect(original).toBeInstanceOf(Error);
        if (route === "gateway") expect(modelRequestDispatchState(original, true)).toBe(dispatch === undefined ? "unknown" : dispatch === "true");
        else expect(modelRequestDispatchState(original, true)).toBeUndefined();
        if (kind !== "body-reset") expect(original).toBeInstanceOf(ModelProviderHttpError);
        if (route === "gateway" && kind === "typed429") {
          expect(original).toBeInstanceOf(OneKeyGatewayRefusalError);
          expect(original).toMatchObject({ code: "ONE_KEY_GATEWAY_REFUSED", gatewayCode: "rate_limit_exceeded", status: 429, retry: "backoff" });
        }
        if (veto) {
          expect(error).toBe(original);
          expect(modelRequestDispatchState(error, true)).toBe(dispatch === "true" ? true : "unknown");
          expect(events.some((event) => event.metadata?.providerId === BACKUP)).toBe(false);
          expect(events.some((event) => event.kind === "model.stream.completed")).toBe(false);
        } else if (reachesBackup) {
          expect(error).toBeUndefined();
          if (path !== "generate") {
            // The router synthesizes the backup's stream events; assert the terminal event carries the backup answer
            // without pinning the response object's internal shape (calls and settlement above prove the route taken).
            expect(events.at(-1)?.kind).toBe("model.stream.completed");
            expect(events.filter((event) => event.kind === "model.stream.completed")).toHaveLength(1);
            expect(JSON.stringify(events.at(-1))).toContain("backup answered");
          }
        } else {
          // Preserve the existing fallbackOnError:false wrapping policy for direct/false evidence.
          expect(error).toBeInstanceOf(Error);
          expect((error as Error).message).toContain("Model router money-router failed through");
        }
        const primaryRows = settlements.filter((row) => row.reservation.providerId === primary.id);
        expect(primaryRows).toHaveLength(1);
        const free = route === "gateway" ? dispatch === "false" : kind !== "body-reset";
        expectSettlement(primaryRows[0]!, free, route);
        const backupRows = settlements.filter((row) => row.reservation.providerId === BACKUP);
        expect(backupRows).toHaveLength(reachesBackup ? 1 : 0);
        if (reachesBackup) expect(backupRows[0]).toMatchObject({ outcome: "completed", chargedSpend: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } });
        expect(settlements).toHaveLength(1 + prefix.length + (reachesBackup ? 1 : 0));
        for (const row of settlements.filter((row) => row.reservation.providerId === PREFIX)) expectSettlement(row, true);
      });
    }
  }
});
