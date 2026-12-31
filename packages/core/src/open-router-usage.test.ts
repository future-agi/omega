import { describe, expect, it } from "vitest";
import { ChatCompletionsCompatibleProvider } from "./models.js";
import { modelResponseTelemetry } from "./runtime-model-response-telemetry.js";
import { createSpendBudgetLedger, createSpendBudgetedModelProvider } from "./spend-budget.js";
import { collectModelStream } from "./streaming.js";
import type { JsonObject, ModelProvider, ModelRequest, ModelResponse } from "./types.js";

const endpoint = "https://openrouter.ai/api/v1";
const request: ModelRequest = {
  agent: { id: "usage-test", name: "Usage test", instructions: "Reply briefly." },
  messages: [{ role: "user", content: "Hello" }], tools: [], modalities: ["text"], maxOutputTokens: 32
};
const nativeUsage = {
  prompt_tokens: 100, completion_tokens: 10, total_tokens: 110,
  prompt_tokens_details: { cached_tokens: 30, cache_write_tokens: 20 }, cost: 0.75
};
const normalizedCounts = { inputTokens: 100, outputTokens: 10, totalTokens: 110, cacheReadInputTokens: 30, cacheWriteInputTokens: 20 };
const normalized = { ...normalizedCounts, providerReportedCost: 0.75 };

