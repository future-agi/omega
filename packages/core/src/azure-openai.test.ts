import { describe, expect, it } from "vitest";
import type { AgentSpec, ModelRequest, ModelStreamEvent } from "./index.js";
import { createProviderFromModel } from "./models.js";
import {
  AZURE_OPENAI_DEFAULT_API_VERSION,
  createAzureOpenAIProvider,
  type AzureOpenAIProviderOptions
} from "./azure-openai.js";

/**
 * Azure OpenAI is not a plain Chat Completions server: the deployment is a PATH segment, every
 * request carries an `api-version` query, and the key travels in an `api-key` header (or an Entra ID
 * bearer token). These tests pin those wire facts with a recording `fetch`: no key, no network.
 */

const agent: AgentSpec = {
  id: "agent_azure",
  name: "Azure Agent",
  instructions: "Answer.",
  model: "azure:my-gpt4o",
  sandbox: { mode: "none" }
};

function request(overrides: Partial<ModelRequest> = {}): ModelRequest {
  return {
    agent,
    messages: [{ role: "user", content: "hello" }],
    tools: [],
    modalities: ["text"],
    ...overrides
  };
}

interface Seen {
  readonly url: string;
  readonly headers: Record<string, string>;
  readonly body: Record<string, unknown>;
}

const COMPLETION = {
  id: "chatcmpl-azure-1",
  object: "chat.completion",
  model: "gpt-4o-2024-11-20",
  prompt_filter_results: [{ prompt_index: 0, content_filter_results: {} }],
  choices: [{ index: 0, message: { role: "assistant", content: "Hi from Azure." }, finish_reason: "stop", content_filter_results: {} }],
  usage: { prompt_tokens: 9, completion_tokens: 4, total_tokens: 13 }
};

function recorder(reply: () => Response = () => Response.json(COMPLETION)): { seen: Seen[]; fetch: typeof fetch } {
  const seen: Seen[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, name) => {
      headers[name] = value;
    });
    seen.push({ url: String(input), headers, body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown> });
    return reply();
  }) as typeof fetch;
  return { seen, fetch: fetchImpl };
}

function build(overrides: Partial<AzureOpenAIProviderOptions> = {}) {
  const wire = recorder();
  const provider = createAzureOpenAIProvider({
    endpoint: "https://my-resource.openai.azure.com",
    deployment: "my-gpt4o",
    apiKey: "azure-key",
    fetch: wire.fetch,
    ...overrides
  });
  return { provider, seen: wire.seen };
}

