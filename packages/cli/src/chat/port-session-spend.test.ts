import { describe, expect, it } from "vitest";
import type { ModelProvider, ModelUsage } from "@omega/core";
import { chatModelPrice, createChatSessionSpend, priceChatTurn, type ChatSessionCost } from "./turn-cost.js";
import { createSocietyUsageLedger } from "../society/society-usage-ledger.js";
import { createUsageCountingProvider } from "../society/usage-counter.js";
import { declareRouteBilling } from "../providers/resolve-selection.js";

const freshCost = (): ChatSessionCost => ({ inputTokens: 0, outputTokens: 0, usd: 0, priced: false });
const usage: ModelUsage = { inputTokens: 1_000, outputTokens: 100, cacheReadInputTokens: 600, reasoningTokens: 20 };

describe("B7 recorded S2 route-aware pricing composition", () => {
  it("keeps the full usage object through the society ledger and settles cached/thinking spend once", () => {
    const cost = freshCost();
    const received: unknown[] = [];
    const spend = createChatSessionSpend({ cost, getModel: () => "never-price-this-label", priceUsage: (value) => {
      received.push(value);
      return priceChatTurn({ providerId: "vertex:gemini-3.5-flash", usage: value });
    } });
    const ledger = createSocietyUsageLedger({ session: spend.society({ live: true }) });
    ledger.record("member", "member", usage);
    expect(received).toEqual([usage]);
    expect(received[0]).toBe(usage);
    expect(ledger.totals()).toEqual(usage);
    expect(cost.usd).toBeCloseTo(0.00177, 12);
    const settled = spend.settleTurn(undefined);
    expect(settled.costUsd).toBeCloseTo(0.00177, 12);
    expect(cost.usd).toBeCloseTo(0.00177, 12);
    expect(spend.takePending()).toBeUndefined();
  });

  it("does not fall back to model-name prices for plan or unreported gateway usage", () => {
    for (const billing of ["plan", "gateway"] as const) {
      const route = { providerId: "openai", endpointId: "fixture", modelId: "gpt-4o" };
      declareRouteBilling(route, billing);
      const cost = freshCost();
      const spend = createChatSessionSpend({ cost, getModel: () => "gpt-4o", priceUsage: (value) =>
        priceChatTurn({ providerId: "gpt-4o", usage: value, route }) });
      spend.add(usage);
      const settled = spend.settleTurn(undefined);
      expect(cost.usd).toBe(0);
      expect(cost.priced).toBe(false);
      expect(cost.unpricedTurns).toBe(1);
      expect(settled.costUsd).toBeUndefined();
      expect(settled.unpricedReason).toBe(billing === "plan" ? "billed by your plan, not per token" : "the gateway reported no cost for this call");
    }
  });

  it("takes already-priced side dollars without repricing them after a model switch", () => {
    const cost = freshCost();
    let providerId = "vertex:gemini-3.5-flash";
    const spend = createChatSessionSpend({ cost, getModel: () => providerId, priceUsage: (value) => priceChatTurn({ providerId, usage: value }) });
    spend.add(usage);
    providerId = "unlisted:model";
    let pending: { readonly usd?: number; readonly unpricedReason?: string } = {};
    expect(spend.takePending((value) => { pending = value; })).toEqual({ inputTokens: 1_000, outputTokens: 100 });
    expect(pending.usd).toBeCloseTo(0.00177, 12);
    expect(cost.usd).toBeCloseTo(0.00177, 12);
    expect(spend.takePending()).toBeUndefined();
  });

  it("a mixed priced and unpriced settlement retains both the known dollars and the missing-price reason", () => {
    const cost = freshCost();
    let providerId = "vertex:gemini-3.5-flash";
    const spend = createChatSessionSpend({ cost, getModel: () => providerId, priceUsage: (value) => priceChatTurn({ providerId, usage: value }) });
    spend.add(usage);
    providerId = "unlisted:model";
    const settled = spend.settleTurn(usage);
    expect(settled.costUsd).toBeCloseTo(0.00177, 12);
    expect(settled.unpricedReason).toBe("price unknown for this model");
    expect(cost.unpricedTurns).toBe(1);
    expect(cost.unpricedReasons).toEqual(["price unknown for this model"]);
  });

  it("the counting wrapper retains its provider's exact route object", () => {
    const route = { providerId: "openai", endpointId: "codex", modelId: "gpt-4o" };
    const provider: ModelProvider = { id: "gpt-4o", route, supports: ["text"], generate: async () => ({ content: "ok", usage }) };
    expect(createUsageCountingProvider(provider).route).toBe(route);
  });
});

describe("the society ledger keeps the one-hour cache-write split", () => {
  it("sums cacheWrite1hInputTokens and prices it at the one-hour rate", () => {
    const cost = freshCost();
    const spend = createChatSessionSpend({ cost, getModel: () => "claude-sonnet-5-5" });
    const ledger = createSocietyUsageLedger({ session: spend.society({ live: true }) });
    const call: ModelUsage = { inputTokens: 1_000_000, outputTokens: 0, cacheWriteInputTokens: 1_000_000, cacheWrite1hInputTokens: 1_000_000 };
    ledger.record("member", "member", call);
    ledger.record("member", "member", { inputTokens: 10, outputTokens: 0, cacheWriteInputTokens: 10, cacheWrite1hInputTokens: 4 });
    expect(ledger.totals()).toMatchObject({ cacheWriteInputTokens: 1_000_010, cacheWrite1hInputTokens: 1_000_004 });
    expect(cost.usd).toBeCloseTo(2 * chatModelPrice("claude-sonnet-5-5")!.inputPerMillionUsd, 3);
  });
});
