/**
 * The cached part of a prompt on OpenAI-compatible routes (chat completions, Responses) is counted as
 * `cacheReadInputTokens`, a breakdown inside `inputTokens`, and spend prices it at the cache rate, as the
 * Vertex route does. Before, only Anthropic's top-level keys were read, so every cached token on these routes
 * was charged at the full input rate (LAB, 2026-10-19: Omega recorded 0% of GLM-5 prompt tokens as cached,
 * OpenCode 38.8% on the same endpoint).
 *
 * Every case here is the SUBSET shape: the cached count is part of the prompt count, so a count larger than the
 * prompt is capped at it. Anthropic's SEPARATE shape is in model-usage-cached-tokens.test.ts.
 */
import { describe, expect, it } from "vitest";
import {
  ChatCompletionsCompatibleProvider,
  OmegaSpendBudgetExceededError,
  StructuredResponsesProvider,
  collectModelStream,
  createSpendBudgetLedger,
  createSpendBudgetedModelProvider,
  normalizeModelUsage,
  type AgentSpec,
  type ModelProvider,
  type ModelRequest,
  type ModelStreamEvent,
  type OmegaModelPrice,
  type OmegaSpendAttemptSettlement
} from "./index.js";

const agent: AgentSpec = { id: "agent_cached_input", name: "Cached Input", instructions: "Answer briefly.", model: "m", sandbox: { mode: "none" } };
const request: ModelRequest = { agent, messages: [{ role: "user", content: "x".repeat(8_000) }], tools: [], modalities: ["text"], maxOutputTokens: 32 };
// 7,000 prompt tokens of which 5,000 came from the cache, and 20 generated.
const chatUsage = { prompt_tokens: 7_000, completion_tokens: 20, total_tokens: 7_020, prompt_tokens_details: { cached_tokens: 5_000 } };
const reported = { inputTokens: 7_000, outputTokens: 20, totalTokens: 7_020, cacheReadInputTokens: 5_000 };

function sse(chunks: readonly object[]): string {
  return `${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`;
}

function chatProvider(id: string, stream: boolean): ChatCompletionsCompatibleProvider {
  return new ChatCompletionsCompatibleProvider({
    id,
    model: "m",
    baseUrl: "https://example.test/v1",
    apiKey: "k",
    fetch: async () => stream
      ? new Response(sse([
          { id: "c1", choices: [{ index: 0, delta: { role: "assistant", content: "Done." }, finish_reason: "stop" }] },
          // include_usage: the usage arrives in a final chunk with no choices.
          { id: "c1", choices: [], usage: chatUsage }
        ]), { headers: { "content-type": "text/event-stream" } })
      : Response.json({ id: "c1", choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "Done." } }], usage: chatUsage })
  });
}

async function streamed(provider: ModelProvider): Promise<ModelStreamEvent[]> {
  const events: ModelStreamEvent[] = [];
  for await (const event of provider.stream!(request)) events.push(event);
  return events;
}

/** One call through a spend ledger; returns the settled charge in micro-USD. */
async function settledMicroUsd(provider: ModelProvider, stream: boolean, priceTable?: Readonly<Record<string, OmegaModelPrice>>): Promise<number> {
  const settlements: OmegaSpendAttemptSettlement[] = [];
  const ledger = createSpendBudgetLedger({
    policy: { maxRunUsd: 1, reserveOutputTokens: 32, ...(priceTable !== undefined ? { priceTable } : {}) },
    onSettle: (settlement) => { settlements.push(settlement); }
  });
  const budgeted = createSpendBudgetedModelProvider(provider, ledger);
  if (stream) await streamed(budgeted);
  else await budgeted.generate(request);
  expect(settlements).toHaveLength(1);
  expect(settlements[0]?.conservative).toBe(false);
  return Math.round(settlements[0]!.chargedSpend.usd * 1_000_000);
}

