import { describe, expect, it } from "vitest";

import { createProviderFailover } from "./harness-os/device/failover.js";
import { createRetryingModelProvider } from "./model-retry.js";
import { createSpendBudgetedModelProvider, createSpendBudgetLedger } from "./spend-budget.js";
import { deriveOutputReserveTokens, MAX_DERIVED_OUTPUT_RESERVE_TOKENS } from "./model-output-reserve.js";
import { modelProviderDeclaration } from "./model-provider-declaration.js";
import { modelCapabilitySetFrom } from "./model-registry/capabilities.js";
import { withModelProviderOperationDeadline } from "./models.js";
import type { ModelProvider, ModelResponse } from "./types.js";

/**
 * GATE-EE-001, the reason a correct fix reached nothing.
 *
 * The reservation repair reads `ModelProvider.limits`, and the native Vertex provider was taught to declare
 * it. On the live daemon the reservation stayed at the flat 1,024 for all 101 model attempts: a daemon
 * composes retry, routing, spend-budget and task-bound wrappers around its provider, and every one of them
 * copied `supports`/`honorsMaxOutputTokens`/`hardBudget`/`billing` and dropped the declaration. By the time
 * `reserve()` looked, the route was anonymous.
 *
 * `ModelProvider.capabilities`' own doc already required the opposite — "Every projection of a provider MUST
 * forward it" — so this suite pins the rule against the wrappers rather than restating it in prose.
 */
const CAPABILITIES = modelCapabilitySetFrom({ reasoning: "yes", toolCalling: "yes" }, "builtin");
const LIMITS = { contextTokens: { value: 1_048_576, source: "builtin" as const }, outputTokens: { value: 65_536, source: "builtin" as const } };
const ROUTE = { providerId: "google", endpointId: "vertex", modelId: "gemini-3.5-flash" };

function declaringProvider(id = "declaring:route"): ModelProvider {
  return {
    id,
    supports: ["text"],
    honorsMaxOutputTokens: true,
    billing: "paid",
    hardBudget: { estimateInputTokens: () => 100 },
    capabilities: CAPABILITIES,
    limits: LIMITS,
    route: ROUTE,
    async generate(): Promise<ModelResponse> {
      return { content: "ok", usage: { inputTokens: 100, outputTokens: 5, totalTokens: 105 } };
    }
  };
}

const bare: ModelProvider = {
  id: "bare:route",
  supports: ["text"],
  honorsMaxOutputTokens: true,
  billing: "paid",
  hardBudget: { estimateInputTokens: () => 100 },
  async generate(): Promise<ModelResponse> {
    return { content: "ok" };
  }
};

const policy = {
  mode: "block" as const,
  maxRunTokens: 1_000_000,
  priceTable: { "declaring:route": { inputPerMillionUsd: 1, outputPerMillionUsd: 1 } }
};

describe("every standard wrapper forwards what the route says about itself", () => {
  const wrappers: ReadonlyArray<readonly [string, (provider: ModelProvider) => ModelProvider]> = [
    ["retry", (provider) => createRetryingModelProvider(provider, {})],
    ["timeout", (provider) => withModelProviderOperationDeadline(provider, 10_000)],
    ["spend budget", (provider) => createSpendBudgetedModelProvider(provider, createSpendBudgetLedger({ policy }))]
  ];

  for (const [name, wrap] of wrappers) {
    it(`${name} carries capabilities, limits and route through`, () => {
      const wrapped = wrap(declaringProvider());
      expect(wrapped.capabilities).toBe(CAPABILITIES);
      expect(wrapped.limits).toBe(LIMITS);
      expect(wrapped.route).toBe(ROUTE);
    });

    it(`${name} invents nothing for a route that declares nothing`, () => {
      const wrapped = wrap(bare);
      expect("capabilities" in wrapped).toBe(false);
      expect("limits" in wrapped).toBe(false);
      expect("route" in wrapped).toBe(false);
    });
  }

  it("survives the whole stack a daemon composes, so the reservation is sized from the ROUTE", async () => {
    const ledger = createSpendBudgetLedger({ policy });
    const composed = createSpendBudgetedModelProvider(
      withModelProviderOperationDeadline(createRetryingModelProvider(declaringProvider(), {}), 10_000),
      ledger
    );
    expect(deriveOutputReserveTokens(composed)).toBe(MAX_DERIVED_OUTPUT_RESERVE_TOKENS);

    const reservation = await ledger.reserve(composed, {
      agent: { id: "a", name: "A", instructions: "i", model: "declaring:route", modalities: ["text"], tools: [] },
      messages: [{ role: "user", content: "hello" }],
      modalities: ["text"]
    });
    expect(reservation.maxOutputTokens).toBe(MAX_DERIVED_OUTPUT_RESERVE_TOKENS);
  });
});

describe("a failover declares the NARROWEST limits, and only when every route declares", () => {
  const narrow = { ...declaringProvider("narrow:route"), limits: { ...LIMITS, outputTokens: { value: 4_096, source: "builtin" as const } } };

  it("takes the narrower ceiling so a reservation fits whichever route the call lands on", () => {
    const failover = createProviderFailover({ providers: [declaringProvider(), narrow] });
    expect(failover.limits?.outputTokens?.value).toBe(4_096);
    expect(deriveOutputReserveTokens(failover)).toBe(4_096);
  });

  it("declares nothing when any member declares nothing — unknown is not unbounded", () => {
    const failover = createProviderFailover({ providers: [declaringProvider(), bare] });
    expect("limits" in failover).toBe(false);
    expect(deriveOutputReserveTokens(failover)).toBeUndefined();
  });

  it("never claims a single canonical route identity it does not have", () => {
    const failover = createProviderFailover({ providers: [declaringProvider(), narrow] });
    expect("route" in failover).toBe(false);
  });
});

describe("modelProviderDeclaration", () => {
  it("is a spreadable projection that omits what is absent", () => {
    expect(modelProviderDeclaration(declaringProvider())).toEqual({ capabilities: CAPABILITIES, limits: LIMITS, route: ROUTE });
    expect(modelProviderDeclaration(bare)).toEqual({});
  });
});
