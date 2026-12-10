import { describe, expect, it } from "vitest";
import {
  AnthropicMessagesProvider,
  ModelProviderHttpError,
  ModelTokenCountUnsupportedError,
  EchoModelProvider,
  countModelInputTokens,
  createRetryingModelProvider,
  createSpendBudgetLedger,
  createSpendBudgetedModelProvider,
  modelRouter,
  withModelRateLimit,
  type ModelProvider,
  type ModelRequest
} from "./index.js";
import { createVertexAnthropicProvider } from "./vertex-anthropic-chat.js";

const AGENT = { id: "tester", name: "Tester", instructions: "test", model: "claude-test" } as unknown as ModelRequest["agent"];

function request(extra: Partial<ModelRequest> = {}): ModelRequest {
  return {
    agent: AGENT,
    messages: [{ role: "system", content: "House rules." }, { role: "user", content: "How many tokens?" }],
    tools: [{ name: "read_file", description: "Read a file.", inputSchema: { type: "object", properties: {} } }],
    modalities: ["text"],
    ...extra
  } as ModelRequest;
}

type Seen = { url: string; body: Record<string, unknown>; headers: Record<string, string> };

function fakeFetch(seen: Seen[], answer: (call: Seen) => Response): typeof fetch {
  return (async (url: string, init: RequestInit) => {
    const call = { url: String(url), body: JSON.parse(String(init.body)) as Record<string, unknown>, headers: init.headers as Record<string, string> };
    seen.push(call);
    return answer(call);
  }) as unknown as typeof fetch;
}

const ok = (call: Seen): Response => new Response(
  JSON.stringify(/count[-_]tokens/.test(call.url) ? { input_tokens: 1234 } : { id: "m", model: "claude-test", content: [{ type: "text", text: "hi" }], usage: { input_tokens: 5, output_tokens: 2 } }),
  { status: 200, headers: { "content-type": "application/json" } }
);

function provider(seen: Seen[], extra: Record<string, unknown> = {}, answer = ok): AnthropicMessagesProvider {
  return new AnthropicMessagesProvider({
    id: "anthropic", model: "claude-test", authMode: "apiKey", token: () => "sk-ant-key",
    serverTools: {}, fetch: fakeFetch(seen, answer), ...extra
  } as never);
}

