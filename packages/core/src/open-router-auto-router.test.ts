import { describe, expect, it, vi } from "vitest";
import * as models from "./models.js";
import type { JsonObject, ModelRequest, ModelResponse } from "./types.js";

const endpoint = "https://openrouter.ai/api/v1";
const request: ModelRequest = {
  agent: { id: "auto-router-test", name: "Auto router test", instructions: "Reply briefly.", model: "openrouter:test" },
  messages: [{ role: "user", content: "Hello" }], tools: [], modalities: ["text"]
};
type Options = ConstructorParameters<typeof models.ChatCompletionsCompatibleProvider>[0];

function setup(openRouter?: unknown, extra: Record<string, unknown> = {}, baseUrl = endpoint) {
  const bodies: JsonObject[] = [];
  const fetch = vi.fn<typeof globalThis.fetch>(async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as JsonObject;
    bodies.push(body);
    const served = { id: "gen-123", model: "anthropic/claude-served", provider: "Anthropic" };
    const chunk = { ...served, choices: [{ index: 0, message: { content: "Hello" }, delta: { content: "Hello" }, finish_reason: "stop" }] };
    return body.stream ? new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`) : new Response(JSON.stringify(chunk));
  });
  const options = { id: "openrouter:test", model: "test", baseUrl, fetch, token: () => "fixture", openRouter, ...extra };
  return { provider: new models.ChatCompletionsCompatibleProvider(options as Options), bodies, fetch };
}
async function stream(provider: ReturnType<typeof setup>["provider"]): Promise<ModelResponse> {
  for await (const event of provider.stream(request)) if (event.kind === "model.stream.completed") return event.response;
  throw new Error("Missing completion");
}

describe("OpenRouter Auto Router", () => {
  it("sends openrouter/auto with the auto-router plugin and allowed models", async () => {
    const s = setup({ autoRouter: { allowedModels: ["anthropic/*", "openai/gpt-5.1"] } });
    await s.provider.generate(request);
    expect(s.bodies[0]?.model).toBe("openrouter/auto");
    expect(s.bodies[0]?.plugins).toEqual([{ id: "auto-router", allowed_models: ["anthropic/*", "openai/gpt-5.1"] }]);
  });
  it("sends the same body when streaming and keeps other plugins", async () => {
    const s = setup({ autoRouter: {}, plugins: [{ id: "response-healing" }] });
    await s.provider.generate(request);
    await stream(s.provider);
    expect(s.bodies[0]?.plugins).toEqual([{ id: "response-healing" }, { id: "auto-router" }]);
    const { stream: streaming, stream_options: streamOptions, ...body } = s.bodies[1]!;
    expect(streaming).toBe(true);
    expect(streamOptions).toBeDefined();
    expect(body).toEqual(s.bodies[0]);
  });
  it("leaves the model and plugins unchanged without autoRouter", async () => {
    const s = setup({});
    await s.provider.generate(request);
    expect(s.bodies[0]?.model).toBe("test");
    expect(s.bodies[0]).not.toHaveProperty("plugins");
  });
  it("rejects malformed autoRouter values before fetch", async () => {
    for (const autoRouter of [null, [], "auto", { allowedModels: [] }, { allowedModels: [""] }, { allowedModels: "a/b" }, { surprise: true }]) {
      const s = setup({ autoRouter });
      await expect(s.provider.generate(request)).rejects.toThrow(/openRouter\.autoRouter/);
      expect(s.fetch).not.toHaveBeenCalled();
    }
  });
  it("ignores autoRouter on other endpoints", async () => {
    const s = setup({ autoRouter: { allowedModels: ["a/b"] } }, {}, "https://example.test/v1");
    await s.provider.generate(request);
    expect(s.bodies[0]?.model).toBe("test");
    expect(s.bodies[0]).not.toHaveProperty("plugins");
  });
  it("refuses a hard budget because the routed model has no price", () => {
    const s = setup({ autoRouter: {} });
    expect(() => s.provider.hardBudget?.estimateInputTokens(request)).toThrow(/Auto Router/);
  });
});

describe("OpenRouter served model, provider and generation id", () => {
  it("reports them on generate", async () => {
    const response = await setup({}).provider.generate(request);
    expect(response.metadata).toMatchObject({ servedModel: "anthropic/claude-served", servedProvider: "Anthropic", generationId: "gen-123" });
  });
  it("reports them on stream", async () => {
    const response = await stream(setup({}).provider);
    expect(response.metadata).toMatchObject({ servedModel: "anthropic/claude-served", servedProvider: "Anthropic", generationId: "gen-123" });
  });
  it("omits them off the direct OpenRouter route", async () => {
    const response = await setup(undefined, {}, "https://example.test/v1").provider.generate(request);
    expect(response.metadata?.servedModel).toBeUndefined();
    expect(response.metadata?.generationId).toBeUndefined();
  });
  it("omits fields the response does not carry or that are not strings", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response(JSON.stringify({
      id: 7, model: { x: 1 }, choices: [{ index: 0, message: { content: "Hi" }, finish_reason: "stop" }]
    })));
    const provider = new models.ChatCompletionsCompatibleProvider({ id: "openrouter:test", model: "test", baseUrl: endpoint, fetch, token: () => "fixture" } as Options);
    const response = await provider.generate(request);
    expect(response.metadata?.servedModel).toBeUndefined();
    expect(response.metadata?.generationId).toBeUndefined();
  });
});
