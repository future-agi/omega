import { describe, expect, it, vi } from "vitest";
import * as models from "./models.js";
import { withModelRequestOptionScope } from "./model-request-option-snapshot.js";
import type { JsonObject, ModelRequest } from "./types.js";

const endpoint = "https://openrouter.ai/api/v1";
const request: ModelRequest = {
  agent: { id: "reasoning-test", name: "Reasoning test", instructions: "Reply briefly.", model: "openrouter:test" },
  messages: [{ role: "user", content: "Hello" }],
  tools: [],
  modalities: ["text"]
};

function recorder() {
  const bodies: JsonObject[] = [];
  const fetch: typeof globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as JsonObject;
    bodies.push(body);
    const choice = { index: 0, delta: { content: "Hello" }, message: { role: "assistant", content: "Hello" }, finish_reason: "stop" };
    const chunk = { model: "test", choices: [choice] };
    return body.stream
      ? new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } })
      : new Response(JSON.stringify(chunk), { headers: { "content-type": "application/json" } });
  };
  return { bodies, fetch };
}

function direct(fetch: typeof globalThis.fetch, openRouter?: unknown, baseUrl = endpoint, token?: () => string | Promise<string>) {
  // Runtime-invalid inputs stay collectable on BASE, where the new option is not yet typed.
  const options = { id: "openrouter:test", model: "test", baseUrl, fetch, openRouter, ...(token ? { token } : {}) };
  return new models.ChatCompletionsCompatibleProvider(options as ConstructorParameters<typeof models.ChatCompletionsCompatibleProvider>[0]);
}

async function stream(provider: ReturnType<typeof direct>, input = request) {
  for await (const event of provider.stream(input)) {
    if (event.kind === "model.stream.completed") return event.response;
  }
  throw new Error("Missing stream completion");
}

