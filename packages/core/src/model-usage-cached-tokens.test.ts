/**
 * F-L03-04 verify HIGH-3: the cached part of a prompt on the Chat Completions and Responses wires.
 *
 * OpenAI's Chat Completions usage reports it as `prompt_tokens_details.cached_tokens` and the Responses API as
 * `input_tokens_details.cached_tokens`, both INSIDE the prompt count. Omega read neither, so a cached prompt
 * was charged at the full input rate: on the team environment's OpenRouter route (cached input $0.15 against
 * $1.50 input) a 100,000-token prompt with 70,000 cached was charged $0.168 for a call OpenRouter bills
 * $0.0735. The recorded OpenRouter reply below is a real one (examples/docs live recording, 2026-10-08):
 * 419 prompt tokens, 398 of them read from the cache.
 *
 * Lead ruling 341: cache counts follow the vendor's accounting, and every case names the shape it asserts.
 * - SUBSET: the cached count is part of the prompt count (Chat Completions, the Responses API, Anthropic's keys that
 *   an OpenAI-compatible proxy sends beside `prompt_tokens`, Vertex AI's `cachedContentTokenCount`). It is a
 *   breakdown of `inputTokens`, never added to it, and capped at the prompt.
 * - SEPARATE: Anthropic's own wire reports `cache_read_input_tokens` / `cache_creation_input_tokens` beside an
 *   `input_tokens` that leaves them out. They are added to `inputTokens`, never capped.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { ChatCompletionsCompatibleProvider, normalizeModelUsage } from "./models.js";
import { createVertexGeminiStreamingProvider } from "./vertex-gemini-stream.js";
import { modelListPrice } from "./model-list-prices.js";
import { accrueSpend, ZERO_SPEND } from "./spend-budget.js";
import type { AgentSpec, ModelResponse } from "./types.js";

const RECORDING = new URL("../../../examples/docs/integrations/models/live/fixtures/openrouter.json", import.meta.url);
const RECORDED = JSON.parse(readFileSync(RECORDING, "utf8")) as {
  readonly exchanges: readonly { readonly url: string; readonly contentType: string; readonly reply: string }[];
};
/** The second exchange: a text answer whose last chunk carries the usage OpenRouter billed. */
const CACHED_REPLY = RECORDED.exchanges[1]!;

const OPENROUTER_FLASH = "openrouter:google/gemini-3.5-flash";
const AGENT: AgentSpec = { id: "a", name: "a", instructions: "x", model: "openrouter:qwen/qwen3-coder", sandbox: { mode: "none" } };

