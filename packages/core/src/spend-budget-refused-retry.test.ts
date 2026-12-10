// A request the vendor refused before doing any work (a 429 that is not a spent quota, 408, 409, 502, 503, 504, 529)
// costs nothing, so under the default retry each refused attempt must release its reservation, not be charged
// as a failed call. Otherwise a few 429s use up a tight block-mode budget that the run's usage never shows.
import { describe, expect, it } from "vitest";
import { runAgent } from "./framework.js";
import { createProviderFromModel } from "./models.js";
import { createSpendBudgetLedger, createSpendBudgetedModelProvider } from "./spend-budget.js";
import type { ModelProvider, ModelRequest } from "./types.js";

const MODEL = "groq:openai/gpt-oss-120b";
const PRICE = { [MODEL]: { inputPerMillionUsd: 5, outputPerMillionUsd: 20 } };
const USAGE = { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 };
const answer = (stream: boolean) => stream
  ? new Response(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "Hello there." }, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: USAGE })}\n\ndata: [DONE]\n\n`, { status: 200, headers: { "content-type": "text/event-stream" } })
  : new Response(JSON.stringify({ choices: [{ index: 0, message: { role: "assistant", content: "Hello there." }, finish_reason: "stop" }], usage: USAGE }), { status: 200, headers: { "content-type": "application/json" } });
const refused = (status: number) => () => new Response(JSON.stringify({ error: { message: status === 429 ? "Rate limit reached, please try again in 1ms" : "upstream unavailable" } }), { status, headers: { "content-type": "application/json", "retry-after-ms": "1" } });

/** A provider whose wire answers `refusals` first, then 200; and the `max_tokens` each request carried. */
function wire(refusals: (() => Response)[]) {
  const caps: (number | undefined)[] = [];
  const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as { max_tokens?: number; max_completion_tokens?: number; stream?: boolean };
    caps.push(body.max_tokens ?? body.max_completion_tokens);
    return refusals[caps.length - 1]?.() ?? answer(body.stream === true);
  }) as unknown as typeof fetch;
  return { caps, provider: createProviderFromModel(MODEL, { apiKey: "k", fetch: fetchImpl, retry: { baseDelayMs: 1, maxDelayMs: 1 } }) };
}

describe("spend budget under the default retry: a refused attempt is not charged", () => {
  it("runAgent: three 429s then an answer fit a budget that one answer fits, and the ledger matches the reported cost", async () => {
    const baseline = wire([]);
    const clean = await runAgent({ name: "a", instructions: "Say hello.", model: MODEL }, "hi", { providers: [baseline.provider], spendBudget: { maxRunUsd: 0.03, priceTable: PRICE } });
    const flaky = wire([refused(429), refused(429), refused(429)]);
    const retried = await runAgent({ name: "a", instructions: "Say hello.", model: MODEL }, "hi", { providers: [flaky.provider], spendBudget: { maxRunUsd: 0.03, priceTable: PRICE } });
    expect(flaky.caps).toHaveLength(4);
    // Each refused attempt released its hold, so the attempt that answered got the same output cap as a clean run.
    expect(flaky.caps.at(-1)).toBe(baseline.caps[0]);
    expect(retried.content).toBe("Hello there.");
    expect(retried.usage?.costUsd).toBeCloseTo(clean.usage?.costUsd ?? Number.NaN, 12);
  });

  it("the ledger settles each refused status as not dispatched, and still charges a 500 and a network failure in full", async () => {
    const request = { agent: { id: "a", name: "a", instructions: "", model: MODEL }, messages: [{ role: "user", content: "hi" }], tools: [], modalities: ["text"] } as unknown as ModelRequest;
    for (const status of [408, 409, 429, 502, 503, 504, 529]) {
      const ledger = createSpendBudgetLedger({ policy: { maxRunUsd: 1, priceTable: PRICE } });
      const provider = createSpendBudgetedModelProvider(createProviderFromModel(MODEL, { apiKey: "k", retry: false, fetch: (async () => refused(status)()) as unknown as typeof fetch }), ledger);
      await expect(provider.generate(request)).rejects.toThrow(String(status));
      expect(ledger.snapshot().usd, String(status)).toBe(0);
      const streamed = createSpendBudgetedModelProvider(createProviderFromModel(MODEL, { apiKey: "k", retry: false, fetch: (async () => refused(status)()) as unknown as typeof fetch }), ledger);
      await expect((async () => { for await (const _ of streamed.stream!(request)) { /* drain */ } })()).rejects.toThrow(String(status));
      expect(ledger.snapshot().usd, `${status} stream`).toBe(0);
    }
    for (const failure of [async () => refused(500)(), async () => { throw new TypeError("fetch failed"); }]) {
      const ledger = createSpendBudgetLedger({ policy: { maxRunUsd: 1, priceTable: PRICE } });
      const provider = createSpendBudgetedModelProvider(createProviderFromModel(MODEL, { apiKey: "k", retry: false, fetch: failure as unknown as typeof fetch }), ledger);
      await expect(provider.generate(request)).rejects.toThrow();
      expect(ledger.snapshot().usd).toBeGreaterThan(0);
    }
  });

  it("a stream that fails with a refused status after it started is charged: the vendor may have done work", async () => {
    const request = { agent: { id: "a", name: "a", instructions: "", model: "late" }, messages: [{ role: "user", content: "hi" }], tools: [], modalities: ["text"] } as unknown as ModelRequest;
    const { ModelProviderHttpError } = await import("./model-provider-http-error.js");
    const late: ModelProvider = {
      id: "late",
      supports: ["text"],
      honorsMaxOutputTokens: true,
      hardBudget: { estimateInputTokens: () => 10 },
      generate: async () => { throw new Error("unused"); },
      async *stream() {
        yield { kind: "model.stream.delta", content: "partial" };
        throw new ModelProviderHttpError("Model provider late failed: 503 {}", 503);
      }
    };
    const ledger = createSpendBudgetLedger({ policy: { maxRunUsd: 1, priceTable: { late: PRICE[MODEL]! } } });
    const provider = createSpendBudgetedModelProvider(late, ledger);
    await expect((async () => { for await (const _ of provider.stream!(request)) { /* drain */ } })()).rejects.toThrow("503");
    expect(ledger.snapshot().usd).toBeGreaterThan(0);
  });
});
