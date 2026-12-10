import { describe, expect, it } from "vitest";
import { modelContextWindow } from "./model-context-window.js";

// DeepSeek's Models & Pricing page (api-docs.deepseek.com/quick_start/pricing) states a context length of 1M for the
// V4 models it serves. The 64K row behind it covers the older deepseek-chat and deepseek-reasoner names.
const V4_WINDOW = 1_000_000;

describe("the DeepSeek V4 context window", () => {
  for (const id of ["deepseek-v4.1-flash", "deepseek-v4", "deepseek/deepseek-v4-pro", "deepseek-v4.1-flash-1017", "openrouter:deepseek/deepseek-v4.1-flash"]) {
    it(`gives ${id} the V4 window`, () => {
      expect(modelContextWindow(id)).toMatchObject({ tokens: V4_WINDOW, source: "family" });
    });
  }

  for (const [id, tokens] of [["deepseek-chat", 65_536], ["deepseek-reasoner", 65_536], ["deepseek-v2-lite-chat", 32_000], ["deepseek-v3", 65_536], ["deepseek-v2.5", 65_536]] as const) {
    it(`keeps ${id} at ${tokens} tokens`, () => {
      expect(modelContextWindow(id)).toMatchObject({ tokens, source: "family" });
    });
  }
});