describe("F-L03-04 HIGH-3 — cached prompt tokens on the Chat Completions and Responses wires", () => {
  it("subset: reads Chat Completions' prompt_tokens_details.cached_tokens as a breakdown of the prompt", () => {
    const usage = normalizeModelUsage({
      prompt_tokens: 100_000,
      completion_tokens: 2_000,
      total_tokens: 102_000,
      prompt_tokens_details: { cached_tokens: 70_000 }
    });
    expect(usage).toEqual({ inputTokens: 100_000, outputTokens: 2_000, totalTokens: 102_000, cacheReadInputTokens: 70_000 });
  });

  it("subset: reads the Responses API's input_tokens_details.cached_tokens the same way", () => {
    const usage = normalizeModelUsage({
      input_tokens: 5_000,
      output_tokens: 120,
      total_tokens: 5_120,
      input_tokens_details: { cached_tokens: 4_096 },
      output_tokens_details: { reasoning_tokens: 64 }
    });
    expect(usage).toEqual({ inputTokens: 5_000, outputTokens: 56, reasoningTokens: 64, totalTokens: 5_120, cacheReadInputTokens: 4_096 });
  });

  it("subset: reads OpenAI's cache_write_tokens beside the cached count, on both wires, and charges the write rate", () => {
    // The usage of OpenAI's prompt-caching guide (read 2026-12-23): 12,000 input tokens, 4,000 read and 7,000 written.
    const details = { cached_tokens: 4_000, cache_write_tokens: 7_000 };
    const expected = { inputTokens: 12_000, outputTokens: 500, cacheReadInputTokens: 4_000, cacheWriteInputTokens: 7_000 };
    const responses = normalizeModelUsage({ input_tokens: 12_000, output_tokens: 500, input_tokens_details: { ...details, cache_write_tokens_details: { ttl_30m_tokens: 7_000, ttl_12h_tokens: 0 } } });
    expect(responses).toEqual(expected);
    expect(normalizeModelUsage({ prompt_tokens: 12_000, completion_tokens: 500, prompt_tokens_details: details })).toEqual(expected);
    const model = "openai:gpt-6.3-astra";
    // 1,000 plain at $8, 4,000 read at $0.40, 7,000 written at $10 and 500 out at $40 a million.
    expect(accrueSpend(ZERO_SPEND, responses, model, { [model]: modelListPrice(model)! }).usd).toBeCloseTo(0.008 + 0.0016 + 0.07 + 0.02, 9);
  });

  it("subset: caps the written count at the prompt the cached count leaves, and does not read it beside Anthropic's own keys", () => {
    const usage = (input_tokens_details: unknown, more = {}) => normalizeModelUsage({ input_tokens: 100, output_tokens: 1, input_tokens_details, ...more });
    expect(usage({ cached_tokens: 70, cache_write_tokens: 70 })).toEqual({ inputTokens: 100, outputTokens: 1, cacheReadInputTokens: 70, cacheWriteInputTokens: 30 });
    for (const cache_write_tokens of [-3, 1.5, "7", null]) expect(usage({ cache_write_tokens })).toEqual({ inputTokens: 100, outputTokens: 1 });
    expect(usage({ cache_write_tokens: 0 })).toEqual({ inputTokens: 100, outputTokens: 1, cacheWriteInputTokens: 0 });
    expect(usage({ cache_write_tokens: 7 }, { cache_creation_input_tokens: 30 })).toEqual({ inputTokens: 130, outputTokens: 1, cacheWriteInputTokens: 30 });
  });

  it("subset: keeps a reported zero apart from no cached part, and reads a proxy in front of Anthropic that sends both", () => {
    expect(normalizeModelUsage({ prompt_tokens: 10, completion_tokens: 2, total_tokens: 12, prompt_tokens_details: { cached_tokens: 0 } }))
      .toEqual({ inputTokens: 10, outputTokens: 2, totalTokens: 12, cacheReadInputTokens: 0 });
    expect(normalizeModelUsage({ prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 }))
      .toEqual({ inputTokens: 10, outputTokens: 2, totalTokens: 12 });
    // An OpenAI-compatible proxy in front of Anthropic sends Anthropic's keys beside prompt_tokens, which already counts
    // them: a breakdown only, never added. Its key wins over prompt_tokens_details for the same tokens.
    expect(normalizeModelUsage({ prompt_tokens: 1_000, completion_tokens: 5, cache_read_input_tokens: 600, prompt_tokens_details: { cached_tokens: 600 } }))
      .toEqual({ inputTokens: 1_000, outputTokens: 5, cacheReadInputTokens: 600 });
    expect(normalizeModelUsage({ prompt_tokens: 1_000, completion_tokens: 5, cache_read_input_tokens: 600, cache_creation_input_tokens: 300 }))
      .toEqual({ inputTokens: 1_000, outputTokens: 5, cacheReadInputTokens: 600, cacheWriteInputTokens: 300 });
  });

  it("separate: Anthropic's cache_read_input_tokens and cache_creation_input_tokens beside input_tokens are added to the input, never capped", () => {
    // Anthropic leaves its cache counts out of input_tokens; they join the input, as before, however far they exceed it.
    expect(normalizeModelUsage({ input_tokens: 12, output_tokens: 5, cache_read_input_tokens: 900, cache_creation_input_tokens: 30 }))
      .toEqual({ inputTokens: 942, outputTokens: 5, cacheReadInputTokens: 900, cacheWriteInputTokens: 30 });
    expect(normalizeModelUsage({ input_tokens: 3, output_tokens: 1, cache_read_input_tokens: 120_000 }))
      .toEqual({ inputTokens: 120_003, outputTokens: 1, cacheReadInputTokens: 120_000 });
    expect(normalizeModelUsage({ input_tokens: 0, output_tokens: 1, cache_creation_input_tokens: 4_096 }))
      .toEqual({ inputTokens: 4_096, outputTokens: 1, cacheWriteInputTokens: 4_096 });
    // Its own wire has no nested count: a stray input_tokens_details beside Anthropic's keys is not read.
    expect(normalizeModelUsage({ input_tokens: 12, output_tokens: 5, cache_creation_input_tokens: 30, input_tokens_details: { cached_tokens: 10 } }))
      .toEqual({ inputTokens: 42, outputTokens: 5, cacheWriteInputTokens: 30 });
  });

  it("subset: caps a cached count above the prompt at the prompt, and ignores a malformed count", () => {
    expect(normalizeModelUsage({ prompt_tokens: 50, completion_tokens: 1, prompt_tokens_details: { cached_tokens: 80 } }))
      .toEqual({ inputTokens: 50, outputTokens: 1, cacheReadInputTokens: 50 });
    // Anthropic's keys beside prompt_tokens are a subset too: capped, the read at the prompt and the write at what is left.
    expect(normalizeModelUsage({ prompt_tokens: 100, completion_tokens: 1, cache_read_input_tokens: 10_000_000 }))
      .toEqual({ inputTokens: 100, outputTokens: 1, cacheReadInputTokens: 100 });
    expect(normalizeModelUsage({ prompt_tokens: 100, completion_tokens: 1, cache_read_input_tokens: 70, cache_creation_input_tokens: 70 }))
      .toEqual({ inputTokens: 100, outputTokens: 1, cacheReadInputTokens: 70, cacheWriteInputTokens: 30 });
    // No prompt count, nothing it can be part of.
    expect(normalizeModelUsage({ completion_tokens: 1, prompt_tokens_details: { cached_tokens: 80 } })).toEqual({ outputTokens: 1 });
    expect(normalizeModelUsage({ prompt_tokens: 50, completion_tokens: 1, prompt_tokens_details: { cached_tokens: -3 } }))
      .toEqual({ inputTokens: 50, outputTokens: 1 });
    expect(normalizeModelUsage({ prompt_tokens: 50, completion_tokens: 1, prompt_tokens_details: { cached_tokens: "398" } }))
      .toEqual({ inputTokens: 50, outputTokens: 1 });
    expect(normalizeModelUsage({ prompt_tokens: 50, completion_tokens: 1, prompt_tokens_details: null }))
      .toEqual({ inputTokens: 50, outputTokens: 1 });
  });

  it("subset: Vertex AI's cachedContentTokenCount is capped at promptTokenCount", async () => {
    const usageMetadata = { promptTokenCount: 40, cachedContentTokenCount: 31_000, candidatesTokenCount: 6, totalTokenCount: 46 };
    const provider = createVertexGeminiStreamingProvider({
      serviceAccount: { client_email: "svc@p.iam.gserviceaccount.com", private_key: ["unused", "with", "tokenSource"].join("-"), token_uri: "https://oauth2.test/token" },
      project: "p", location: "global", model: "gemini-3.5-flash", tokenSource: async () => "tok",
      fetch: async () => Response.json({ candidates: [{ content: { role: "model", parts: [{ text: "ok" }] }, finishReason: "STOP" }], usageMetadata })
    });
    const usage = (await provider.generate({ agent: { ...AGENT, model: "vertex:gemini-3.5-flash" }, messages: [{ role: "user", content: "hi" }], tools: [], modalities: ["text"] } as never)).usage;
    expect(usage).toEqual({ inputTokens: 40, outputTokens: 6, totalTokens: 46, cacheReadInputTokens: 40 });
  });

  it("subset: carries the recorded OpenRouter reply's cached count through the streaming provider", async () => {
    expect(CACHED_REPLY.url).toBe("https://openrouter.ai/api/v1/chat/completions");
    expect(CACHED_REPLY.reply).toContain("\"cached_tokens\":398");
    const provider = new ChatCompletionsCompatibleProvider({
      id: "openrouter:qwen/qwen3-coder",
      model: "qwen/qwen3-coder",
      baseUrl: "https://openrouter.ai/api/v1",
      apiKey: ["fixture", "openrouter", "key"].join("-"),
      fetch: async () => new Response(CACHED_REPLY.reply, { status: 200, headers: { "content-type": CACHED_REPLY.contentType } })
    });
    let completed: ModelResponse | undefined;
    for await (const event of provider.stream({ agent: AGENT, messages: [{ role: "user", content: "27 + 15?" }], modalities: ["text"] } as never)) {
      if (event.kind === "model.stream.completed") completed = event.response;
    }
    const { providerReportedCost, cacheWriteInputTokens, ...counts } = completed?.usage ?? ({} as NonNullable<ModelResponse["usage"]>);
    // The recorded reply reports `is_byok: false`, which 3c2fa79b16741 copies into the usage as providerReportedByok.
    expect(counts).toEqual({ inputTokens: 419, outputTokens: 25, totalTokens: 444, cacheReadInputTokens: 398, providerReportedByok: false });
    // The recorded reply also reports OpenRouter's own cost and zero cache writes (usage accounting).
    expect(providerReportedCost).toBe(0.0001358082);
    expect(cacheWriteInputTokens ?? 0).toBe(0);
  });

  it("subset: so a ledger priced at OpenRouter's list price charges the cached part at $0.15, not $1.50", () => {
    const price = modelListPrice(OPENROUTER_FLASH)!;
    expect(price).toEqual({ inputPerMillionUsd: 1.5, outputPerMillionUsd: 9, cacheReadPerMillionUsd: 0.15, cacheWritePerMillionUsd: 1.58333 });
    const usage = normalizeModelUsage({ prompt_tokens: 100_000, completion_tokens: 2_000, total_tokens: 102_000, prompt_tokens_details: { cached_tokens: 70_000 } });
    const usd = accrueSpend(ZERO_SPEND, usage, OPENROUTER_FLASH, { [OPENROUTER_FLASH]: price }).usd;
    // List price times tokens: 30,000 x $1.50 + 70,000 x $0.15 + 2,000 x $9.00, per million. It was $0.168.
    expect(usd).toBeCloseTo((30_000 * 1.5 + 70_000 * 0.15 + 2_000 * 9) / 1_000_000, 12);
  });
});
