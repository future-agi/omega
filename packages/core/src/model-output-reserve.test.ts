import { describe, expect, it } from "vitest";

import {
  DEFAULT_OUTPUT_RESERVE_TOKENS,
  MAX_DERIVED_OUTPUT_RESERVE_TOKENS,
  deriveOutputReserveTokens
} from "./model-output-reserve.js";
import { chatCompletionsModel } from "./framework.js";
import { ProviderRegistry } from "./models.js";
import { PidBudgetController } from "./pid-budget-controller.js";
import { OmegaRuntime, type OmegaRuntimeRunOptions } from "./runtime.js";
import { createSpendBudgetLedger } from "./spend-budget.js";
import type { ModelLimits } from "./model-registry/capabilities.js";
import type { ModelProvider, ModelRequest, ModelResponse } from "./types.js";

/**
 * GATE-EE-001. The per-call output reservation is ALSO the request's hard `maxOutputTokens`, so on a
 * reasoning route it bounds thinking and answer together. At the flat 1,024 a measured `gemini-3.5-flash`
 * turn spent 980 tokens reasoning, ended `MAX_TOKENS` and emitted no text and no tool call; at 8,192 the
 * same turn returned `STOP` with its tool call in 16 output tokens.
 */
function provider(limits?: ModelLimits): ModelProvider {
  return {
    id: "test:route",
    supports: ["text"],
    honorsMaxOutputTokens: true,
    billing: "paid",
    hardBudget: { estimateInputTokens: () => 100 },
    ...(limits !== undefined ? { limits } : {}),
    async generate(): Promise<ModelResponse> {
      return { content: "ok", usage: { inputTokens: 100, outputTokens: 5, totalTokens: 105 } };
    }
  };
}

const builtin = (value: number): ModelLimits => ({ outputTokens: { value, source: "builtin" } });

describe("deriveOutputReserveTokens", () => {
  it("gives a declaring route the measured reasoning-safe allowance, not the flat 1,024", () => {
    // gemini-3.5-flash's catalogued ceiling. Capped, because reserving 65,536 tokens of spend on every
    // call would exhaust a run's budget in reservations it never uses.
    expect(deriveOutputReserveTokens(provider(builtin(65_536)))).toBe(MAX_DERIVED_OUTPUT_RESERVE_TOKENS);
    expect(MAX_DERIVED_OUTPUT_RESERVE_TOKENS).toBe(8192);
  });

  it("never exceeds what the route says it can produce", () => {
    expect(deriveOutputReserveTokens(provider(builtin(4_096)))).toBe(4_096);
  });

  it("can only ever RAISE the allowance — a tiny declared limit cannot shrink today's behaviour", () => {
    expect(deriveOutputReserveTokens(provider(builtin(64)))).toBe(DEFAULT_OUTPUT_RESERVE_TOKENS);
  });

  it("declares nothing for a route that declares nothing, so every such caller is byte-identical", () => {
    expect(deriveOutputReserveTokens(provider())).toBeUndefined();
    expect(deriveOutputReserveTokens(provider({}))).toBeUndefined();
  });

  it("treats a nonsense declared limit as no declaration at all", () => {
    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(deriveOutputReserveTokens(provider({ outputTokens: { value: bad, source: "probe" } }))).toBeUndefined();
    }
  });
});

describe("the allowance leaves room for the question", () => {
  const limits = (context: number, output?: number): ModelLimits => ({
    contextTokens: { value: context, source: "builtin" }, ...(output !== undefined ? { outputTokens: { value: output, source: "builtin" } } : {})
  });

  it("is never more than a quarter of the window, also when the output limit equals the window", () => {
    expect(deriveOutputReserveTokens(provider(limits(8_192, 8_192)))).toBe(2_048);
    expect(deriveOutputReserveTokens(provider(limits(16_384, 15_000)))).toBe(4_096);
    expect(deriveOutputReserveTokens(provider(limits(32_768, 32_768)))).toBe(8_192);
    expect(deriveOutputReserveTokens(provider(limits(2_048, 2_048)))).toBe(512);
  });

  it("holds for a small model that lists no output limit, with and without reasoning", () => {
    expect(deriveOutputReserveTokens(provider(limits(2_048)))).toBe(512);
    expect(deriveOutputReserveTokens(provider(limits(8_192)))).toBeUndefined();
    expect(deriveOutputReserveTokens({ ...provider(limits(16_384)), capabilities: { reasoning: { value: "yes", source: "builtin" } } } as ModelProvider)).toBe(4_096);
  });

  it("leaves a model with a large window as it was", () => {
    expect(deriveOutputReserveTokens(provider(limits(1_050_000, 128_000)))).toBe(MAX_DERIVED_OUTPUT_RESERVE_TOKENS);
  });

  it("sends that allowance and keeps a number the caller set", async () => {
    const ledger = createSpendBudgetLedger({ policy: { maxRunTokens: 100_000 } });
    const request: ModelRequest = { agent: { id: "a", name: "A", instructions: "i", model: "test:route", tools: [] }, messages: [{ role: "user", content: "hello" }], modalities: ["text"] };
    expect((await ledger.reserve(provider(limits(8_192, 8_192)), request)).maxOutputTokens).toBe(2_048);
    expect((await ledger.reserve(provider(limits(8_192, 8_192)), { ...request, maxOutputTokens: 6_000 })).maxOutputTokens).toBe(6_000);
  });
});

