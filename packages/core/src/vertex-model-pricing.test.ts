import { describe, expect, it } from "vitest";
import { createVertexGeminiProvider } from "./vertex-auth.js";
import { createVertexGeminiStreamingProvider } from "./vertex-gemini-stream.js";
import { createSpendBudgetLedger, createSpendBudgetedModelProvider, knownModelPrice, type OmegaSpendAttemptSettlement } from "./spend-budget.js";
import type { ModelRequest } from "./types.js";

const sa = { client_email: "fixture@example.test", private_key: "unused" };
const model = "gemini-3.5-flash";
const request = { agent: { id: "fixture", name: "fixture", instructions: "Answer briefly.", model, tools: [] },
  messages: [{ role: "user", content: "x".repeat(8_000) }], tools: [], modalities: ["text"], maxOutputTokens: 32 } as ModelRequest;

describe("Vertex physical region and actual usage determine runtime cost", () => {
  it.each(["global", "us-central1"])("both transports preserve the %s physical route in their default identity", (location) => {
    const options = { serviceAccount: sa, project: "fixture", location, model, tokenSource: async () => "fixture-token" };
    const expected = `vertex:${model}${location === "global" ? "" : `@${location}`}`;
    expect(createVertexGeminiStreamingProvider(options).id).toBe(expected);
    expect(createVertexGeminiProvider(options).id).toBe(expected);
  });

  it("cannot hide a regional route behind a global or custom alias", () => {
    const options = { serviceAccount: sa, project: "fixture", location: "us-central1", model, tokenSource: async () => "fixture-token" };
    expect(createVertexGeminiStreamingProvider({ ...options, id: `vertex:${model}` }).id).toBe(`vertex:${model}@us-central1`);
    expect(createVertexGeminiStreamingProvider({ ...options, id: "my-route" }).id).toBe("my-route@us-central1");
    expect(createVertexGeminiStreamingProvider({ ...options, id: "my-route@us-central1" }).id).toBe("my-route@us-central1");
    expect(() => createVertexGeminiStreamingProvider({ ...options, id: `vertex:${model}@global` })).toThrow(/location/);
    expect(() => createVertexGeminiStreamingProvider({ ...options, model: "unknown-model", id: `vertex:${model}` })).toThrow(/physical model/);
    expect(() => createVertexGeminiStreamingProvider({ ...options, location: "global", id: "my-route@us-central1" })).toThrow(/location/);
    expect(createVertexGeminiStreamingProvider({ ...options, location: "global", id: "my-route" }).id).toBe("my-route");
    expect(knownModelPrice("my-route@us-central1")).toBeUndefined();
    expect(knownModelPrice("vertex:unknown-model@us-central1")).toBeUndefined();
  });

  it.each([{ location: "global", expectedMicroUsd: 11130 }, { location: "us-central1", expectedMicroUsd: 12243 }])(
    "settles the recorded 7,354 input / 11 output tokens at the $location price without repricing history",
    async ({ location, expectedMicroUsd }) => {
      const urls: string[] = [];
      const settlements: OmegaSpendAttemptSettlement[] = [];
      const fetchMock: typeof fetch = async (url) => {
        urls.push(String(url));
        return new Response(JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ text: "Done." }] }, finishReason: "STOP" }],
          usageMetadata: { promptTokenCount: 7354, candidatesTokenCount: 11, totalTokenCount: 7365 } }),
        { headers: { "content-type": "application/json" } });
      };
      const provider = createVertexGeminiStreamingProvider({ serviceAccount: sa, project: "fixture", location, model,
        tokenSource: async () => "fixture-token", fetch: fetchMock });
      // This is a prior persisted settlement, priced before this change. Its recorded amount must stay.
      const historical = { inputTokens: 7354, outputTokens: 11, totalTokens: 7365, usd: 0.012243 };
      const ledger = createSpendBudgetLedger({ policy: { maxRunUsd: 1, reserveOutputTokens: 32 }, initialSpend: historical,
        onSettle: (settlement) => { settlements.push(settlement); } });
      await createSpendBudgetedModelProvider(provider, ledger).generate(request);
      expect(urls).toHaveLength(1);
      expect(urls[0]).toContain(`/locations/${location}/publishers/google/models/${model}:generateContent`);
      expect(new URL(urls[0]!).hostname).toBe(location === "global" ? "aiplatform.googleapis.com" : `${location}-aiplatform.googleapis.com`);
      expect(settlements).toHaveLength(1);
      expect(settlements[0]?.conservative).toBe(false);
      expect(settlements[0]?.chargedSpend).toMatchObject({ inputTokens: 7354, outputTokens: 11, totalTokens: 7365 });
      expect(Math.round(settlements[0]!.chargedSpend.usd * 1_000_000)).toBe(expectedMicroUsd);
      expect(Math.round(ledger.snapshot().usd * 1_000_000)).toBe(12243 + expectedMicroUsd);
      expect(historical.usd).toBe(0.012243);
    });

  it("keeps custom prices authoritative and unknown aliases blocked before the wire", async () => {
    let calls = 0;
    const provider = createVertexGeminiStreamingProvider({ serviceAccount: sa, project: "fixture", location: "us-central1", model,
      id: "custom-route", tokenSource: async () => "fixture-token", fetch: async () => { calls++; throw new Error("must not dispatch"); } });
    const ledger = createSpendBudgetLedger({ policy: { maxRunUsd: 1, priceTable: {} } });
    await expect(createSpendBudgetedModelProvider(provider, ledger).generate(request)).rejects.toThrow(/price/i);
    expect(calls).toBe(0);
  });

  it("honors an exact regional custom-price entry without inheriting a global alias price", async () => {
    let calls = 0;
    const provider = createVertexGeminiStreamingProvider({ serviceAccount: sa, project: "fixture", location: "us-central1", model,
      id: "custom-route", tokenSource: async () => "fixture-token", fetch: async () => {
        calls++;
        return new Response(JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ text: "Done." }] }, finishReason: "STOP" }],
          usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 2, totalTokenCount: 102 } }));
      } });
    const aliasOnly = createSpendBudgetLedger({ policy: { maxRunUsd: 1,
      priceTable: { "custom-route": { inputPerMillionUsd: 0.2, outputPerMillionUsd: 0.4 } } } });
    await expect(createSpendBudgetedModelProvider(provider, aliasOnly).generate(request)).rejects.toThrow(/price/i);
    expect(calls).toBe(0);
    const exact = createSpendBudgetLedger({ policy: { maxRunUsd: 1,
      priceTable: { "custom-route@us-central1": { inputPerMillionUsd: 0.2, outputPerMillionUsd: 0.4 } } } });
    await createSpendBudgetedModelProvider(provider, exact).generate(request);
    expect(calls).toBe(1);
    expect(exact.snapshot().usd).toBeCloseTo(0.0000208, 10);
  });
});
