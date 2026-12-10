import { describe, expect, it } from "vitest";
import { ModelProviderHttpError, isRefusedModelRequest, modelProviderHttpError } from "./model-provider-http-error.js";
import { createRetryingModelProvider } from "./model-retry.js";
import { createSpendBudgetLedger, createSpendBudgetedModelProvider } from "./spend-budget.js";
import { captureOneKeyGatewayEvidence, withOneKeyGatewayEvidence } from "./one-key-gateway-evidence.js";
import { OneKeyGatewayOutcomeUnknownError } from "./one-key-gateway-outcome.js";
import { normalizeModelUsage } from "./models.js";
import { collectModelStream } from "./streaming.js";
import { completed, ledger, physical, PRICE, REQUEST, wire } from "./t0-replay.fixture.js";
import type { ModelProvider } from "./types.js";

// New controls. Injected responses only; these tests make no real requests.
const headers = [
  ["false", false], ["true", true], ["unknown", "unknown"],
  ["TRUE", "unknown"], ["false, false", "unknown"], ["", "unknown"]
] as const;
const methods = ["generate", "stream"] as const;
function fail(error: unknown, called: () => void): ModelProvider {
  return { ...physical(async () => { called(); throw error; }),
    async *stream() { called(); throw error; } };
}
function invoke(provider: ModelProvider, method: typeof methods[number]) {
  return method === "generate" ? provider.generate(REQUEST) : collectModelStream(provider.stream!(REQUEST));
}

