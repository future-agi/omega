// The hard budget's input bound counts the serialized request's bytes plus a small framing allowance.
// A short prompt used to be bounded at about 15 times what the vendor billed, because of a flat 256-token
// envelope; live runs billed 21 to 27 input tokens for the request below.
import { describe, expect, it } from "vitest";
import { AnthropicMessagesProvider, createProviderFromModel } from "./models.js";
import { nativeFramingAllowance } from "./native-provider-support.js";
import type { ModelRequest } from "./types.js";

const request = {
  agent: { name: "Writer", instructions: "Write long answers.", model: "openai:gpt-4.1" },
  messages: [
    { role: "system", content: "Write long answers." },
    { role: "user", content: "Write a 300 word note for a new support agent." }
  ],
  tools: []
} as unknown as ModelRequest;

const completed = { id: "resp_1", object: "response", status: "completed", model: "m", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] }] };

describe("hard-budget input estimate", () => {
  it("keeps framing small for a short prompt", () => {
    expect(nativeFramingAllowance(request)).toBeLessThanOrEqual(100);
  });
  it("bounds a short Responses request at its wire bytes plus framing, at most 280 tokens", async () => {
    const bodies: string[] = [];
    const provider = createProviderFromModel("openai:gpt-4.1", {
      apiKey: "test",
      fetch: async (_url: unknown, init?: RequestInit) => {
        bodies.push(String(init?.body));
        return Response.json(completed);
      }
    } as never);
    const estimate = provider.hardBudget!.estimateInputTokens(request);
    await provider.generate(request);
    // Measured: the serialized request is 186 bytes (153 without the default prompt_cache_retention field, which adds
    // `,"prompt_cache_retention":"24h"` = 33 bytes) plus the 88-token framing allowance = 274. A managed deployment sends
    // "in_memory" instead of "24h" (6 bytes more) = 280, so 280 is the ceiling. It was 250 before the field existed (153 + 88 = 241).
    expect(estimate).toBeLessThanOrEqual(280);
    expect(estimate - nativeFramingAllowance(request)).toBeGreaterThanOrEqual(Buffer.byteLength(bodies[0]!));
  });
  it("cannot opt out of the default prompt_cache_retention through createProviderFromModel", () => {
    // createProviderFromModel does not forward promptCacheRetention, so the field stays in the counted request.
    const estimate = (options: object) => createProviderFromModel("openai:gpt-4.1", { apiKey: "test", ...options } as never).hardBudget!.estimateInputTokens(request);
    expect(estimate({ promptCacheRetention: false })).toBe(estimate({}));
  });
  it("grows with tools", () => {
    const withTool = { ...request, tools: [{ name: "lookup", description: "d", inputSchema: { type: "object" } }] } as unknown as ModelRequest;
    expect(nativeFramingAllowance(withTool)).toBeGreaterThan(nativeFramingAllowance(request));
  });
  it("adds the vendor's own tool-use prompt for Anthropic and Bedrock when tools are declared, and only then", () => {
    const tool = { name: "lookup", description: "d", inputSchema: { type: "object" } };
    const withTool = { ...request, tools: [tool] } as unknown as ModelRequest;
    for (const [id, options] of [
      ["anthropic:claude-sonnet-4-5", { apiKey: "test" }],
      ["bedrock:us.amazon.nova-pro-v1:0", { region: "us-east-1", bearerToken: "test" }]
    ] as const) {
      // createProviderFromModel does not forward the Anthropic default opt-outs, so the Anthropic provider is built directly
      // with them off: the 400-token bound below is about the tool prompt, not the default context_management field.
      const provider = id.startsWith("anthropic:")
        ? new AnthropicMessagesProvider({ id, model: id.slice("anthropic:".length), authMode: "apiKey", token: () => "test", promptCacheTtl: false, contextManagement: false, serverTools: {} })
        : createProviderFromModel(id, options as never);
      const hard = provider.hardBudget!;
      // The tool prompt is billed input that is not in the request body: 400 tokens on top of the tool's bytes.
      expect(hard.estimateInputTokens(withTool) - hard.estimateInputTokens(request)).toBeGreaterThanOrEqual(400);
      expect(hard.estimateInputTokens(request)).toBeLessThan(400);
    }
  });
});
