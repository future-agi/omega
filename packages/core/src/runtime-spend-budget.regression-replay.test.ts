import { describe, expect, it } from "vitest";
import { ModelProviderHttpError, isRefusedModelRequest } from "./model-provider-http-error.js";
import { createRetryingModelProvider } from "./model-retry.js";
import { createSpendBudgetedModelProvider, OmegaSpendBudgetExceededError } from "./spend-budget.js";
import { ledger, physical, REQUEST, USAGE, wire } from "./t0-replay.fixture.js";

// R1 specification probes. This is the core task budget, NOT proof of a customer payment debit.
// A failure routes to the Core owner plus the SDK/gateway money boundary for contract confirmation.
describe("T0 R1 admission and physical-attempt money invariants", () => {
  for (const status of [400, 401, 402, 403, 404, 422, 429]) {
    it(`R1 refused HTTP ${status} with dispatched=false releases its hold once`, async () => {
      const error = Object.assign(new ModelProviderHttpError(`fixture refusal ${status}`, status), { metadata: { dispatched: false } });
      let calls = 0;
      const raw = physical(async () => { calls++; throw error; });
      const { value, events } = ledger();
      const provider = createSpendBudgetedModelProvider(createRetryingModelProvider(raw, { maxRetries: 0 }), value);
      await expect(provider.generate(REQUEST)).rejects.toBe(error);
      expect(calls).toBe(1);
      expect(events.filter((event) => event.kind === "settled")).toHaveLength(1);
      expect(value.reservedSnapshot().totalTokens).toBe(0);
      expect(value.snapshot()).toMatchObject({ usd: 0, totalTokens: 0 });
    });
    for (const dispatched of [true, undefined]) {
      it(`R1 HTTP ${status} dispatched=${String(dispatched)} provisionally spends the estimate and flags outcome unknown`, async () => {
        const error = Object.assign(new ModelProviderHttpError(`fixture ambiguous ${status}`, status), {
          metadata: dispatched === undefined ? {} : { dispatched }
        });
        let calls = 0;
        const { value, events } = ledger();
        const provider = createSpendBudgetedModelProvider(physical(async () => { calls++; throw error; }), value);
        await expect(provider.generate(REQUEST)).rejects.toBe(error);
        expect(calls).toBe(1);
        // Core local caps count uncertain work provisionally; this is not managed billing settlement.
        expect(value.reservedSnapshot().totalTokens).toBe(0);
        expect(value.snapshot().totalTokens).toBe(30);
        expect(events.find((event) => event.kind === "settled")).toMatchObject({
          settlement: { outcome: "outcome_unknown", conservative: true }
        });
      });
    }
  }

  it("R1 dispatched=true overrides a retryable 502 refusal marker", async () => {
    const error = Object.assign(new ModelProviderHttpError("fixture 502 after upstream dispatch", 502), { metadata: { dispatched: true } });
    let calls = 0;
    const provider = createRetryingModelProvider(physical(async () => { calls++; throw error; }), {
      maxRetries: 2, sleep: async () => {}, isAdditionalReplaySafe: isRefusedModelRequest
    });
    await expect(provider.generate(REQUEST)).rejects.toBe(error);
    expect(calls).toBe(1);
  });

  it("R1 real HTTP adapter preserves dispatched evidence from the response header, not the body", async () => {
    const { provider, bodies } = wire([() => Response.json({ error: { message: "fixture refusal" }, metadata: { dispatched: true } }, { status: 402, headers: { "x-agentcc-dispatched": "false" } })]);
    const error = await provider.generate(REQUEST).catch((caught: unknown) => caught);
    expect(bodies).toHaveLength(1);
    expect(error).toMatchObject({ status: 402 });
    expect(error).not.toHaveProperty("metadata");
    expect(error).not.toHaveProperty("gatewayEvidence");
  });

  it("R1 duplicate terminal delivery cannot settle one reservation twice", async () => {
    const { value, events } = ledger();
    const reservation = await value.reserve(physical(async () => ({ content: "unused" })), REQUEST);
    const results = await Promise.allSettled([
      value.settle(reservation, "completed", USAGE),
      value.settle(JSON.parse(JSON.stringify(reservation)), "completed", USAGE)
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(events.filter((event) => event.kind === "settled")).toHaveLength(1);
    expect(value.snapshot().totalTokens).toBe(15);
    expect(value.reservedSnapshot().totalTokens).toBe(0);
  });

  it("R1 local settle records actual measured spend and an overrun retains incident evidence", async () => {
    const { value, events } = ledger();
    const reservation = await value.reserve(physical(async () => ({ content: "unused" })), REQUEST);
    await expect(value.settle(reservation, "completed", { inputTokens: 10, outputTokens: 40, totalTokens: 50 }))
      .rejects.toBeInstanceOf(OmegaSpendBudgetExceededError);
    expect(events.some((event) => event.kind === "blocked" && event.phase === "settlement")).toBe(true);
    expect(value.snapshot().usd).toBeCloseTo(90 / 1_000_000, 12);
  });
});
