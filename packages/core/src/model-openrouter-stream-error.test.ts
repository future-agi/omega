// L04-M1: OpenRouter's documented mid-stream error (https://openrouter.ai/docs/api-reference/errors) is a
// `chat.completion.chunk` with a top-level `error` (`code` = the HTTP status) and a `choices` array whose
// `finish_reason` is "error"; the HTTP status stays 200. It is an error whatever `choices` holds, with the status
// read from `code` (or `status_code`), so a 429 is a refusal the default retry sends again. Repro: the framework
// audit's verify probe v06-openrouter-midstream-error (in-process fetch stand-in, no network).
import { describe, expect, it } from "vitest";
import { runAgent } from "./framework.js";
import { createProviderFromModel } from "./models.js";
import { collectModelStream } from "./streaming.js";

const sse = (data: unknown): string => `data: ${JSON.stringify(data)}\n\n`;
const base = { id: "gen-1", object: "chat.completion.chunk", created: 1, model: "anthropic/claude-sonnet-4.6", provider: "Anthropic" };
const text = (content: string, finish?: string) => sse({ ...base, choices: [{ index: 0, delta: { role: "assistant", content }, ...(finish !== undefined ? { finish_reason: finish } : {}) }] });
const errorChunk = (code: number, message: string, withChoices = true) =>
  sse({
    ...base,
    error: { code, message, metadata: { error_type: "provider_unavailable" } },
    ...(withChoices ? { choices: [{ index: 0, delta: { content: "" }, finish_reason: "error", native_finish_reason: "error" }] } : {})
  });

function vendor(bodies: readonly string[]) {
  let calls = 0;
  const fetch = (async () => {
    const body = bodies[Math.min(calls, bodies.length - 1)]!;
    calls += 1;
    return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
  }) as typeof globalThis.fetch;
  return { fetch, calls: () => calls };
}

/** Through runAgent, or (`direct`) one stream() call on the provider, so a runtime re-ask cannot stand in for the retry. */
async function run(bodies: readonly string[], direct = false) {
  const v = vendor(bodies);
  const provider = createProviderFromModel("openrouter:anthropic/claude-sonnet-4.6", { apiKey: "k", env: {}, fetch: v.fetch, retry: { baseDelayMs: 0 } });
  try {
    const out = direct
      ? await collectModelStream(provider.stream!({
          agent: { id: "a", name: "a", instructions: "x", model: provider.id },
          messages: [{ role: "user", content: "question" }],
          tools: []
        } as never))
      : await runAgent({ name: "probe", instructions: "Answer.", model: provider.id }, "question", { providers: [provider] });
    return { content: out.content, calls: v.calls() };
  } catch (error) {
    return { error: error as Error & { status?: number }, calls: v.calls() };
  }
}

describe("OpenRouter's mid-stream error chunk", () => {
  it("after text, with choices[finish_reason=error], throws with the status from error.code instead of answering with the cut text", async () => {
    const result = await run([text("The first half of the ans") + errorChunk(502, "Provider disconnected") + "data: [DONE]\n\n"]);
    expect(result.content).toBeUndefined();
    expect(result.error?.status).toBe(502);
    expect(result.error?.message).toMatch(/Provider disconnected/);
    expect(result.calls).toBe(1);
  });

  it("a 429 before any text is a refusal: sent again, and the healthy reply is the answer", async () => {
    const result = await run([
      errorChunk(429, "Rate limit exceeded") + "data: [DONE]\n\n",
      text("Full answer.") + text("", "stop") + "data: [DONE]\n\n"
    ], true);
    expect(result.error).toBeUndefined();
    expect(result.content).toBe("Full answer.");
    expect(result.calls).toBe(2);
  });

  it("without a choices array, takes its status from error.code, not 500", async () => {
    const result = await run([text("Part") + errorChunk(503, "Provider overloaded", false)]);
    expect(result.error?.status).toBe(503);
  });
});