describe("T0 dispatch metadata boundary", () => {
  for (const [header, dispatched] of headers) {
    it(`reads only the exact dispatch response header ${JSON.stringify(header)}`, async () => {
      const response = Response.json({ metadata: { dispatched: false }, error: { dispatched: false } }, {
        status: 502, headers: { "x-agentcc-dispatched": header }
      });
      const gatewayResponse = response.clone();
      // D2: only the explicit gateway transport capture grants this header authority.
      captureOneKeyGatewayEvidence(gatewayResponse);
      const direct = await modelProviderHttpError("fixture", response);
      expect(direct).not.toHaveProperty("metadata");
      expect(direct).not.toHaveProperty("gatewayEvidence");
      expect(isRefusedModelRequest(direct)).toBe(true);
      const error = await modelProviderHttpError("fixture", gatewayResponse);
      expect(error).toMatchObject({ metadata: { dispatched } });
      expect(Object.isFrozen(error.metadata)).toBe(true);
      expect(isRefusedModelRequest(error)).toBe(dispatched === false);
    });
  }

  it("does not promote a body claim on a legacy generic response without a dispatch header", async () => {
    const error = await modelProviderHttpError("fixture", Response.json({ metadata: { dispatched: false } }, { status: 429 }));
    // Explicit compatibility boundary: no dispatch surface keeps the pre-existing generic-provider policy.
    // This is not proof that the request was refused or that missing evidence is safe on managed routes.
    expect(error).not.toHaveProperty("metadata");
    expect(error).not.toHaveProperty("gatewayEvidence");
    expect(isRefusedModelRequest(error)).toBe(true);
  });

  it("snapshots the dispatch header before awaiting the body", async () => {
    const response = new Response("unused", { status: 402, headers: { "x-agentcc-dispatched": "false" } });
    Object.defineProperty(response, "text", { value: async () => {
      response.headers.set("x-agentcc-dispatched", "true");
      return JSON.stringify({ metadata: { dispatched: true } });
    } });
    const error = await modelProviderHttpError("fixture", response);
    expect(error).not.toHaveProperty("metadata");
    expect(error).not.toHaveProperty("gatewayEvidence");
    expect(error.status).toBe(402);
  });

  it("uses the captured one-key snapshot rather than subsequently mutated headers", async () => {
    const response = new Response("fixture", { status: 502, headers: { "x-agentcc-dispatched": "true" } });
    const captured = captureOneKeyGatewayEvidence(response);
    response.headers.set("x-agentcc-dispatched", "false");
    const error = await modelProviderHttpError("fixture", response);
    expect(error.gatewayEvidence).toBe(captured);
    expect(error).toMatchObject({ metadata: { dispatched: true } });
    expect(isRefusedModelRequest(error)).toBe(false);
  });

  it("treats a missing header on a captured one-key response as unknown, never as refusal", async () => {
    const response = Response.json({ metadata: { dispatched: false } }, { status: 429 });
    captureOneKeyGatewayEvidence(response);
    const error = await modelProviderHttpError("fixture", response);
    expect(error).toMatchObject({ metadata: { dispatched: "unknown" } });
    expect(isRefusedModelRequest(error)).toBe(false);
  });

  for (const method of methods) {
    it(`preserves header-only typed evidence through the real ${method} adapter`, async () => {
      const { provider, bodies } = wire([() => Response.json({ metadata: { dispatched: true } }, {
        status: 402, headers: { "x-agentcc-dispatched": "false" }
      })]);
      const error = await invoke(provider, method).catch((caught: unknown) => caught);
      expect(error).toMatchObject({ status: 402 });
      expect(error).not.toHaveProperty("metadata");
      expect(error).not.toHaveProperty("gatewayEvidence");
      expect(bodies).toHaveLength(1);
    });

    for (const dispatched of [true, undefined, "unknown"] as const) {
      it(`${method} cannot override explicit dispatch uncertainty ${String(dispatched)} with replay permission`, async () => {
        const error = Object.assign(new ModelProviderHttpError("fixture ambiguous 502", 502), {
          metadata: dispatched === undefined ? {} : { dispatched }, replaySafe: true
        });
        let calls = 0;
        const provider = createRetryingModelProvider(fail(error, () => { calls++; }), {
          maxRetries: 2, isAdditionalReplaySafe: () => true, isTransient: () => true, sleep: async () => {}
        });
        await expect(invoke(provider, method)).rejects.toBe(error);
        expect(calls).toBe(1);
      });
    }

    for (const dispatched of [false, true, "unknown"] as const) {
      it(`${method} records one local settlement for typed dispatch ${String(dispatched)}`, async () => {
        const error = Object.assign(new ModelProviderHttpError("fixture 402", 402), { metadata: { dispatched } });
        const { value, events } = ledger();
        let calls = 0;
        const provider = createSpendBudgetedModelProvider(fail(error, () => { calls++; }), value);
        await expect(invoke(provider, method)).rejects.toBe(error);
        expect(calls).toBe(1);
        expect(value.reservedSnapshot().totalTokens).toBe(0);
        expect(value.snapshot().totalTokens).toBe(dispatched === false ? 0 : 30);
        expect(events.filter((event) => event.kind === "settled")).toHaveLength(1);
        expect(events.find((event) => event.kind === "settled")).toMatchObject({ settlement: {
          outcome: dispatched === false ? "not_dispatched" : "outcome_unknown", conservative: dispatched !== false
        } });
      });
    }
  }

  for (const shape of ["cause", "aggregate"] as const) {
    it(`dispatch uncertainty dominates replay permission in a ${shape} chain`, async () => {
      const cause = Object.assign(new ModelProviderHttpError("fixture 502", 502), { metadata: { dispatched: true } });
      const error = shape === "cause" ? new Error("wrapper", { cause }) : new AggregateError([cause], "wrapper");
      Object.assign(error, { replaySafe: true });
      let calls = 0;
      const provider = createRetryingModelProvider(fail(error, () => { calls++; }), { maxRetries: 2, sleep: async () => {} });
      await expect(provider.generate(REQUEST)).rejects.toBe(error);
      expect(calls).toBe(1);
    });
  }

  it("keeps explicitly non-dispatched transient retries possible and free", async () => {
    const error = Object.assign(new ModelProviderHttpError("fixture 502", 502), { metadata: { dispatched: false } });
    const { value } = ledger();
    let calls = 0;
    const provider = createSpendBudgetedModelProvider(createRetryingModelProvider(physical(async () => {
      if (++calls === 1) throw error;
      return completed();
    }), { maxRetries: 1, sleep: async () => {}, isAdditionalReplaySafe: isRefusedModelRequest }), value);
    await expect(provider.generate(REQUEST)).resolves.toMatchObject({ content: "done" });
    expect(calls).toBe(2);
    expect(value.snapshot().totalTokens).toBe(15);
  });

  it("provisional unknown spend blocks a later physical dispatch at the local cap", async () => {
    const error = Object.assign(new ModelProviderHttpError("fixture ambiguous 502", 502), { metadata: {} });
    const value = createSpendBudgetLedger({ policy: { maxRunTokens: 30, reserveOutputTokens: 20, priceTable: PRICE } });
    let calls = 0;
    const provider = createSpendBudgetedModelProvider(fail(error, () => { calls++; }), value);
    await expect(provider.generate(REQUEST)).rejects.toBe(error);
    expect(value.snapshot().totalTokens).toBe(30);
    await expect(provider.generate(REQUEST)).rejects.toThrow();
    expect(calls).toBe(1);
  });

  it("flags a one-key no-response failure as local outcome unknown without billing settlement", async () => {
    const error = new OneKeyGatewayOutcomeUnknownError();
    const { value, events } = ledger();
    const provider = createSpendBudgetedModelProvider(fail(error, () => {}), value);
    await expect(provider.generate(REQUEST)).rejects.toBe(error);
    expect(value.snapshot().totalTokens).toBe(30);
    expect(events.find((event) => event.kind === "settled")).toMatchObject({ settlement: {
      outcome: "outcome_unknown", conservative: true
    } });
    expect(error.outcome).toBe("unknown");
  });

  it("releases local spend on captured non-dispatch evidence on a managed refusal", async () => {
    const error = withOneKeyGatewayEvidence(new Error("fixture managed refusal"), { dispatched: false });
    const { value } = ledger();
    const provider = createSpendBudgetedModelProvider(fail(error, () => {}), value);
    await expect(provider.generate(REQUEST)).rejects.toBe(error);
    expect(value.snapshot().totalTokens).toBe(0);
  });
});