describe("azure: route", () => {
  const env = { AZURE_OPENAI_ENDPOINT: "https://my-resource.openai.azure.com/", AZURE_OPENAI_API_KEY: "env-key" };

  it("builds the deployments URL with api-version and sends the key as api-key, never as a bearer", async () => {
    const wire = recorder();
    const provider = createProviderFromModel("azure:my-gpt4o", { env, fetch: wire.fetch });
    const response = await provider.generate(request());

    expect(provider.id).toBe("azure:my-gpt4o");
    expect(response.content).toBe("Hi from Azure.");
    expect(wire.seen).toHaveLength(1);
    expect(wire.seen[0]!.url).toBe(
      `https://my-resource.openai.azure.com/openai/deployments/my-gpt4o/chat/completions?api-version=${AZURE_OPENAI_DEFAULT_API_VERSION}`
    );
    expect(wire.seen[0]!.headers["api-key"]).toBe("env-key");
    expect(wire.seen[0]!.headers).not.toHaveProperty("authorization");
    expect(wire.seen[0]!.body.model).toBe("my-gpt4o");
  });

  it("takes the api-version from AZURE_OPENAI_API_VERSION and the key from options.apiKey first", async () => {
    const wire = recorder();
    const provider = createProviderFromModel("azure:my-gpt4o", {
      env: { ...env, AZURE_OPENAI_API_VERSION: "2025-01-01-preview" },
      apiKey: "vault-key",
      fetch: wire.fetch
    });
    await provider.generate(request());
    expect(wire.seen[0]!.url).toBe(
      "https://my-resource.openai.azure.com/openai/deployments/my-gpt4o/chat/completions?api-version=2025-01-01-preview"
    );
    expect(wire.seen[0]!.headers["api-key"]).toBe("vault-key");
  });

  it("uses the v1 API, with the deployment as the model field and no api-version, for an /openai/v1 endpoint", async () => {
    const wire = recorder();
    const provider = createProviderFromModel("azure:my-gpt4o", {
      env: { AZURE_OPENAI_ENDPOINT: "https://my-project.services.ai.azure.com/openai/v1/", AZURE_OPENAI_API_KEY: "env-key" },
      fetch: wire.fetch
    });
    await provider.generate(request());
    expect(wire.seen[0]!.url).toBe("https://my-project.services.ai.azure.com/openai/v1/chat/completions");
    expect(wire.seen[0]!.body.model).toBe("my-gpt4o");
    expect(wire.seen[0]!.headers["api-key"]).toBe("env-key");
  });

  it("sends no key header when no key is configured, so Azure refuses the request", async () => {
    const wire = recorder();
    const provider = createProviderFromModel("azure:my-gpt4o", {
      env: { AZURE_OPENAI_ENDPOINT: "https://my-resource.openai.azure.com" },
      fetch: wire.fetch
    });
    await provider.generate(request());
    expect(wire.seen[0]!.headers).not.toHaveProperty("api-key");
    expect(wire.seen[0]!.headers).not.toHaveProperty("authorization");
  });

  it("refuses to build without AZURE_OPENAI_ENDPOINT, naming the variable", () => {
    expect(() => createProviderFromModel("azure:my-gpt4o", { env: { AZURE_OPENAI_API_KEY: "k" } })).toThrow(
      /azure:my-gpt4o needs an endpoint: set AZURE_OPENAI_ENDPOINT/
    );
  });

  it("lists azure among the known vendors when a prefix is unknown", () => {
    expect(() => createProviderFromModel("azur:my-gpt4o", { env: {} })).toThrow(/Known: openai, anthropic, azure,/);
  });
});