describe("AnthropicMessagesProvider.countTokens", () => {
  it("posts the generate body's system, tools, messages and thinking to count_tokens, without sampling fields", async () => {
    const seen: Seen[] = [];
    const p = provider(seen, { thinkingBudget: 2048, maxTokens: 9000, topK: undefined, userId: "u1", contextManagement: { edits: [{ type: "clear_tool_uses_20250919" }] } });
    const req = request({ temperature: 0.2 });
    const counted = await p.countTokens(req);
    await p.generate(req);
    expect(counted).toEqual({ inputTokens: 1234 });
    const [count, real] = seen as [Seen, Seen];
    expect(count.url).toBe("https://api.anthropic.com/v1/messages/count_tokens");
    expect(real.url).toBe("https://api.anthropic.com/v1/messages");
    for (const key of ["model", "messages", "system", "tools", "thinking"]) expect(count.body[key]).toEqual(real.body[key]);
    expect(count.body.thinking).toEqual({ type: "enabled", budget_tokens: 2048 });
    expect(JSON.stringify(count.body.tools)).toContain("cache_control");
    for (const key of ["max_tokens", "stream", "temperature", "top_p", "top_k", "stop_sequences", "metadata", "context_management"]) {
      expect(count.body).not.toHaveProperty(key);
    }
    expect(Object.keys(count.body).sort()).toEqual(["messages", "model", "system", "thinking", "tools"]);
    expect(count.headers["x-api-key"]).toBe("sk-ant-key");
    expect(count.headers["anthropic-version"]).toBe(real.headers["anthropic-version"]);
    expect(count.headers["anthropic-beta"]).toBe(real.headers["anthropic-beta"]);
  });

  it("keeps tool_choice in the count body", async () => {
    const seen: Seen[] = [];
    await provider(seen).countTokens(request({ toolChoice: "required" }));
    expect(seen[0]!.body.tool_choice).toEqual({ type: "any" });
  });

  it("sends no tools when the request has none", async () => {
    const seen: Seen[] = [];
    const p = provider(seen);
    await p.countTokens(request({ tools: [] }));
    await p.generate(request({ tools: [] }));
    expect(seen[0]!.body).not.toHaveProperty("tools");
    expect(seen[1]!.body).not.toHaveProperty("tools");
  });

  it("counts without server tools and says which it left out", async () => {
    const seen: Seen[] = [];
    const p = provider(seen, { serverTools: { webSearch: {}, webFetch: {} } });
    const counted = await p.countTokens(request());
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toMatch(/count_tokens$/);
    expect((seen[0]!.body.tools as Array<{ name: string }>).map((tool) => tool.name)).toEqual(["read_file"]);
    expect(JSON.stringify(seen[0]!.body)).not.toMatch(/web_search|web_fetch/);
    expect(counted).toEqual({ inputTokens: 1234, omitted: { serverTools: [expect.stringMatching(/^web_search/), expect.stringMatching(/^web_fetch/)] } });
  });

  it("counts a request whose only tools are server tools with no tools field", async () => {
    const seen: Seen[] = [];
    const counted = await provider(seen, { serverTools: { webSearch: {} } }).countTokens(request({ tools: [] }));
    expect(seen[0]!.body).not.toHaveProperty("tools");
    expect(counted.omitted?.serverTools).toHaveLength(1);
  });

  it("counts without MCP servers and reports how many it left out", async () => {
    const seen: Seen[] = [];
    const p = provider(seen, { mcpServers: [{ name: "docs", url: "https://mcp.example/sse", authorizationToken: "tok" }] });
    const counted = await p.countTokens(request());
    expect(seen).toHaveLength(1);
    expect(seen[0]!.body).not.toHaveProperty("mcp_servers");
    expect(JSON.stringify(seen[0]!.body)).not.toMatch(/mcp_toolset|authorization_token|"tok"/);
    expect(counted).toEqual({ inputTokens: 1234, omitted: { mcpServers: 1 } });
  });

  it("counts without the tool search tool and the deferred tools, and reports both", async () => {
    const seen: Seen[] = [];
    const p = provider(seen, { toolSearch: "regex" });
    const tools = [
      { name: "read_file", description: "Read a file.", inputSchema: { type: "object", properties: {} } },
      { name: "lookup", description: "Look up.", inputSchema: { type: "object", properties: {} }, deferLoading: true }
    ];
    const counted = await p.countTokens(request({ tools } as never));
    expect((seen[0]!.body.tools as Array<{ name: string }>).map((tool) => tool.name)).toEqual(["read_file"]);
    expect(JSON.stringify(seen[0]!.body)).not.toMatch(/defer_loading|tool_search/);
    expect(counted).toEqual({ inputTokens: 1234, omitted: { serverTools: [expect.stringMatching(/^tool_search_tool/)], deferredTools: 1 } });
  });

  it("adds no omitted field when nothing was left out", async () => {
    const seen: Seen[] = [];
    expect(await provider(seen).countTokens(request())).toEqual({ inputTokens: 1234 });
  });

  it("countModelInputTokens returns the omitted field", async () => {
    const seen: Seen[] = [];
    const counted = await countModelInputTokens(provider(seen, { serverTools: { webSearch: {} } }), request());
    expect(counted.omitted?.serverTools).toHaveLength(1);
  });

  it("retries once after a 401 with the rotated token, then returns the count", async () => {
    const seen: Seen[] = [];
    let token = "old";
    const p = new AnthropicMessagesProvider({
      id: "anthropic", model: "claude-test", authMode: "apiKey", token: () => token,
      onUnauthorized: () => { token = "new"; }, serverTools: {},
      fetch: fakeFetch(seen, (call) => call.headers["x-api-key"] === "old"
        ? new Response("{}", { status: 401 }) : ok(call))
    } as never);
    expect(await p.countTokens(request())).toEqual({ inputTokens: 1234 });
    expect(seen.map((call) => call.headers["x-api-key"])).toEqual(["old", "new"]);
  });

  it("throws the typed error with the status and API error type, and no request or response text", async () => {
    const seen: Seen[] = [];
    const p = provider(seen, {}, () => new Response(
      JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "ECHO How many tokens? sk-ant-key" } }), { status: 400 }));
    const error = await p.countTokens(request()).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ModelProviderHttpError);
    expect((error as ModelProviderHttpError).status).toBe(400);
    expect((error as ModelProviderHttpError).errorType).toBe("invalid_request_error");
    expect((error as Error).message).toContain("400 invalid_request_error");
    expect((error as Error).message).not.toMatch(/ECHO|How many tokens|sk-ant-key|House rules/);
  });

  it("does not retry a count on a 400 that names a default, while a call on the same 400 retries once without it", async () => {
    const seen: Seen[] = [];
    const refuse = (call: Seen): Response => "context_management" in call.body || /count[-_]tokens/.test(call.url)
      ? new Response(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "context_management: not supported" } }), { status: 400 })
      : ok(call);
    const counting = provider(seen, { contextManagement: undefined }, refuse);
    const error = await counting.countTokens(request()).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ModelProviderHttpError);
    expect((error as ModelProviderHttpError).status).toBe(400);
    expect(seen.map((call) => call.url)).toHaveLength(1);
    const calling = provider(seen, { contextManagement: undefined }, refuse);
    seen.length = 0;
    await calling.generate(request());
    expect(seen).toHaveLength(2);
    expect("context_management" in seen[0]!.body).toBe(true);
    expect("context_management" in seen[1]!.body).toBe(false);
  });

  it("does not echo an error type that is not a plain identifier", async () => {
    const p = provider([], {}, () => new Response(JSON.stringify({ error: { type: "bad type: secret" } }), { status: 500 }));
    const error = await p.countTokens(request()).catch((caught: unknown) => caught);
    expect((error as Error).message).not.toContain("secret");
    expect((error as ModelProviderHttpError).status).toBe(500);
  });

  it("rejects a response without input_tokens", async () => {
    const p = provider([], {}, () => new Response("{}", { status: 200 }));
    await expect(p.countTokens(request())).rejects.toThrow(/no input_tokens/);
  });
});

