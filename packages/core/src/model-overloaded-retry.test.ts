// L04-M2: Anthropic's 529 `overloaded_error` ("The API is temporarily overloaded", platform.claude.com/docs/en/api/errors)
// is a refusal: no work was done, so the default retry of a `vendor:model` route sends the call again. Repro: the
// framework audit's verify probe v01, control case (one call, then the 529 was thrown).
import { describe, expect, it } from "vitest";
import { runAgent } from "./framework.js";
import { ModelProviderHttpError, isRefusedModelRequest } from "./model-provider-http-error.js";
import { createProviderFromModel } from "./models.js";

const sse = (event: string, data: unknown): string => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
const healthyAnthropicStream = (): string =>
  sse("message_start", { type: "message_start", message: { id: "m", model: "claude-sonnet-4-6", usage: { input_tokens: 1, output_tokens: 1 } } }) +
  sse("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }) +
  sse("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Full answer." } }) +
  sse("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 3 } }) +
  sse("message_stop", { type: "message_stop" });

describe("Anthropic's 529 overloaded_error", () => {
  it("is a refused request", () => {
    const error = new ModelProviderHttpError('Model provider anthropic:m failed: 529 {"type":"error","error":{"type":"overloaded_error"}}', 529);
    expect(error.refused).toBe(true);
    expect(isRefusedModelRequest(error)).toBe(true);
  });

  it("is sent again once by the anthropic: route's default retry, and the healthy reply is the answer", async () => {
    let calls = 0;
    const fetch = (async () => {
      calls += 1;
      if (calls === 1) {
        return new Response(JSON.stringify({ type: "error", error: { type: "overloaded_error", message: "Overloaded" } }), {
          status: 529,
          headers: { "content-type": "application/json", "retry-after": "0" }
        });
      }
      return new Response(healthyAnthropicStream(), { status: 200, headers: { "content-type": "text/event-stream" } });
    }) as typeof globalThis.fetch;
    const provider = createProviderFromModel("anthropic:claude-sonnet-4-6", { apiKey: "k", env: {}, fetch });
    const out = await runAgent({ name: "probe", instructions: "Answer.", model: provider.id }, "question", { providers: [provider] });
    expect(out.content).toBe("Full answer.");
    expect(calls).toBe(2);
  });
});