describe("createAzureOpenAIProvider", () => {
  it("sends an Entra ID token as a bearer, fetched before every request, and no api-key", async () => {
    let calls = 0;
    const { provider, seen } = build({ apiKey: undefined, token: () => `entra-${(calls += 1)}` });
    await provider.generate(request());
    await provider.generate(request());
    expect(seen.map((entry) => entry.headers.authorization)).toEqual(["Bearer entra-1", "Bearer entra-2"]);
    expect(seen[0]!.headers).not.toHaveProperty("api-key");
  });

  it("prefers the token when both a token and a key are given", async () => {
    const { provider, seen } = build({ token: async () => "entra" });
    await provider.generate(request());
    expect(seen[0]!.headers.authorization).toBe("Bearer entra");
    expect(seen[0]!.headers).not.toHaveProperty("api-key");
  });

  it("sends no credential of its own when defaultHeaders carries an Authorization or api-key header", async () => {
    const gateway = build({ defaultHeaders: { Authorization: "Bearer gateway-token" } });
    await gateway.provider.generate(request());
    expect(gateway.seen[0]!.headers.authorization).toBe("Bearer gateway-token");
    expect(gateway.seen[0]!.headers).not.toHaveProperty("api-key");

    let tokenCalls = 0;
    const keyed = build({ apiKey: undefined, token: () => `entra-${(tokenCalls += 1)}`, defaultHeaders: { "API-Key": "header-key" } });
    await keyed.provider.generate(request());
    expect(keyed.seen[0]!.headers["api-key"]).toBe("header-key");
    expect(keyed.seen[0]!.headers).not.toHaveProperty("authorization");
    expect(tokenCalls).toBe(0);
  });

  it("encodes the deployment into the path and appends /openai/v1 when api is v1", async () => {
    const deployments = build({ deployment: "gpt 4o/eu" });
    await deployments.provider.generate(request());
    expect(deployments.seen[0]!.url).toBe(
      `https://my-resource.openai.azure.com/openai/deployments/gpt%204o%2Feu/chat/completions?api-version=${AZURE_OPENAI_DEFAULT_API_VERSION}`
    );

    const v1 = build({ api: "v1", apiVersion: "preview" });
    await v1.provider.generate(request());
    expect(v1.seen[0]!.url).toBe("https://my-resource.openai.azure.com/openai/v1/chat/completions?api-version=preview");
  });

  it("keeps an API Management path prefix in front of /openai", async () => {
    const { provider, seen } = build({ endpoint: "https://gateway.azure-api.net/team-a/" });
    await provider.generate(request());
    expect(seen[0]!.url).toBe(
      `https://gateway.azure-api.net/team-a/openai/deployments/my-gpt4o/chat/completions?api-version=${AZURE_OPENAI_DEFAULT_API_VERSION}`
    );
  });

  it("rejects an endpoint it cannot extend: not http(s), a query or fragment, or a v1 endpoint with api deployments", () => {
    expect(() => build({ endpoint: "my-resource.openai.azure.com" })).toThrow(/endpoint must be an http\(s\) URL/);
    expect(() => build({ endpoint: "https://my-resource.openai.azure.com/?api-version=2024-10-21" })).toThrow(/query or fragment/);
    expect(() => build({ endpoint: "https://my-resource.openai.azure.com/openai/v1", api: "deployments" })).toThrow(/\/openai\/v1/);
    expect(() => build({ deployment: "" })).toThrow(/deployment/);
  });

  it("rejects an endpoint that already holds /openai, such as the portal's Target URI with its query cut off", () => {
    const resourceRoot = /give the resource root, such as https:\/\/<resource>\.openai\.azure\.com/;
    expect(() => build({ endpoint: "https://my-resource.openai.azure.com/openai" })).toThrow(resourceRoot);
    expect(() => build({ endpoint: "https://my-resource.openai.azure.com/OpenAI/" })).toThrow(resourceRoot);
    expect(() => build({ endpoint: "https://my-resource.openai.azure.com/openai/deployments/my-gpt4o/chat/completions" })).toThrow(resourceRoot);
    expect(() => build({ endpoint: "https://my-resource.openai.azure.com/openai/v1/chat/completions" })).toThrow(resourceRoot);
    expect(() => build({ endpoint: "https://gateway.azure-api.net/team-a/openai/deployments/my-gpt4o" })).toThrow(resourceRoot);
    // The shapes it still accepts: the resource root, an API Management prefix and a v1 endpoint.
    expect(() => build({ endpoint: "https://my-resource.openai.azure.com" })).not.toThrow();
    expect(() => build({ endpoint: "https://gateway.azure-api.net/team-a/" })).not.toThrow();
    expect(() => build({ endpoint: "https://gateway.azure-api.net/openai-gateway" })).not.toThrow();
    expect(() => build({ endpoint: "https://my-project.services.ai.azure.com/openai/v1/" })).not.toThrow();
  });

  it("names the provider azure:<deployment> unless an id is given", () => {
    expect(build().provider.id).toBe("azure:my-gpt4o");
    expect(build({ id: "eu-primary" }).provider.id).toBe("eu-primary");
  });

  it("builds the default id from the trimmed deployment name, the one the URL uses", async () => {
    const { provider, seen } = build({ deployment: " my-gpt4o " });
    expect(provider.id).toBe("azure:my-gpt4o");
    expect(provider.deployment).toBe("my-gpt4o");
    await provider.generate(request());
    expect(seen[0]!.url).toContain("/openai/deployments/my-gpt4o/chat/completions");
  });

  it("sends an output cap as max_completion_tokens, or as max_tokens when asked", async () => {
    const modern = build();
    await modern.provider.generate(request({ maxOutputTokens: 512 }));
    expect(modern.seen[0]!.body.max_completion_tokens).toBe(512);
    expect(modern.seen[0]!.body).not.toHaveProperty("max_tokens");

    const legacy = build({ maxTokensField: "max_tokens" });
    await legacy.provider.generate(request({ maxOutputTokens: 512 }));
    expect(legacy.seen[0]!.body.max_tokens).toBe(512);
    expect(legacy.seen[0]!.body).not.toHaveProperty("max_completion_tokens");
    expect(legacy.provider.honorsMaxOutputTokens).toBe(true);
  });

  it("sends responseFormat as response_format on every request, and counts it in the hard-budget estimate", async () => {
    const responseFormat = {
      type: "json_schema",
      json_schema: {
        name: "city",
        strict: true,
        schema: { type: "object", properties: { city: { type: "string" } }, required: ["city"], additionalProperties: false }
      }
    };
    const plain = build();
    const structured = build({ responseFormat });
    await structured.provider.generate(request());
    expect(structured.seen[0]!.body.response_format).toEqual(responseFormat);
    await plain.provider.generate(request());
    expect(plain.seen[0]!.body).not.toHaveProperty("response_format");

    const withSchema = structured.provider.hardBudget!.estimateInputTokens(request());
    const without = plain.provider.hardBudget!.estimateInputTokens(request());
    expect(withSchema - without).toBeGreaterThanOrEqual(new TextEncoder().encode(JSON.stringify(responseFormat)).byteLength);
  });

  it("sends an image part as image_url, the spec's temperature, reasoning_effort and the extra headers", async () => {
    const { provider, seen } = build({ reasoningEffort: "low", defaultHeaders: { "x-ms-client-request-id": "req-1" } });
    await provider.generate(request({
      temperature: 0.2,
      messages: [{
        role: "user",
        content: [
          { type: "text", text: "What is in this picture?" },
          { type: "image", url: "https://example.com/cat.png", mimeType: "image/png" }
        ]
      }]
    }));
    const body = seen[0]!.body;
    expect(body.temperature).toBe(0.2);
    expect(body.reasoning_effort).toBe("low");
    expect(JSON.stringify(body.messages)).toContain("\"image_url\":{\"url\":\"https://example.com/cat.png\"}");
    expect(seen[0]!.headers["x-ms-client-request-id"]).toBe("req-1");
    expect(provider.supports).toEqual(["text", "image"]);
  });

  it("aborts a request that outlives timeoutMs", async () => {
    const hang = (async (_input: string | URL | Request, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal!.reason));
      })) as typeof fetch;
    const provider = createAzureOpenAIProvider({ endpoint: "https://my-resource.openai.azure.com", deployment: "d", timeoutMs: 20, fetch: hang });
    await expect(provider.generate(request())).rejects.toThrow(/timeout|aborted/i);
  });

  it("maps a dotted tool name to a legal one on the wire and back on the call", async () => {
    const wire = recorder(() =>
      Response.json({
        id: "chatcmpl-azure-2",
        choices: [{
          index: 0,
          message: {
            role: "assistant",
            content: null,
            tool_calls: [{ id: "call_1", type: "function", function: { name: "weather_today", arguments: "{\"city\":\"Lisbon\"}" } }]
          },
          finish_reason: "tool_calls"
        }]
      })
    );
    const provider = createAzureOpenAIProvider({
      endpoint: "https://my-resource.openai.azure.com",
      deployment: "my-gpt4o",
      apiKey: "azure-key",
      fetch: wire.fetch
    });
    const response = await provider.generate(request({
      tools: [{ name: "weather.today", description: "Forecast.", inputSchema: { type: "object", properties: { city: { type: "string" } } } }]
    }));
    const sentTools = wire.seen[0]!.body.tools as Array<{ function: { name: string } }>;
    expect(sentTools.map((entry) => entry.function.name)).toEqual(["weather_today"]);
    expect(response.toolCalls).toEqual([{ id: "call_1", name: "weather.today", arguments: { city: "Lisbon" } }]);
  });

  it("reports Azure's content_filter finish reason as a decline", async () => {
    const wire = recorder(() =>
      Response.json({
        id: "chatcmpl-azure-3",
        choices: [{ index: 0, message: { role: "assistant", content: "" }, finish_reason: "content_filter", content_filter_results: { violence: { filtered: true, severity: "high" } } }]
      })
    );
    const provider = createAzureOpenAIProvider({ endpoint: "https://my-resource.openai.azure.com", deployment: "d", fetch: wire.fetch });
    const response = await provider.generate(request());
    expect(response.decline).toEqual({ kind: "content_blocked", providerReason: "content_filter" });
  });

  it("rejects with Azure's status and body on an HTTP error", async () => {
    const wire = recorder(() => new Response("{\"error\":{\"code\":\"DeploymentNotFound\"}}", { status: 404 }));
    const provider = createAzureOpenAIProvider({ endpoint: "https://my-resource.openai.azure.com", deployment: "missing", fetch: wire.fetch });
    await expect(provider.generate(request())).rejects.toThrow(/Model provider azure:missing failed: 404 .*DeploymentNotFound/);
  });
});

