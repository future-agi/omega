import { describe, expect, it } from "vitest";
import { normalizeModelUsage } from "./models.js";

// Gemini on Vertex's OpenAI-compatible endpoint counts thinking beside `completion_tokens`, not inside it: the total is
// prompt + completion + thinking. These are the two calls of the recorded run the Vertex AI page replays.
describe("chat-completions usage where the total counts reasoning beside the completion", () => {
  it("reports completion tokens as output and the reasoning count as thinking", () => {
    expect(normalizeModelUsage({
      prompt_tokens: 110, completion_tokens: 18, total_tokens: 231, completion_tokens_details: { reasoning_tokens: 103 }
    })).toEqual({ inputTokens: 110, outputTokens: 18, reasoningTokens: 103, totalTokens: 231 });
    expect(normalizeModelUsage({
      prompt_tokens: 232, completion_tokens: 24, total_tokens: 400, completion_tokens_details: { reasoning_tokens: 144 }
    })).toEqual({ inputTokens: 232, outputTokens: 24, reasoningTokens: 144, totalTokens: 400 });
  });

  it("keeps reasoning inside the completion when the total leaves it there", () => {
    expect(normalizeModelUsage({
      prompt_tokens: 110, completion_tokens: 121, total_tokens: 231, completion_tokens_details: { reasoning_tokens: 103 }
    })).toEqual({ inputTokens: 110, outputTokens: 18, reasoningTokens: 103, totalTokens: 231 });
  });

  it("does not infer separate counting without a total", () => {
    expect(normalizeModelUsage({
      prompt_tokens: 110, completion_tokens: 18, completion_tokens_details: { reasoning_tokens: 103 }
    })).toEqual({ inputTokens: 110, outputTokens: 0, reasoningTokens: 18 });
  });
});