describe("OpenRouter reasoning options", () => {
  it("serializes reasoning at root rather than under extra_body", async () => {
    const r = recorder();
    const options = { fetch: r.fetch, env: {}, apiKey: "fixture", retry: false, oneKey: false, openRouter: { reasoning: { enabled: true, exclude: true, maxTokens: 2048 } } };
    await models.createProviderFromModel("openrouter:test", options as Parameters<typeof models.createProviderFromModel>[1]).generate(request);
    expect(r.bodies[0]?.reasoning).toEqual({ enabled: true, exclude: true, max_tokens: 2048 });
    expect(r.bodies[0]).not.toHaveProperty("extra_body");
    expect(r.bodies[0]).not.toHaveProperty("openRouter");
  });

  it("preserves enabled false and exclude false", async () => {
    const r = recorder();
    await direct(r.fetch, { reasoning: { enabled: false, exclude: false } }, `${endpoint}/`).generate(request);
    expect(r.bodies[0]?.reasoning).toEqual({ enabled: false, exclude: false });
  });

  it("keeps the provider reasoningEffort inside an unsized enabled reasoning object", async () => {
    const r = recorder();
    const options = { id: "openrouter:test", model: "test", baseUrl: endpoint, fetch: r.fetch, reasoningEffort: "high", openRouter: { reasoning: { exclude: true } } };
    await new models.ChatCompletionsCompatibleProvider(options as ConstructorParameters<typeof models.ChatCompletionsCompatibleProvider>[0]).generate(request);
    expect(r.bodies[0]?.reasoning).toEqual({ exclude: true, effort: "high" });
    expect(r.bodies[0]).not.toHaveProperty("reasoning_effort");
    const disabled = recorder();
    const off = { ...options, fetch: disabled.fetch, openRouter: { reasoning: { enabled: false } } };
    await new models.ChatCompletionsCompatibleProvider(off as ConstructorParameters<typeof models.ChatCompletionsCompatibleProvider>[0]).generate(request);
    expect(disabled.bodies[0]?.reasoning).toEqual({ enabled: false });
  });

  it("rejects conflicting effort and token budget before fetch", async () => {
    const r = recorder();
    const token = vi.fn(() => "fixture");
    const provider = direct(r.fetch, { reasoning: { effort: "high", maxTokens: 12345 } }, endpoint, token);
    const message = "openRouter.reasoning must specify only one of effort or maxTokens.";
    await expect(provider.generate(request)).rejects.toThrow(message);
    await expect(stream(provider)).rejects.toThrow(message);
    expect(token).not.toHaveBeenCalled();
    expect(r.bodies).toHaveLength(0);
  });

  it("applies documented per-request effort precedence", async () => {
    const r = recorder();
    const provider = direct(r.fetch, { reasoning: { maxTokens: 2048, exclude: false } });
    await provider.generate({ ...request, reasoningEffort: "low", thinkingBudget: 4096 });
    expect(r.bodies[0]?.reasoning).toEqual({ effort: "low", exclude: false });
    expect(r.bodies[0]).not.toHaveProperty("reasoning_effort");
    await provider.generate(request);
    expect(r.bodies[1]?.reasoning).toEqual({ max_tokens: 2048, exclude: false });
  });

  it("generate and stream send equivalent reasoning options", async () => {
    const r = recorder();
    const provider = direct(r.fetch, { reasoning: { effort: "minimal", exclude: true } });
    await provider.generate(request);
    await stream(provider);
    expect(r.bodies[0]?.reasoning).toEqual({ effort: "minimal", exclude: true });
    expect(r.bodies[1]?.reasoning).toEqual(r.bodies[0]?.reasoning);
    expect(r.bodies[1]?.stream).toBe(true);
  });

  it("omits reasoning on non-OpenRouter endpoints", async () => {
    for (const url of ["https://compatible.example/v1", "https://openrouter.ai/api/v1/other"]) {
      const r = recorder();
      await direct(r.fetch, { reasoning: { effort: "high", maxTokens: -1 } }, url).generate(request);
      expect(r.bodies[0]).not.toHaveProperty("reasoning");
      expect(r.bodies[0]).not.toHaveProperty("openRouter");
    }
  });

  it("omitted option leaves the request body unchanged", async () => {
    const r = recorder();
    await direct(r.fetch).generate(request);
    await direct(r.fetch, {}).generate(request);
    expect(r.bodies[0]).not.toHaveProperty("reasoning");
    expect(r.bodies[1]).toEqual(r.bodies[0]);
  });

  it("per-request token budget replaces provider effort", async () => {
    const r = recorder();
    await direct(r.fetch, { reasoning: { effort: "high", enabled: true } }).generate({ ...request, thinkingBudget: 3072 });
    expect(r.bodies[0]?.reasoning).toEqual({ enabled: true, max_tokens: 3072 });
    expect(r.bodies[0]).not.toHaveProperty("reasoning_effort");
  });

  it("per-request suppression clears provider effort and budget", async () => {
    const r = recorder();
    const provider = direct(r.fetch, { reasoning: { enabled: true, maxTokens: 2048, exclude: false } });
    await provider.generate({ ...request, reasoningEffort: "" });
    await stream(provider, { ...request, thinkingBudget: 0 });
    expect(r.bodies[0]?.reasoning).toEqual({ enabled: false, exclude: false });
    expect(r.bodies[1]?.reasoning).toEqual(r.bodies[0]?.reasoning);
  });

  it("maps per-request reasoning without provider configuration", async () => {
    const r = recorder();
    await direct(r.fetch).generate({ ...request, reasoningEffort: "medium" });
    expect(r.bodies[0]?.reasoning).toEqual({ effort: "medium" });
    expect(r.bodies[0]).not.toHaveProperty("reasoning_effort");
  });

  it("rejects invalid reasoning shapes and values before authentication", async () => {
    const invalid: unknown[] = [null, [], { enabled: "false" }, { exclude: 0 }, { effort: "secret-invalid-effort" },
      ...[0, -1, 1.5, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1, "2048", null].map((maxTokens) => ({ maxTokens }))];
    for (const reasoning of invalid) {
      const r = recorder();
      const token = vi.fn(() => "fixture");
      await expect(direct(r.fetch, { reasoning }, endpoint, token).generate(request)).rejects.toThrow(/openRouter\.reasoning/);
      expect(token).not.toHaveBeenCalled();
      expect(r.bodies).toHaveLength(0);
    }
  });

  it("retains the option snapshot through reservation and authentication", async () => {
    const r = recorder();
    const options = { reasoning: { maxTokens: 2048 } };
    const token = vi.fn(() => { options.reasoning.maxTokens = 4096; return "fixture"; });
    const provider = direct(r.fetch, options, endpoint, token);
    const scoped = withModelRequestOptionScope(request);
    provider.hardBudget.estimateInputTokens(scoped);
    options.reasoning.maxTokens = 3072;
    await provider.generate(scoped);
    expect(r.bodies[0]?.reasoning).toEqual({ max_tokens: 2048 });
    await provider.generate(request);
    expect(r.bodies[1]?.reasoning).toEqual({ max_tokens: 4096 });
  });

  it("captures unbudgeted reasoning before authentication mutates options", async () => {
    const r = recorder();
    const options = { reasoning: { maxTokens: 2048 } };
    const token = () => { options.reasoning.maxTokens = 4096; return "fixture"; };
    await direct(r.fetch, options, endpoint, token).generate(request);
    expect(r.bodies[0]?.reasoning).toEqual({ max_tokens: 2048 });
  });

  it("CONTROL: non-OpenRouter per-request effort retains its existing wire field", async () => {
    const r = recorder();
    await direct(r.fetch, undefined, "https://compatible.example/v1").generate({ ...request, reasoningEffort: "low" });
    expect(r.bodies[0]?.reasoning_effort).toBe("low");
    expect(r.bodies[0]).not.toHaveProperty("reasoning");
  });
});
