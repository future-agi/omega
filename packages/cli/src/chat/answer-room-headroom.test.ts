import { describe, expect, it } from "vitest";
import type { ModelProvider, ModelRequest, ModelResponse } from "@omega/core";
import { keepRoomForQuestion } from "./answer-room.js";

function makeCaptureProvider(contextTokens: number, billingSource?: "managed" | "caller") {
  const seenMaxTokens: Array<number | undefined> = [];
  let reportedInputTokens = 166_500;
  const provider: ModelProvider = {
    id: "gateway",
    requestModel: "claude-opus-5-6",
    supports: ["text"],
    ...(billingSource !== undefined ? { billingSource } : {}),
    limits: { contextTokens: { value: contextTokens, source: "user" } },
    async generate(request: ModelRequest): Promise<ModelResponse> {
      seenMaxTokens.push(request.maxOutputTokens);
      return {
        content: "ok",
        usage: { inputTokens: reportedInputTokens, outputTokens: 100, totalTokens: reportedInputTokens + 100 }
      };
    }
  };
  return {
    provider,
    seenMaxTokens,
    setReportedInputTokens(n: number) {
      reportedInputTokens = n;
    }
  };
}

describe("keepRoomForQuestion preserves calibrated output headroom and uses token units on managed routes", () => {
  it("does not apply 10% phantom padding after provider input-token calibration on a 200k window", async () => {
    const { provider, seenMaxTokens, setReportedInputTokens } = makeCaptureProvider(200_000, "caller");
    keepRoomForQuestion(provider);

    const bigBody = "a".repeat(166_500 * 4);
    const req: ModelRequest = {
      agent: { id: "a", name: "a", instructions: "Help.", model: "gateway" },
      messages: [
        { role: "user", content: "Implement the module." },
        { role: "assistant", content: bigBody }
      ],
      modalities: ["text"],
      tools: [],
      maxOutputTokens: 64_000
    };

    // Call 1 calibrates ratio against provider usage (166,500)
    await provider.generate(req);
    // Call 2 uses calibrated ratio; free window is 33,500 tokens, so maxOutputTokens must stay > 30,000 (not 16,600)
    setReportedInputTokens(166_800);
    await provider.generate(req);

    expect(seenMaxTokens[1]).toBeDefined();
    expect(seenMaxTokens[1]!).toBeGreaterThanOrEqual(30_000);
    expect(seenMaxTokens[1]!).toBeLessThanOrEqual(33_500);
  });

  it("never subtracts raw UTF-8 byte length directly from token context window on managed routes", async () => {
    const { provider, seenMaxTokens } = makeCaptureProvider(200_000, "managed");
    keepRoomForQuestion(provider);

    // 60k tokens (~240k UTF-8 bytes): old `room - bytes` went negative and clamped max_tokens to 1,024
    const req: ModelRequest = {
      agent: { id: "a", name: "a", instructions: "Help.", model: "gateway" },
      messages: [{ role: "user", content: "x".repeat(240_000) }],
      modalities: ["text"],
      tools: [],
      maxOutputTokens: 64_000
    };

    await provider.generate(req);
    expect(seenMaxTokens[0]).toBe(64_000);
  });
});
