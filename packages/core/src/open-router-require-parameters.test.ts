import { describe, expect, it } from "vitest";
import * as models from "./models.js";
import type { JsonObject, ModelRequest } from "./types.js";

// On the direct OpenRouter route, a request that carries a response schema or tools asks OpenRouter to route only to
// providers that support every parameter (`provider.require_parameters`), so a provider that would drop the schema or the
// tool list is not chosen. An explicit `openRouter.provider.requireParameters` wins; plain text requests send nothing.

const requestedModel = "openai/gpt-4o-mini";
const tool = { name: "lookup", description: "Look up.", inputSchema: { type: "object", properties: { id: { type: "string" } } } };
const schema = { type: "object", properties: { city: { type: "string" } }, required: ["city"], additionalProperties: false };

function request(extra: Partial<ModelRequest> = {}): ModelRequest {
  return {
    agent: { id: "require-parameters", name: "Require parameters", instructions: "Reply briefly.", model: `openrouter:${requestedModel}` },
    messages: [{ role: "user", content: "Hello" }],
    tools: [],
    modalities: ["text"],
    ...extra
  };
}

async function sent(req: ModelRequest, options: { openRouter?: unknown; baseUrl?: string; nativeStructuredOutput?: boolean } = {}): Promise<JsonObject> {
  const bodies: JsonObject[] = [];
  const fetch: typeof globalThis.fetch = async (_url, init) => {
    bodies.push(JSON.parse(String(init?.body)) as JsonObject);
    return new Response(JSON.stringify({
      model: requestedModel, usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
      choices: [{ message: { role: "assistant", content: "Hello" }, finish_reason: "stop" }]
    }), { headers: { "content-type": "application/json" } });
  };
  const factoryOptions = { fetch, apiKey: "fixture", env: {}, retry: false, oneKey: false, nativeStructuredOutput: true, ...options };
  const provider = models.createProviderFromModel(`openrouter:${requestedModel}`, factoryOptions as Parameters<typeof models.createProviderFromModel>[1]);
  await provider.generate(req);
  expect(bodies).toHaveLength(1);
  return bodies[0]!;
}

describe("OpenRouter provider.require_parameters", () => {
  it("is true for a request with a response schema", async () => {
    const body = await sent(request({ responseFormat: { type: "json_schema", name: "city", schema } }));
    expect(body.response_format).toBeDefined();
    expect(body.provider).toEqual({ require_parameters: true });
  });

  it("is true for a request with a response schema when nativeStructuredOutput is absent", async () => {
    const bodies: JsonObject[] = [];
    const fetch: typeof globalThis.fetch = async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)) as JsonObject);
      return new Response(JSON.stringify({
        model: requestedModel, usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
        choices: [{ message: { role: "assistant", content: "Hello" }, finish_reason: "stop" }]
      }), { headers: { "content-type": "application/json" } });
    };
    const provider = models.createProviderFromModel(`openrouter:${requestedModel}`, { fetch, apiKey: "fixture", env: {}, retry: false, oneKey: false } as Parameters<typeof models.createProviderFromModel>[1]);
    await provider.generate(request({ responseFormat: { type: "json_schema", name: "city", schema } }));
    expect(bodies).toHaveLength(1);
    expect(bodies[0]!.response_format).toMatchObject({ type: "json_schema" });
    expect(bodies[0]!.provider).toEqual({ require_parameters: true });
  });

  it("is true for a request with tools", async () => {
    const body = await sent(request({ tools: [tool] }));
    expect(body.tools).toBeDefined();
    expect(body.provider).toEqual({ require_parameters: true });
  });

  it("sends no provider field for a plain text request", async () => {
    const body = await sent(request());
    expect(body).not.toHaveProperty("provider");
  });

  it("sends none when the schema is not sent, because native structured output is off", async () => {
    const body = await sent(request({ responseFormat: { type: "json_schema", name: "city", schema } }), { nativeStructuredOutput: false });
    expect(body).not.toHaveProperty("response_format");
    expect(body).not.toHaveProperty("provider");
  });

  it("keeps an explicit requireParameters: false", async () => {
    const body = await sent(request({ tools: [tool] }), { openRouter: { provider: { requireParameters: false } } });
    expect(body.provider).toEqual({ require_parameters: false });
  });

  it("keeps an explicit requireParameters: true", async () => {
    const body = await sent(request(), { openRouter: { provider: { requireParameters: true } } });
    expect(body.provider).toEqual({ require_parameters: true });
  });

  it("adds the flag beside the provider fields the caller set", async () => {
    const body = await sent(request({ tools: [tool] }), { openRouter: { provider: { order: ["openai"], allowFallbacks: false } } });
    expect(body.provider).toEqual({ order: ["openai"], allow_fallbacks: false, require_parameters: true });
  });

  it("is added when the caller set openRouter options but no provider", async () => {
    const body = await sent(request({ tools: [tool] }), { openRouter: { reasoning: { enabled: true } } });
    expect(body.provider).toEqual({ require_parameters: true });
    expect(body.reasoning).toBeDefined();
  });

  it("is not added for a request whose only tool is OpenRouter's own web search", async () => {
    const body = await sent(request(), { openRouter: { webSearch: { engine: "auto" } } });
    expect(body).not.toHaveProperty("provider");
  });

  it("sends no provider field off the OpenRouter route", async () => {
    const bodies: JsonObject[] = [];
    const fetch: typeof globalThis.fetch = async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)) as JsonObject);
      return new Response(JSON.stringify({ model: "m", choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] }), { headers: { "content-type": "application/json" } });
    };
    const provider = new models.ChatCompletionsCompatibleProvider({ id: "other", model: "m", baseUrl: "https://fixture.invalid/v1", fetch, nativeStructuredOutput: true } as never);
    await provider.generate(request({ tools: [tool], responseFormat: { type: "json_schema", name: "city", schema } }));
    expect(bodies[0]).not.toHaveProperty("provider");
  });
});
