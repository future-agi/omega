import { describe, expect, it } from "vitest";
import { ChatCompletionsCompatibleProvider } from "./models.js";
import { modelResponseTelemetry } from "./runtime-model-response-telemetry.js";
import { createSpendBudgetLedger, createSpendBudgetedModelProvider, settleSpendBudgetCall } from "./spend-budget.js";
import { collectModelStream } from "./streaming.js";
import type { JsonObject, ModelRequest, ModelResponse } from "./types.js";

// OpenRouter reports the billed figure in `usage` (https://openrouter.ai/docs/use-cases/usage-accounting). On the direct route the
// provider records it and a spend ledger charges the larger of the price table and the reported cost; any other route, a BYOK call, and
// any value that is not a finite number from 0 to 1e6, is priced from the table.
// Deterministic fixtures: an injected fetch, no network.

const endpoint = "https://openrouter.ai/api/v1";
const request: ModelRequest = {
  agent: { id: "billed-cost", name: "Billed cost", instructions: "Reply briefly." },
  messages: [{ role: "user", content: "Hello" }], tools: [], modalities: ["text"], maxOutputTokens: 32
};
const tokens = { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110, prompt_tokens_details: { cached_tokens: 30, cache_write_tokens: 20 } };
// Local price of the usage above: 50*2 + 30*0.2 + 20*3 + 10*8 = 246 per million = 0.000246 USD.
const LOCAL_USD = 0.000246;