function fixture(usage: unknown = nativeUsage, baseUrl = endpoint) {
  const bodies: JsonObject[] = [];
  const provider = new ChatCompletionsCompatibleProvider({
    id: "openrouter:fixture", model: "fixture", baseUrl,
    fetch: async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as JsonObject;
      bodies.push(body);
      if (body.stream === true) {
        const chunks = [
          { choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] },
          { choices: [], ...(usage !== undefined ? { usage } : {}) }
        ];
        return new Response(`${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
      }
      const payload = { choices: [{ message: { content: "ok" }, finish_reason: "stop" }], ...(usage !== undefined ? { usage } : {}) };
      // JSON numeric overflow reaches the normalizer as Infinity, even through response clones.
      const json = JSON.stringify(payload, (_key, value: unknown) => value === Infinity ? "positive-overflow" : value === -Infinity ? "negative-overflow" : value)
        .replaceAll('"positive-overflow"', "1e999").replaceAll('"negative-overflow"', "-1e999");
      return new Response(json, { headers: { "content-type": "application/json" } });
    }
  });
  return { provider, bodies };
}

async function complete(provider: ModelProvider, stream = false): Promise<ModelResponse> {
  if (!stream) return provider.generate(request);
  if (provider.stream === undefined) throw new Error("Missing stream method");
  return collectModelStream(provider.stream(request));
}

describe("OpenRouter reported usage", () => {
  it.each([0, 0.75])("collector preserves provider cost %s without token counts", async (cost) => {
    const { provider } = fixture({ cost });
    const response = await collectModelStream(provider.stream(request));
    const telemetry = modelResponseTelemetry(provider, response);
    expect(telemetry).toHaveProperty("providerReportedCost", cost);
    expect(response.usage).toEqual({ providerReportedCost: cost });
    expect(telemetry).not.toHaveProperty("usage");
  });

  it("normalizes nested cache_write_tokens without inflating input total", async () => {
    for (const stream of [false, true]) {
      const { provider } = fixture();
      expect((await complete(provider, stream)).usage).toEqual(normalized);
      const capped = fixture({ ...nativeUsage, prompt_tokens_details: { cached_tokens: 30, cache_write_tokens: 1000 } });
      expect((await complete(capped.provider, stream)).usage).toEqual({ ...normalized, cacheWriteInputTokens: 70 });
      const fullRead = fixture({ ...nativeUsage, prompt_tokens_details: { cached_tokens: 1000, cache_write_tokens: 20 } });
      expect((await complete(fullRead.provider, stream)).usage).toEqual({ inputTokens: 100, outputTokens: 10, totalTokens: 110, cacheReadInputTokens: 100, providerReportedCost: 0.75 });
    }
  });

  it("reports provider cost zero rather than treating it as absent", async () => {
    for (const stream of [false, true]) {
      const { provider } = fixture({ cost: 0 });
      const response = await complete(provider, stream);
      expect(response.usage).toEqual({ providerReportedCost: 0 });
      expect(response).not.toHaveProperty("providerReportedCost");
      expect(modelResponseTelemetry(provider, response)).toHaveProperty("providerReportedCost", 0);
      expect(modelResponseTelemetry(provider, response)).not.toHaveProperty("usage");
    }
  });

  it("keeps provider-reported cost distinct from ledger costUsd", async () => {
    // The reported cost is the lower figure here, so the ledger charges the table price and the two stay apart.
    for (const stream of [false, true]) {
      const { provider } = fixture({ ...nativeUsage, cost: 0.0001 });
      const charged: number[] = [];
      const ledger = createSpendBudgetLedger({
        policy: { maxRunUsd: 1, reserveOutputTokens: 32, priceTable: {
          [provider.id]: { inputPerMillionUsd: 2, outputPerMillionUsd: 8, cacheReadPerMillionUsd: 0.2, cacheWritePerMillionUsd: 3 }
        } },
        onSettle: (settlement) => { charged.push(settlement.chargedSpend.usd); }
      });
      const response = await complete(createSpendBudgetedModelProvider(provider, ledger), stream);
      expect(response.usage).toMatchObject({ ...normalizedCounts, providerReportedCost: 0.0001 });
      expect(response).not.toHaveProperty("providerReportedCost");
      expect(response.usage?.costUsd).toBeCloseTo(0.000246, 9);
      expect(charged).toEqual([response.usage?.costUsd]);
      const telemetry = modelResponseTelemetry(provider, response);
      expect(telemetry).toHaveProperty("providerReportedCost", 0.0001);
      expect(telemetry.usage).toEqual(normalizedCounts);
    }
  });

  it("a spend ledger charges the larger reported cost as costUsd and keeps the reported value recorded", async () => {
    for (const stream of [false, true]) {
      const { provider } = fixture();
      const charged: number[] = [];
      const ledger = createSpendBudgetLedger({
        policy: { maxRunUsd: 1, reserveOutputTokens: 32, priceTable: {
          [provider.id]: { inputPerMillionUsd: 2, outputPerMillionUsd: 8, cacheReadPerMillionUsd: 0.2, cacheWritePerMillionUsd: 3 }
        } },
        onSettle: (settlement) => { charged.push(settlement.chargedSpend.usd); }
      });
      const response = await complete(createSpendBudgetedModelProvider(provider, ledger), stream);
      expect(response.usage).toMatchObject(normalized);
      expect(response.usage?.costUsd).toBe(0.75);
      expect(charged).toEqual([0.75]);
      expect(modelResponseTelemetry(provider, response)).toHaveProperty("providerReportedCost", 0.75);
    }
  });

  it("equivalent usage for JSON and final SSE usage", async () => {
    const { provider, bodies } = fixture();
    const json = await complete(provider);
    const sse = await complete(provider, true);
    expect(json.usage).toEqual(normalized);
    expect(sse.usage).toEqual(json.usage);
    expect(modelResponseTelemetry(provider, sse)).toEqual(modelResponseTelemetry(provider, json));
    expect(modelResponseTelemetry(provider, sse)).toHaveProperty("providerReportedCost", 0.75);
    for (const body of bodies) expect(body).not.toHaveProperty("usage");
  });

  it("malformed or missing values stay absent", async () => {
    const valid = fixture({ cost: 1e6 });
    expect(modelResponseTelemetry(valid.provider, await complete(valid.provider))).toHaveProperty("providerReportedCost", 1e6);
    for (const cost of [undefined, null, -1, NaN, Infinity, -Infinity, 1e6 + 1, "0.75", {}]) {
      for (const stream of [false, true]) {
        const { provider } = fixture({ cost });
        const response = await complete(provider, stream);
        expect(response.usage).toBeUndefined();
        expect(modelResponseTelemetry(provider, response)).not.toHaveProperty("providerReportedCost");
        const malformed = { ...response, usage: { providerReportedCost: cost } } as ModelResponse;
        expect(modelResponseTelemetry(provider, malformed)).not.toHaveProperty("providerReportedCost");
        expect(modelResponseTelemetry(provider, malformed)).not.toHaveProperty("usage");
      }
    }
    for (const usage of [null, {}, [], { prompt_tokens: 100 }, { input_tokens: 100, prompt_tokens_details: { cache_write_tokens: 20 } }]) {
      const { provider } = fixture(usage);
      const response = await complete(provider);
      expect(response.usage ?? {}).not.toHaveProperty("cacheWriteInputTokens");
      expect(response.usage ?? {}).not.toHaveProperty("providerReportedCost");
    }
    for (const cacheWrite of [undefined, null, -1, NaN, Infinity, 1.5, Number.MAX_SAFE_INTEGER + 1, "20"]) {
      const { provider } = fixture({ prompt_tokens: 100, prompt_tokens_details: { cache_write_tokens: cacheWrite } });
      expect((await complete(provider)).usage).toEqual({ inputTokens: 100 });
    }
    const zero = fixture({ prompt_tokens: 100, prompt_tokens_details: { cache_write_tokens: 0 } });
    expect((await complete(zero.provider)).usage).toEqual({ inputTokens: 100, cacheWriteInputTokens: 0 });
  });

  it("another server's cache writes are read too, and its `cost` is not", async () => {
    const direct = fixture();
    expect((await complete(direct.provider)).usage).toEqual(normalized);
    for (const baseUrl of ["https://compatible.example/v1", `${endpoint}/proxy`, "https://openrouter.ai.example/api/v1"]) {
      for (const stream of [false, true]) {
        const { provider } = fixture(nativeUsage, baseUrl);
        const response = await complete(provider, stream);
        expect(response.usage).toEqual(normalizedCounts);
        expect(response).not.toHaveProperty("providerReportedCost");
        expect(modelResponseTelemetry(provider, response)).not.toHaveProperty("providerReportedCost");
      }
    }
  });
});