describe("a number set for the run, on a model with a small window", () => {
  /** The `max_tokens` that a run under a spend budget sends to a server whose output limit is 8,192. */
  async function sent(window: number, options: OmegaRuntimeRunOptions): Promise<number[]> {
    const caps: number[] = [];
    const model = chatCompletionsModel({
      id: "local-small", model: "local-small", baseUrl: "http://127.0.0.1:9/v1", apiKey: "k",
      limits: { contextTokens: { value: window, source: "user" }, outputTokens: { value: 8_192, source: "user" } },
      fetch: (async (_url: unknown, init?: RequestInit) => {
        caps.push((JSON.parse(String(init?.body)) as { max_tokens: number }).max_tokens);
        return Response.json({ id: "c", choices: [{ index: 0, message: { role: "assistant", content: "Done." }, finish_reason: "stop" }], usage: { prompt_tokens: 20, completion_tokens: 2, total_tokens: 22 } });
      }) as typeof fetch
    });
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(model), streaming: "off", spendBudget: { maxRunTokens: 200_000 } });
    await runtime.run({ id: "a", name: "A", instructions: "Write.", model: model.id, tools: [], sandbox: { mode: "none" } }, { input: "Go." }, options);
    return caps;
  }

  for (const [window, quarter] of [[8_192, 2_048], [16_384, 4_096]] as const) {
    it(`is sent as it is with a window of ${window}, and only a run without one gets a quarter`, async () => {
      for (const set of [5_000, 8_000]) {
        expect(await sent(window, { modelSettings: { maxOutputTokens: set } })).toEqual([set]);
        expect(await sent(window, { pidBudgetController: new PidBudgetController({ baseMaxOutputTokens: set }) })).toEqual([set]);
      }
      expect(await sent(window, {})).toEqual([quarter]);
      // The controller's built-in cap is a number of Omega's own, not one that somebody set.
      expect(await sent(window, { pidBudgetController: new PidBudgetController() })).toEqual([quarter]);
    });
  }
});

describe("the hard reservation reaches the wire", () => {
  const request: ModelRequest = {
    agent: { id: "a", name: "A", instructions: "i", model: "test:route", modalities: ["text"], tools: [] },
    messages: [{ role: "user", content: "hello" }],
    modalities: ["text"]
  };
  const policy = { mode: "block" as const, maxRunTokens: 1_000_000, priceTable: { "test:route": { inputPerMillionUsd: 1, outputPerMillionUsd: 1 } } };

  it("reserves the DERIVED allowance for a declaring route", async () => {
    const ledger = createSpendBudgetLedger({ policy });
    const reservation = await ledger.reserve(provider(builtin(65_536)), request);
    expect(reservation.maxOutputTokens).toBe(MAX_DERIVED_OUTPUT_RESERVE_TOKENS);
  });

  it("reserves the flat default for a route that declares nothing", async () => {
    const ledger = createSpendBudgetLedger({ policy });
    const reservation = await ledger.reserve(provider(), request);
    expect(reservation.maxOutputTokens).toBe(DEFAULT_OUTPUT_RESERVE_TOKENS);
  });

  it("never derives over an explicit caller or policy ceiling", async () => {
    const explicitRequest: ModelRequest = { ...request, maxOutputTokens: 256 };
    const byCaller = await createSpendBudgetLedger({ policy }).reserve(provider(builtin(65_536)), explicitRequest);
    expect(byCaller.maxOutputTokens).toBe(256);

    const byPolicy = await createSpendBudgetLedger({ policy: { ...policy, reserveOutputTokens: 512 } })
      .reserve(provider(builtin(65_536)), request);
    expect(byPolicy.maxOutputTokens).toBe(512);
  });

  it("still yields to the run's remaining token budget near exhaustion", async () => {
    const ledger = createSpendBudgetLedger({ policy: { ...policy, maxRunTokens: 2_000 } });
    const reservation = await ledger.reserve(provider(builtin(65_536)), request);
    // The route would take 8,192; only ~2,000 minus the input estimate is affordable, and the narrower
    // bound must win — raising the reservation must never widen a run's ceiling.
    expect(reservation.maxOutputTokens).toBeLessThan(MAX_DERIVED_OUTPUT_RESERVE_TOKENS);
    expect(reservation.maxOutputTokens).toBeGreaterThan(0);
  });
});