describe("normalizeModelUsage, subset shape: the cached part of an OpenAI-compatible prompt", () => {
  it("subset: reads chat-completions prompt_tokens_details.cached_tokens as cacheReadInputTokens, inside inputTokens", () => {
    expect(normalizeModelUsage({ ...chatUsage, completion_tokens_details: { reasoning_tokens: 8 } })).toEqual({ ...reported, outputTokens: 12, reasoningTokens: 8 });
    // A reported miss stays 0. A count that is not a non-negative integer adds no field, as an unreported one.
    expect(normalizeModelUsage({ prompt_tokens: 50, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 0 } }))
      .toEqual({ inputTokens: 50, outputTokens: 5, cacheReadInputTokens: 0 });
    for (const cached of [-1, 1.5, "5000", null]) {
      expect(normalizeModelUsage({ prompt_tokens: 50, completion_tokens: 5, prompt_tokens_details: { cached_tokens: cached, audio_tokens: 0 } }))
        .toEqual({ inputTokens: 50, outputTokens: 5 });
    }
    // A proxy in front of Anthropic also sends the top-level key for the same tokens: they count once.
    expect(normalizeModelUsage({ ...chatUsage, cache_read_input_tokens: 5_000 })).toEqual(reported);
  });

  it("subset: reads Responses input_tokens_details.cached_tokens the same way, and each breakdown only beside its own count", () => {
    expect(normalizeModelUsage({
      input_tokens: 7_000,
      input_tokens_details: { cached_tokens: 5_000 },
      output_tokens: 20,
      output_tokens_details: { reasoning_tokens: 8 },
      total_tokens: 7_020
    })).toEqual({ ...reported, outputTokens: 12, reasoningTokens: 8 });
    expect(normalizeModelUsage({ input_tokens: 50, output_tokens: 5, prompt_tokens_details: { cached_tokens: 40 } }))
      .toEqual({ inputTokens: 50, outputTokens: 5 });
    expect(normalizeModelUsage({ prompt_tokens: 50, completion_tokens: 5, input_tokens_details: { cached_tokens: 40 } }))
      .toEqual({ inputTokens: 50, outputTokens: 5 });
  });

  // Lead ruling 341: this case CHANGED. It ignored a cached count larger than the prompt; a subset count is capped at it.
  it("subset: caps a cached count larger than the count it breaks down at that count, on both wires, and keeps one equal to it", () => {
    expect(normalizeModelUsage({ prompt_tokens: 100, completion_tokens: 1, prompt_tokens_details: { cached_tokens: 10_000_000 } }))
      .toEqual({ inputTokens: 100, outputTokens: 1, cacheReadInputTokens: 100 });
    expect(normalizeModelUsage({ input_tokens: 100, output_tokens: 1, input_tokens_details: { cached_tokens: 101 } }))
      .toEqual({ inputTokens: 100, outputTokens: 1, cacheReadInputTokens: 100 });
    expect(normalizeModelUsage({ prompt_tokens: 100, completion_tokens: 1, prompt_tokens_details: { cached_tokens: 100 } }))
      .toEqual({ inputTokens: 100, outputTokens: 1, cacheReadInputTokens: 100 });
  });
});

describe("providers report the cached prompt tokens (subset shape)", () => {
  it("subset, chat completions: a non-streamed generate()", async () => {
    expect((await chatProvider("chat", false).generate(request)).usage).toEqual(reported);
  });

  it("subset, chat completions: the stream's final usage chunk", async () => {
    const response = await collectModelStream(await streamed(chatProvider("chat", true)));
    expect(response.usage).toEqual(reported);
  });

  it("subset, Responses: a non-streamed generate() and the response.completed event", async () => {
    const usage = { input_tokens: 7_000, input_tokens_details: { cached_tokens: 5_000 }, output_tokens: 20, total_tokens: 7_020 };
    const responses = (stream: boolean): StructuredResponsesProvider => new StructuredResponsesProvider({
      id: "responses",
      model: "m",
      baseUrl: "https://example.test/v1",
      fetch: async () => stream
        ? new Response(sse([
            { type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "Done." },
            { type: "response.completed", response: { id: "r1", status: "completed", usage } }
          ]), { headers: { "content-type": "text/event-stream" } })
        : Response.json({ id: "r1", output_text: "Done.", output: [], usage })
    });
    expect((await responses(false).generate(request)).usage).toEqual(reported);
    expect((await collectModelStream(await streamed(responses(true)))).usage).toEqual(reported);
  });
});