describe("countModelInputTokens and wrappers", () => {
  it("throws the typed not-supported error for a provider without counting", async () => {
    const echo = new EchoModelProvider();
    await expect(countModelInputTokens(echo, request())).rejects.toBeInstanceOf(ModelTokenCountUnsupportedError);
    await expect(countModelInputTokens(echo, request())).rejects.toThrow(/not supported/);
  });

  it("returns the count from a provider that has one", async () => {
    expect(await countModelInputTokens(provider([]), request())).toEqual({ inputTokens: 1234 });
  });

  it("retry, rate limit, router and spend budget wrappers forward it without a model call, a limiter token or a reservation", async () => {
    const seen: Seen[] = [];
    const inner = provider(seen);
    let generated = 0;
    const generate = inner.generate.bind(inner);
    (inner as { generate: ModelProvider["generate"] }).generate = async (req) => { generated += 1; return generate(req); };
    let acquired = 0;
    const limiter = { acquire: async () => { acquired += 1; } };
    const ledger = createSpendBudgetLedger({ policy: { maxRunTokens: 1_000, reserveOutputTokens: 10 } });
    const wrapped: Record<string, ModelProvider> = {
      retry: createRetryingModelProvider(inner, { maxRetries: 1, baseDelayMs: 0, sleep: async () => {} }),
      limited: withModelRateLimit(inner, limiter as never),
      router: modelRouter({ providers: [inner] }),
      budget: createSpendBudgetedModelProvider(inner, ledger)
    };
    for (const [name, wrap] of Object.entries(wrapped)) {
      expect(await countModelInputTokens(wrap, request()), name).toEqual({ inputTokens: 1234 });
    }
    expect(seen).toHaveLength(4);
    expect(seen.every((call) => /count[-_]tokens/.test(call.url))).toBe(true);
    expect(generated).toBe(0);
    expect(acquired).toBe(0);
    expect(ledger.snapshot()).toMatchObject({ inputTokens: 0, outputTokens: 0, totalTokens: 0 });
  });

  it("a wrapper over a provider without counting stays unsupported", async () => {
    const wrapped = createRetryingModelProvider(new EchoModelProvider(), { maxRetries: 1, baseDelayMs: 0, sleep: async () => {} });
    expect(wrapped.countTokens).toBeUndefined();
    await expect(countModelInputTokens(wrapped, request())).rejects.toBeInstanceOf(ModelTokenCountUnsupportedError);
  });
});

describe("Vertex Anthropic route", () => {
  it("counts through the count-tokens publisher model with the model in the body", async () => {
    const seen: Seen[] = [];
    const vertex = createVertexAnthropicProvider({
      project: "proj", location: "global", model: "claude-test", tokenSource: async () => "g-token",
      fetch: fakeFetch(seen, ok)
    });
    expect(await vertex.countTokens(request())).toEqual({ inputTokens: 1234 });
    expect(seen[0]!.url).toBe("https://aiplatform.googleapis.com/v1/projects/proj/locations/global/publishers/anthropic/models/count-tokens:rawPredict");
    expect(seen[0]!.body.model).toBe("claude-test");
    expect(seen[0]!.body).not.toHaveProperty("anthropic_version");
    expect(seen[0]!.body).not.toHaveProperty("max_tokens");
    expect(seen[0]!.headers.authorization).toBe("Bearer g-token");
  });
});
