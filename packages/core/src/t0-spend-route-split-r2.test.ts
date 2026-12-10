import { afterEach, expect, it, vi } from "vitest";
import { ChatCompletionsCompatibleProvider, createProviderFromModel } from "./models.js";
import { createRetryingModelProvider } from "./model-retry.js";
import { createSpendBudgetedModelProvider } from "./spend-budget.js";
import { isRefusedModelRequest, ModelProviderHttpError } from "./model-provider-http-error.js";
import { isOneKeyFailoverForbidden, resetOneKeyCatalogueCacheForTests } from "./one-key-gateway.js";
import { resetKnownSecretValuesSourcesForTests } from "./provider-secret-mask.js";
import { ledger, MODEL, physical, REQUEST } from "./t0-replay.fixture.js";

// Public synthetic fixture only. Both real adapters use injected HTTP responses; no socket is opened.
const ROOT = "https://t0-route-split.example.invalid/v1";
const SYNTHETIC_KEY = "sk-agentcc-t0-route-split-public-fixture";
const BODY = JSON.stringify({ error: { message: "synthetic upstream unavailable" } });
afterEach(() => { resetOneKeyCatalogueCacheForTests(); resetKnownSecretValuesSourcesForTests(); });

it("T0-R2: the same headerless 503 is free/retryable direct, but spent-unknown/non-retryable one-key", async () => {
  // Direct first: the compatibility assertions also run before the expected managed RED failure.
  for (const route of ["direct", "one-key"] as const) {
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async (input) => {
      expect(String(input)).toBe(`${ROOT}/chat/completions`);
      return new Response(BODY, { status: 503, headers: { "content-type": "application/json" } });
    });
    const adapter = route === "one-key"
      ? createProviderFromModel("futureagi:openai/gpt-4o-mini", {
          env: { AGENTCC_API_KEY: SYNTHETIC_KEY, AGENTCC_BASE_URL: ROOT }, fetch, retry: false
        })
      : new ChatCompletionsCompatibleProvider({ id: MODEL, model: "fixture", baseUrl: ROOT, fetch });
    const sleep = vi.fn<(ms: number) => Promise<void>>().mockResolvedValue(undefined);
    const onRetry = vi.fn();
    const { value, events } = ledger(`t0-route-split-${route}`);
    // The facade only supplies the fixture's deterministic local price/input estimate. The error is
    // produced by the real route adapter, and the spend wrapper is mapped inside the retry layer.
    const provider = createSpendBudgetedModelProvider(createRetryingModelProvider(
      physical((request) => adapter.generate(request)),
      { maxRetries: 2, baseDelayMs: 0, maxDelayMs: 0, sleep, onRetry,
        isAdditionalReplaySafe: isRefusedModelRequest }
    ), value);
    const error: unknown = await provider.generate(REQUEST).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ModelProviderHttpError);
    expect(error).toMatchObject({ status: 503 });
    const direct = route === "direct";
    expect(fetch).toHaveBeenCalledTimes(direct ? 3 : 1);
    expect(sleep).toHaveBeenCalledTimes(direct ? 2 : 0);
    expect(onRetry).toHaveBeenCalledTimes(direct ? 2 : 0);
    expect(isRefusedModelRequest(error)).toBe(direct);
    expect(isOneKeyFailoverForbidden(error)).toBe(!direct);
    expect(value.reservedSnapshot().totalTokens).toBe(0);
    expect(value.snapshot().totalTokens).toBe(direct ? 0 : 30);
    expect(value.snapshot().usd).toBeCloseTo(direct ? 0 : 50 / 1_000_000, 12);
    const settled = events.filter((event) => event.kind === "settled");
    expect(settled).toHaveLength(direct ? 3 : 1);
    for (const event of settled) expect(event).toMatchObject({ settlement: {
      outcome: direct ? "not_dispatched" : "outcome_unknown", conservative: !direct
    } });
    if (direct) {
      expect(error).not.toHaveProperty("metadata");
      expect(error).not.toHaveProperty("gatewayEvidence");
    } else {
      expect(error).toMatchObject({ metadata: { dispatched: "unknown" },
        gatewayEvidence: { dispatched: "unknown" }, retry: "no-retry", replaySafe: false });
    }
  }
});