describe("spend prices the cached prompt tokens at the cache rate (subset shape)", () => {
  it("subset: settles a chat-completions call at the price table's cache rate, streamed or not", async () => {
    // 2,000 uncached at $2/M + 5,000 cached at $0.20/M + 20 output at $8/M = $0.00516 (all at $2/M: $0.01416).
    const table = { chat: { inputPerMillionUsd: 2, outputPerMillionUsd: 8, cacheReadPerMillionUsd: 0.2 } };
    expect(await settledMicroUsd(chatProvider("chat", false), false, table)).toBe(5_160);
    expect(await settledMicroUsd(chatProvider("chat", true), true, table)).toBe(5_160);
  });

  it("subset: prices GLM-5 on vertex-maas (global) at its built-in rates, cached input at the cache-hit rate", async () => {
    // 2,000 uncached at $1/M + 5,000 cached at $0.10/M + 20 output at $3.20/M = $0.002564.
    expect(await settledMicroUsd(chatProvider("vertex-maas:zai-org/glm-5-maas", false), false)).toBe(2_564);
    expect(await settledMicroUsd(chatProvider("vertex-maas:zai-org/glm-5-maas", true), true)).toBe(2_564);
  });

  it("subset: a report claiming more cached tokens than prompt tokens cannot credit a USD ceiling, on both wires", async () => {
    // The first call reports 10M cached tokens beside a 100-token prompt. Every later call is an honest $0.11
    // call: 100k prompt tokens of which 50k were cached (50k at $2/M + 50k at $0.20/M). Read unbounded, the first
    // call was charged -$18 and all 20 calls ran; with cached tokens not read at all, each honest call cost $0.20.
    const shapes = {
      chat: [
        { prompt_tokens: 100, completion_tokens: 1, total_tokens: 101, prompt_tokens_details: { cached_tokens: 10_000_000 } },
        { prompt_tokens: 100_000, completion_tokens: 0, total_tokens: 100_000, prompt_tokens_details: { cached_tokens: 50_000 } }
      ],
      responses: [
        { input_tokens: 100, output_tokens: 1, total_tokens: 101, input_tokens_details: { cached_tokens: 10_000_000 } },
        { input_tokens: 100_000, output_tokens: 0, total_tokens: 100_000, input_tokens_details: { cached_tokens: 50_000 } }
      ]
    };
    for (const [shape, [bad, honest]] of Object.entries(shapes)) {
      let dispatched = 0;
      const fetch = async (): Promise<Response> => {
        const usage = dispatched++ === 0 ? bad : honest;
        return shape === "chat"
          ? Response.json({ id: "c1", choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "Done." } }], usage })
          : Response.json({ id: "r1", output_text: "Done.", output: [], usage });
      };
      const options = { id: shape, model: "m", baseUrl: "https://example.test/v1", apiKey: "k", fetch };
      const provider = shape === "chat" ? new ChatCompletionsCompatibleProvider(options) : new StructuredResponsesProvider(options);
      const settlements: OmegaSpendAttemptSettlement[] = [];
      const ledger = createSpendBudgetLedger({
        policy: { maxRunUsd: 0.25, reserveOutputTokens: 32, priceTable: { [shape]: { inputPerMillionUsd: 2, outputPerMillionUsd: 8, cacheReadPerMillionUsd: 0.2 } } },
        onSettle: (settlement) => { settlements.push(settlement); }
      });
      const budgeted = createSpendBudgetedModelProvider(provider, ledger);
      let refusal: unknown;
      for (let call = 0; call < 20 && refusal === undefined; call += 1) {
        await budgeted.generate(request).catch((error: unknown) => { refusal = error; });
      }
      // The impossible breakdown is capped at the prompt (ruling 341; it was ignored, $0.000208): 100 at $0.20/M + 1 at $8/M.
      expect(Math.round(settlements[0]!.chargedSpend.usd * 1_000_000), shape).toBe(28);
      expect(Math.round(settlements[1]!.chargedSpend.usd * 1_000_000), shape).toBe(110_000);
      expect(settlements.every((settlement) => settlement.spend.usd >= 0), shape).toBe(true);
      // Three honest calls cross $0.25; the third is refused at settlement and no fifth call is sent.
      expect(refusal, shape).toBeInstanceOf(OmegaSpendBudgetExceededError);
      expect((refusal as OmegaSpendBudgetExceededError).dimension, shape).toBe("usd");
      expect(dispatched, shape).toBe(4);
    }
  });
});