describe("createAzureOpenAIProvider streaming", () => {
  // Azure's stream: a first chunk with no choices that carries the prompt filter results, text and
  // tool-call deltas, then (with include_usage) a last chunk with no choices that carries usage.
  const CHUNKS = [
    { id: "", object: "", created: 0, model: "", choices: [], prompt_filter_results: [{ prompt_index: 0, content_filter_results: {} }] },
    { id: "chatcmpl-s", object: "chat.completion.chunk", model: "gpt-4o", choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }], usage: null },
    { id: "chatcmpl-s", object: "chat.completion.chunk", model: "gpt-4o", choices: [{ index: 0, delta: { content: "Checking " }, finish_reason: null }], usage: null },
    { id: "chatcmpl-s", object: "chat.completion.chunk", model: "gpt-4o", choices: [{ index: 0, delta: { content: "the weather." }, finish_reason: null }], usage: null },
    {
      id: "chatcmpl-s",
      object: "chat.completion.chunk",
      model: "gpt-4o",
      choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_9", type: "function", function: { name: "get_weather", arguments: "{\"ci" } }] }, finish_reason: null }],
      usage: null
    },
    {
      id: "chatcmpl-s",
      object: "chat.completion.chunk",
      model: "gpt-4o",
      choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: "ty\":\"Lisbon\"}" } }] }, finish_reason: null }],
      usage: null
    },
    { id: "chatcmpl-s", object: "chat.completion.chunk", model: "gpt-4o", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }], usage: null },
    { id: "chatcmpl-s", object: "chat.completion.chunk", model: "gpt-4o", choices: [], usage: { prompt_tokens: 20, completion_tokens: 7, total_tokens: 27 } }
  ];

  function sse(): Response {
    const text = `${CHUNKS.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`;
    return new Response(text, { headers: { "content-type": "text/event-stream" } });
  }

  it("streams text deltas, assembles the tool call and reports usage from the last chunk", async () => {
    const wire = recorder(sse);
    const provider = createAzureOpenAIProvider({
      endpoint: "https://my-resource.openai.azure.com",
      deployment: "my-gpt4o",
      apiKey: "azure-key",
      fetch: wire.fetch
    });
    const events: ModelStreamEvent[] = [];
    for await (const event of provider.stream!(request())) events.push(event);

    expect(wire.seen[0]!.url).toContain("/openai/deployments/my-gpt4o/chat/completions?api-version=");
    expect(wire.seen[0]!.headers.accept).toBe("text/event-stream");
    expect(wire.seen[0]!.body.stream).toBe(true);
    expect(wire.seen[0]!.body.stream_options).toEqual({ include_usage: true });

    const deltas = events.filter((event) => event.kind === "model.stream.delta").map((event) => (event as { content: string }).content);
    expect(deltas).toEqual(["Checking ", "the weather."]);
    const completed = events.find((event) => event.kind === "model.stream.completed") as Extract<ModelStreamEvent, { kind: "model.stream.completed" }>;
    expect(completed.response.content).toBe("Checking the weather.");
    expect(completed.response.toolCalls).toEqual([{ id: "call_9", name: "get_weather", arguments: { city: "Lisbon" } }]);
    expect(completed.response.usage).toMatchObject({ inputTokens: 20, outputTokens: 7, totalTokens: 27 });
  });

  it("leaves stream_options out when streamOptions is null, for an api-version that rejects it", async () => {
    const wire = recorder(sse);
    const provider = createAzureOpenAIProvider({
      endpoint: "https://my-resource.openai.azure.com",
      deployment: "my-gpt4o",
      streamOptions: null,
      fetch: wire.fetch
    });
    for await (const _event of provider.stream!(request())) {
      // drain
    }
    expect(wire.seen[0]!.body).not.toHaveProperty("stream_options");
  });
});