function fixture(usage: JsonObject, baseUrl = endpoint) {
  const provider = new ChatCompletionsCompatibleProvider({
    id: "openrouter:fixture", model: "fixture", baseUrl,
    fetch: async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as JsonObject;
      if (body.stream === true) {
        const chunks = [{ choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] }, { choices: [], usage }];
        return new Response(`${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
      }
      return new Response(JSON.stringify({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }], usage }), { headers: { "content-type": "application/json" } });
    }
  });
  return provider;
}

async function charged(usage: JsonObject, stream: boolean, baseUrl = endpoint): Promise<{ response: ModelResponse; usd: number; reported: number | undefined }> {
  const provider = fixture(usage, baseUrl);
  const spent: number[] = [];
  let reported: number | undefined;
  const ledger = createSpendBudgetLedger({
    policy: { maxRunUsd: 100, reserveOutputTokens: 32, priceTable: {
      [provider.id]: { inputPerMillionUsd: 2, outputPerMillionUsd: 8, cacheReadPerMillionUsd: 0.2, cacheWritePerMillionUsd: 3 }
    } },
    onSettle: (settlement) => { spent.push(settlement.chargedSpend.usd); reported = settlement.providerReportedUsd; }
  });
  const wrapped = createSpendBudgetedModelProvider(provider, ledger);
  const response = stream ? await collectModelStream(wrapped.stream!(request)) : await wrapped.generate(request);
  return { response, usd: spent[0]!, reported };
}

describe("OpenRouter billed cost", () => {
  for (const stream of [false, true]) {
    const mode = stream ? "stream" : "generate";

    it(`${mode}: a reported cost above the table price is recorded and the spend ledger charges it`, async () => {
      const { response, usd } = await charged({ ...tokens, cost: 0.75, is_byok: false }, stream);
      expect(response.usage?.providerReportedCost).toBe(0.75);
      expect(response.usage?.providerReportedByok).toBe(false);
      expect(usd).toBe(0.75);
      expect(response.usage?.costUsd).toBe(0.75);
    });

    it(`${mode}: a reported cost of zero leaves the charge at the table price`, async () => {
      const { response, usd } = await charged({ ...tokens, cost: 0 }, stream);
      expect(usd).toBeCloseTo(LOCAL_USD, 9);
      expect(response.usage?.providerReportedCost).toBe(0);
      expect(response.usage?.costUsd).toBeCloseTo(LOCAL_USD, 9);
    });

    it(`${mode}: a reported cost below the table price is recorded and the ledger charges the table price`, async () => {
      const { response, usd } = await charged({ ...tokens, cost: LOCAL_USD / 4 }, stream);
      expect(response.usage?.providerReportedCost).toBe(LOCAL_USD / 4);
      expect(usd).toBeCloseTo(LOCAL_USD, 9);
      expect(response.usage?.costUsd).toBeCloseTo(LOCAL_USD, 9);
    });

    it(`${mode}: is_byok true is recorded, and the call is priced locally because cost is only OpenRouter's own fee`, async () => {
      const { response, usd } = await charged({ ...tokens, cost: 0.001, is_byok: true }, stream);
      expect(response.usage?.providerReportedByok).toBe(true);
      expect(response.usage?.providerReportedCost).toBe(0.001);
      expect(usd).toBeCloseTo(LOCAL_USD, 9);
    });

    it(`${mode}: a missing, negative, non-finite, non-number or too large cost is priced locally`, async () => {
      for (const cost of [undefined, -1, "0.75", null, {}, 1e6 + 1, 2e6]) {
        const usage = { ...tokens, ...(cost !== undefined ? { cost } : {}) } as JsonObject;
        const { response, usd } = await charged(usage, stream);
        expect(usd).toBeCloseTo(LOCAL_USD, 9);
        expect(response.usage ?? {}).not.toHaveProperty("providerReportedCost");
      }
    });

    it(`${mode}: the settlement carries the reported charge, and not the fee of a BYOK call`, async () => {
      expect((await charged({ ...tokens, cost: 0.75, is_byok: false }, stream)).reported).toBe(0.75);
      expect((await charged({ ...tokens, cost: LOCAL_USD / 4 }, stream)).reported).toBe(LOCAL_USD / 4);
      expect((await charged({ ...tokens, cost: 0.001, is_byok: true }, stream)).reported).toBeUndefined();
      expect((await charged(tokens, stream)).reported).toBeUndefined();
    });
    it(`${mode}: an is_byok that is not a boolean is ignored`, async () => {
      for (const flag of ["true", 1, null, {}]) {
        const { response } = await charged({ ...tokens, cost: 0.75, is_byok: flag } as JsonObject, stream);
        expect(response.usage ?? {}).not.toHaveProperty("providerReportedByok");
      }
    });

    it(`${mode}: another route records nothing and prices locally`, async () => {
      for (const baseUrl of ["https://compatible.example/v1", `${endpoint}/proxy`, "https://openrouter.ai.example/api/v1"]) {
        const { response, usd } = await charged({ ...tokens, cost: 0.75, is_byok: true }, stream, baseUrl);
        expect(usd).toBeCloseTo(LOCAL_USD, 9);
        expect(response.usage ?? {}).not.toHaveProperty("providerReportedCost");
        expect(response.usage ?? {}).not.toHaveProperty("providerReportedByok");
      }
    });
  }

  it("the cache write count still maps from prompt_tokens_details.cache_write_tokens", async () => {
    const { response } = await charged({ ...tokens, cost: 0.75 }, false);
    expect(response.usage?.cacheWriteInputTokens).toBe(20);
  });

  it("the recorded reported cost is separate from the ledger's costUsd when the reported cost is the lower one", async () => {
    const { response, usd } = await charged({ ...tokens, cost: 0.000001 }, false);
    expect(response.usage?.providerReportedCost).toBe(0.000001);
    expect(response.usage?.costUsd).not.toBe(response.usage?.providerReportedCost);
    expect(usd).toBeCloseTo(LOCAL_USD, 9);
  });

  describe("a model the price table cannot price", () => {
    // The call's pre-call reservation estimate (estimate.usd) is the floor: the response cannot lower it.
    const estimate = { inputTokens: 100, reservedOutputTokens: 32, totalTokens: 132, usd: 0.5 };
    const settle = (usage: Record<string, unknown>, floor: typeof estimate | Omit<typeof estimate, "usd"> = estimate) => settleSpendBudgetCall({
      policy: { maxRunUsd: 100, priceTable: {} }, spent: { inputTokens: 0, outputTokens: 0, totalTokens: 0, usd: 0 },
      estimate: floor, usage: { inputTokens: 100, outputTokens: 10, totalTokens: 110, ...usage }, modelId: "openrouter:unlisted"
    });
    it("a reported cost of zero charges the reservation estimate, not zero", () => {
      expect(settle({ providerReportedCost: 0 }).spend.usd).toBe(0.5);
    });
    it("a reported cost below the reservation estimate charges the estimate", () => {
      expect(settle({ providerReportedCost: 0.1 }).spend.usd).toBe(0.5);
    });
    it("a reported cost above the reservation estimate is charged", () => {
      expect(settle({ providerReportedCost: 2 }).spend.usd).toBe(2);
    });
    it("a reported cost that is not usable charges the reservation estimate", () => {
      for (const cost of [Number.NaN, -1, 2e6, Number.POSITIVE_INFINITY]) expect(settle({ providerReportedCost: cost }).spend.usd).toBe(0.5);
    });
    it("a BYOK call charges the reservation estimate", () => {
      expect(settle({ providerReportedCost: 2, providerReportedByok: true }).spend.usd).toBe(0.5);
    });
    it("without a reservation estimate in USD the call stays unpriced and a USD cap refuses it", () => {
      const { spend, decision } = settle({ providerReportedCost: 0 }, { inputTokens: 100, reservedOutputTokens: 32, totalTokens: 132 });
      expect(spend.usd).toBe(0);
      expect(decision.status).not.toBe("ok");
    });
  });

  it("telemetry carries the reported cost as a number only", async () => {
    const provider = fixture({ ...tokens, cost: 0.75, is_byok: false });
    const response = await provider.generate(request);
    const telemetry = modelResponseTelemetry(provider, response);
    expect(telemetry).toHaveProperty("providerReportedCost", 0.75);
    expect(JSON.stringify(telemetry)).not.toContain("is_byok");
  });
});