describe("T0 nested reasoning subset normalization", () => {
  const rows = [
    { label: "reasoning subset", details: { reasoning_tokens: 3 }, output: 5, reasoning: 3 },
    { label: "zero", details: { reasoning_tokens: 0 }, output: 8, reasoning: undefined },
    { label: "oversized subset", details: { reasoning_tokens: 50 }, output: 0, reasoning: 8 },
    { label: "negative", details: { reasoning_tokens: -1 }, output: 8, reasoning: undefined },
    { label: "fractional", details: { reasoning_tokens: 1.5 }, output: 8, reasoning: undefined },
    { label: "string", details: { reasoning_tokens: "3" }, output: 8, reasoning: undefined },
    { label: "null", details: null, output: 8, reasoning: undefined }
  ];
  for (const row of rows) {
    it(`keeps completion conservation for ${row.label}`, () => {
      const usage = normalizeModelUsage({ prompt_tokens: 10, completion_tokens: 8, total_tokens: 18,
        completion_tokens_details: row.details });
      expect(usage?.outputTokens).toBe(row.output);
      expect(usage?.reasoningTokens).toBe(row.reasoning);
      if (row.label === "zero") expect(usage).not.toHaveProperty("reasoningTokens");
      expect((usage?.outputTokens ?? 0) + (usage?.reasoningTokens ?? 0)).toBe(8);
      expect(usage?.totalTokens).toBe(18);
    });
  }

  it("does not attach nested reasoning without its matching native output counter", () => {
    expect(normalizeModelUsage({ outputTokens: 8, completion_tokens_details: { reasoning_tokens: 3 } }))
      .toEqual({ outputTokens: 8 });
  });

  it("normalizes the matching Responses output detail without double counting", () => {
    expect(normalizeModelUsage({ input_tokens: 10, output_tokens: 8, total_tokens: 18,
      output_tokens_details: { reasoning_tokens: 3 } }))
      .toMatchObject({ inputTokens: 10, outputTokens: 5, reasoningTokens: 3, totalTokens: 18 });
  });
});
