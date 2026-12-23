import { describe, expect, it, vi } from "vitest";
import * as models from "./models.js";
import { withModelRequestOptionScope } from "./model-request-option-snapshot.js";
import type { JsonObject, ModelRequest } from "./types.js";

const endpoint = "https://openrouter.ai/api/v1";
const request: ModelRequest = {
  agent: { id: "request-options", name: "Request options", instructions: "Reply briefly.", model: "openrouter:test" },
  messages: [{ role: "user", content: "Hello" }], tools: [], modalities: ["text"]
};
function setup(openRouter?: unknown, baseUrl = endpoint, token = vi.fn(() => "fixture")) {
  const bodies: JsonObject[] = [];
  const fetch = vi.fn<typeof globalThis.fetch>(async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as JsonObject;
    bodies.push(body);
    const chunk = { choices: [{ index: 0, message: { content: "Hello" }, delta: { content: "Hello" }, finish_reason: "stop" }] };
    return body.stream ? new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`)
      : new Response(JSON.stringify(chunk));
  });
  const options = { id: "openrouter:test", model: "test", baseUrl, fetch, token, openRouter };
  const provider = new models.ChatCompletionsCompatibleProvider(options as ConstructorParameters<typeof models.ChatCompletionsCompatibleProvider>[0]);
  return { provider, bodies, fetch, token };
}
async function stream(provider: ReturnType<typeof setup>["provider"], input = request) {
  for await (const event of provider.stream(input)) if (event.kind === "model.stream.completed") return event.response;
  throw new Error("Missing completion");
}

describe("OpenRouter root request options", () => {
  it("serializes prediction service tier and all documented verbosity values", async () => {
    for (const verbosity of ["low", "medium", "high", "xhigh", "max"]) {
      for (const serviceTier of ["auto", "default", "flex", "priority", "scale"]) {
        const s = setup({ prediction: { type: "content", content: "" }, serviceTier, verbosity });
        await s.provider.generate(request);
        expect(s.bodies[0]).toMatchObject({ prediction: { type: "content", content: "" }, service_tier: serviceTier, verbosity });
        expect(s.bodies[0]).not.toHaveProperty("extra_body");
      }
    }
  });
  it("opts into native server web search alongside client functions", async () => {
    const s = setup({ webSearch: { engine: "native", searchContextSize: "high" } });
    const input: ModelRequest = { ...request, tools: [{ name: "lookup", description: "Lookup", inputSchema: { type: "object" } }] };
    await s.provider.generate(input);
    expect(s.bodies[0]?.tools).toEqual([
      { type: "function", function: { name: "lookup", description: "Lookup", parameters: { type: "object", properties: {} } } },
      { type: "openrouter:web_search", parameters: { engine: "native", search_context_size: "high" } }
    ]);
    expect(s.bodies[0]).not.toHaveProperty("plugins");
    expect(s.bodies[0]?.model).toBe("test");
  });
  it("honors required and none tool choice with server-only web search", async () => {
    for (const toolChoice of ["required", "none"] as const) {
      const s = setup({ webSearch: {} });
      await s.provider.generate({ ...request, toolChoice, parallelToolCalls: false });
      expect(s.bodies[0]?.tools).toEqual([{ type: "openrouter:web_search", parameters: {} }]);
      expect(s.bodies[0]?.tool_choice).toBe(toolChoice);
      expect(s.bodies[0]?.parallel_tool_calls).toBe(false);
    }
  });
  it("sends equal root request options for generate and stream", async () => {
    const s = setup({ prediction: { type: "content", content: "Draft" }, serviceTier: "priority", verbosity: "max", webSearch: { engine: "native" } });
    await s.provider.generate(request);
    await stream(s.provider);
    expect(s.bodies[0]?.prediction).toEqual({ type: "content", content: "Draft" });
    expect(s.bodies[0]?.tools).toEqual([{ type: "openrouter:web_search", parameters: { engine: "native" } }]);
    const { stream: streaming, stream_options: streamOptions, ...body } = s.bodies[1]!;
    expect(streaming).toBe(true);
    expect(streamOptions).toEqual({ include_usage: true });
    expect(body).toEqual(s.bodies[0]);
  });
  it("rejects invalid root values and unknown nested fields before auth or fetch", async () => {
    for (const options of [
      { prediction: null }, { prediction: [] }, { prediction: { type: "text", content: "value" } },
      { prediction: { type: "content", content: 1 } }, { prediction: { type: "content", content: "ok", extra: true } },
      { serviceTier: "private-value" }, { verbosity: "private-value" }, { webSearch: true },
      { webSearch: { engine: "private-value" } }, { webSearch: { searchContextSize: "huge" } }, { webSearch: { unknown: true } }
    ]) {
      const s = setup(options);
      await expect(s.provider.generate(request)).rejects.toThrow(/openRouter\./);
      await expect(stream(s.provider)).rejects.toThrow(/openRouter\./);
      expect(s.token).not.toHaveBeenCalled();
      expect(s.fetch).not.toHaveBeenCalled();
    }
    await expect(setup({ serviceTier: "private-value" }).provider.generate(request)).rejects.not.toThrow("private-value");
  });
  it("ignores inherited nested fields and refuses inherited required prediction fields", async () => {
    const webSearch = Object.create({ engine: "invalid", searchContextSize: "invalid", extra: true });
    const prediction = Object.assign(Object.create({ extra: true }), { type: "content", content: "Draft" });
    const s = setup({ prediction, webSearch });
    await s.provider.generate(request);
    expect(s.bodies[0]?.prediction).toEqual({ type: "content", content: "Draft" });
    expect(s.bodies[0]?.tools).toEqual([{ type: "openrouter:web_search", parameters: {} }]);
    await expect(setup({ prediction: Object.create({ type: "content", content: "Draft" }) }).provider.generate(request))
      .rejects.toThrow(/openRouter\.prediction/);
  });
  it("snapshots root options before budget reservation and authentication mutation", async () => {
    const options = { prediction: { type: "content", content: "Original" }, webSearch: { engine: "native" } };
    const token = vi.fn(() => { options.prediction.content = "Auth mutation"; return "fixture"; });
    const s = setup(options, endpoint, token);
    const scoped = withModelRequestOptionScope(request);
    // A hard budget refuses OpenRouter web search, whose fee no price table counts; the options are snapshotted first.
    expect(() => s.provider.hardBudget.estimateInputTokens(scoped)).toThrow(/web search/);
    options.prediction.content = "Later";
    options.webSearch.engine = "exa";
    await s.provider.generate(scoped);
    expect(s.bodies[0]?.prediction).toEqual({ type: "content", content: "Original" });
    expect(s.bodies[0]?.tools).toEqual([{ type: "openrouter:web_search", parameters: { engine: "native" } }]);
  });
  it("CONTROL: non-exact endpoints ignore root options and native web search", async () => {
    for (const url of ["https://compatible.example/v1", `${endpoint}/other`, "https://openrouter.ai.example/api/v1"]) {
      const s = setup({ prediction: null, serviceTier: 1, verbosity: 1, webSearch: true }, url);
      await s.provider.generate(request);
      await stream(s.provider);
      for (const body of s.bodies) for (const field of ["prediction", "service_tier", "verbosity", "tools"]) expect(body).not.toHaveProperty(field);
    }
  });
  it("CONTROL: omitted and inherited root options leave the body unchanged", async () => {
    const s = setup();
    const inherited = setup(Object.create({ prediction: null, serviceTier: "invalid", verbosity: "invalid", webSearch: true }));
    await s.provider.generate(request);
    await inherited.provider.generate(request);
    expect(inherited.bodies[0]).toEqual(s.bodies[0]);
    expect(s.bodies[0]).not.toHaveProperty("tools");
  });
});
