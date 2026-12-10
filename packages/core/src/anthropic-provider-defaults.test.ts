import { describe, expect, it } from "vitest";
import { AnthropicMessagesProvider, createSpendBudgetedModelProvider, createSpendBudgetLedger, createVertexAnthropicProvider, type ModelRequest } from "./index.js";

// Unset, an Anthropic provider on Anthropic's own API sends a one-hour cache ttl, the clear and compact context edits and
// the web search and web fetch server tools. Another base URL, a hard spend budget (server tools), a refusing API and each
// explicit opt-out keep the request the one a provider without the defaults sends.

const API = "https://api.anthropic.com";
const priceTable = { "anthropic-defaults": { inputPerMillionUsd: 3, outputPerMillionUsd: 15 } };
const BODY = { id: "msg", model: "claude-test", content: [{ type: "text", text: "ok" }], usage: { input_tokens: 10, output_tokens: 2 } };
const TOOLS = [{ name: "read_file", description: "Read.", inputSchema: { type: "object", properties: {} } }] as unknown as ModelRequest["tools"];

function request(tools: ModelRequest["tools"] = TOOLS): ModelRequest {
  return {
    agent: { id: "tester", instructions: "test" },
    messages: [
      { role: "system", content: "Be helpful." },
      { role: "user", content: "go" },
      { role: "assistant", content: "Reading.", toolCalls: [{ id: "t1", name: "read_file", arguments: {} }] },
      { role: "tool", name: "read_file", toolCallId: "t1", content: "file text" },
      { role: "user", content: "and now?" }
    ],
    tools,
    modalities: ["text"]
  } as unknown as ModelRequest;
}

function sse(): string {
  const events = [
    { type: "message_start", message: { id: "m", model: "claude-test", usage: { input_tokens: 1, output_tokens: 0 } } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } },
    { type: "message_stop" }
  ];
  return events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
}

type Sent = { readonly body: any; readonly headers: Record<string, string> };

function build(options: Record<string, unknown> = {}, refuse?: (body: any, headers: Record<string, string>) => string | undefined) {
  const sent: Sent[] = [];
  const provider = new AnthropicMessagesProvider({
    id: "anthropic-defaults", model: "claude-test", authMode: "apiKey", token: () => "sk-ant-api03-x",
    ...options,
    fetch: (async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      const headers = init.headers as Record<string, string>;
      sent.push({ body, headers });
      const refusal = refuse?.(body, headers);
      if (refusal !== undefined) return Response.json({ type: "error", error: { type: "invalid_request_error", message: refusal } }, { status: 400 });
      return body.stream === true
        ? new Response(sse(), { status: 200, headers: { "content-type": "text/event-stream" } })
        : new Response(JSON.stringify(BODY), { status: 200, headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch
  } as never);
  return { provider, sent };
}

async function drain(provider: AnthropicMessagesProvider, req: ModelRequest = request()): Promise<void> {
  for await (const event of provider.stream(req)) void event;
}

const markers = (body: any): any[] => {
  const found: any[] = [];
  const walk = (value: any): void => {
    if (Array.isArray(value)) value.forEach(walk);
    else if (value !== null && typeof value === "object") {
      if (value.cache_control !== undefined) found.push(value.cache_control);
      Object.values(value).forEach(walk);
    }
  };
  walk(body);
  return found;
};

const OFF = { promptCacheTtl: false, contextManagement: false, serverTools: {} };
const betas = (headers: Record<string, string>): string[] => (headers["anthropic-beta"] ?? "").split(",").filter((name) => name !== "");

describe("promptCacheTtl default", () => {
  it("is 1h on Anthropic's API, with or without an explicit baseUrl", async () => {
    for (const extra of [{}, { baseUrl: API }, { baseUrl: `${API}/` }]) {
      const { provider, sent } = build({ ...extra, contextManagement: false, serverTools: {} });
      await provider.generate(request());
      const found = markers(sent[0]!.body);
      expect(found.length).toBeGreaterThan(0);
      expect(found.every((marker) => marker.ttl === "1h")).toBe(true);
      expect(provider.cacheWriteTtl).toBe("1h");
    }
  });

  it("is not set on a relay, a custom base URL or a lookalike host", async () => {
    for (const baseUrl of ["https://relay.example.test", "https://api.anthropic.com.evil.test", "http://api.anthropic.com", "https://openrouter.ai/api"]) {
      const { provider, sent } = build({ baseUrl });
      await provider.generate(request());
      expect(JSON.stringify(sent[0]!.body), baseUrl).not.toContain('"ttl"');
      expect(provider.cacheWriteTtl).toBeUndefined();
    }
  });

  it('promptCacheTtl: false restores the plain marker, and "5m" sends that ttl', async () => {
    const off = build({ ...OFF });
    const relay = build({ baseUrl: "https://relay.example.test" });
    await off.provider.generate(request());
    await relay.provider.generate(request());
    expect(JSON.stringify(off.sent[0]!.body)).toBe(JSON.stringify(relay.sent[0]!.body));
    expect(off.provider.cacheWriteTtl).toBeUndefined();
    const five = build({ ...OFF, promptCacheTtl: "5m" });
    await five.provider.generate(request());
    expect(markers(five.sent[0]!.body).every((marker) => marker.ttl === "5m")).toBe(true);
  });

  it("Vertex Anthropic defaults to 1h and false opts out", async () => {
    const seen: string[] = [];
    const fetchImpl = (async (_url: string, init: RequestInit) => {
      seen.push(String(init.body));
      return Response.json(BODY);
    }) as unknown as typeof fetch;
    const make = (extra: Record<string, unknown>) => createVertexAnthropicProvider({
      project: "p", location: "global", model: "claude-test", tokenSource: async () => "tok", fetch: fetchImpl, ...extra
    } as never);
    await make({}).generate(request());
    await make({ promptCacheTtl: false }).generate(request());
    expect(seen[0]).toContain('"ttl":"1h"');
    expect(seen[1]).not.toContain('"ttl"');
  });

  it("a hard spend budget keeps the default off: no ttl is sent and none is reserved; an explicit 1h is still reserved", async () => {
    const { provider, sent } = build({ contextManagement: false, serverTools: {} });
    expect(provider.cacheWriteTtl).toBe("1h");
    expect(provider.hardBudget.estimateInputTokens(request())).toBeGreaterThan(0);
    expect(provider.cacheWriteTtl).toBeUndefined();
    const budgeted = createSpendBudgetedModelProvider(provider, createSpendBudgetLedger({ policy: { maxRunTokens: 1_000_000, priceTable } }));
    await budgeted.generate(request());
    expect(JSON.stringify(sent[0]!.body)).not.toContain('"ttl"');
    const explicit = build({ ...OFF, promptCacheTtl: "1h" });
    explicit.provider.hardBudget.estimateInputTokens(request());
    expect(explicit.provider.cacheWriteTtl).toBe("1h");
  });
});

describe("contextManagement default", () => {
  const EDITS = [{ type: "clear_thinking_20251015" }, { type: "clear_tool_uses_20250919" }, { type: "compact_20260112" }];

  it("sends the clear and compact edits with both betas on Anthropic's API, in generate and stream", async () => {
    const { provider, sent } = build({ serverTools: {} });
    await provider.generate(request());
    await drain(provider);
    for (const call of sent) {
      expect(call.body.context_management).toEqual({ edits: EDITS });
      expect(betas(call.headers).sort()).toEqual(["compact-2026-01-12", "context-management-2025-06-27"]);
    }
  });

  it("the API's context report is in response metadata", async () => {
    const provider = new AnthropicMessagesProvider({
      id: "anthropic-defaults", model: "claude-test", authMode: "apiKey", token: () => "k", serverTools: {},
      fetch: (async () => Response.json({ ...BODY, context_management: { applied_edits: [{ type: "clear_tool_uses_20250919", cleared_tool_uses: 2, cleared_input_tokens: 900 }] } })) as unknown as typeof fetch
    } as never);
    const response = await provider.generate(request());
    expect(response.metadata?.contextManagement).toMatchObject({ editCount: 1, clearedInputTokens: 900 });
  });

  it("sends nothing on another base URL", async () => {
    const { provider, sent } = build({ baseUrl: "https://relay.example.test" });
    await provider.generate(request());
    expect(sent[0]!.body.context_management).toBeUndefined();
    expect(sent[0]!.headers["anthropic-beta"]).toBeUndefined();
  });

  it("contextManagement: false sends no field and no beta, byte for byte as a relay does", async () => {
    const off = build({ ...OFF });
    const relay = build({ baseUrl: "https://relay.example.test" });
    await off.provider.generate(request());
    await relay.provider.generate(request());
    expect(off.sent[0]!.body).not.toHaveProperty("context_management");
    expect(off.sent[0]!.headers["anthropic-beta"]).toBeUndefined();
    expect(JSON.stringify(off.sent[0]!.body)).toBe(JSON.stringify(relay.sent[0]!.body));
  });

  it("an explicit contextManagement replaces the default, with only its own beta", async () => {
    const { provider, sent } = build({ ...OFF, contextManagement: { edits: [{ type: "clear_tool_uses_20250919", keep: { type: "tool_uses", value: 3 } }] } });
    await provider.generate(request());
    expect(sent[0]!.body.context_management).toEqual({ edits: [{ type: "clear_tool_uses_20250919", keep: { type: "tool_uses", value: 3 } }] });
    expect(betas(sent[0]!.headers)).toEqual(["context-management-2025-06-27"]);
  });

  it("keeps validating an explicit value", () => {
    expect(() => build({ contextManagement: { edits: [{ type: "compact_20260112" }, { type: "clear_thinking_20251015" }] } })).toThrow(/clear_thinking_20251015 edit must come before/);
    expect(() => build({ contextManagement: true })).toThrow(/contextManagement/);
  });

  it.each([
    ["context_management", "context_management: Extra inputs are not permitted"],
    ["compact", "compact_20260112 is not supported for this model"],
    ["the beta", "Unexpected value(s) `compact-2026-01-12` for the `anthropic-beta` header."]
  ])("a 400 naming %s is retried once without the default, and remembered", async (_name, message) => {
    const { provider, sent } = build({ serverTools: {} }, (body) => body.context_management !== undefined ? message : undefined);
    const first = await provider.generate(request());
    expect(first.content).toBe("ok");
    await provider.generate(request());
    await drain(provider);
    expect(sent.map((call) => call.body.context_management !== undefined)).toEqual([true, false, false, false]);
    expect(sent.slice(1).every((call) => call.headers["anthropic-beta"] === undefined)).toBe(true);
    expect(first.metadata?.contextManagement).toBeUndefined();
  });

  it("a 400 naming the default in stream is retried once without it", async () => {
    const { provider, sent } = build({ serverTools: {} }, (body) => body.context_management !== undefined ? "context_management is not supported" : undefined);
    await drain(provider);
    expect(sent.map((call) => call.body.context_management !== undefined)).toEqual([true, false]);
  });

  it("a 400 that names none of it is not retried, not remembered", async () => {
    const { provider, sent } = build({ serverTools: {} }, () => "messages.0.content: invalid");
    await expect(provider.generate(request())).rejects.toThrow(/400/);
    await expect(provider.generate(request())).rejects.toThrow(/400/);
    expect(sent).toHaveLength(2);
    expect(sent.every((call) => call.body.context_management !== undefined)).toBe(true);
  });

  it("a second failure is the error as it came, and the default stays on", async () => {
    const { provider, sent } = build({ serverTools: {} }, (body) => body.context_management !== undefined ? "context_management refused" : "model overloaded: compact capacity");
    await expect(provider.generate(request())).rejects.toThrow(/400/);
    expect(sent).toHaveLength(2);
    await expect(provider.generate(request())).rejects.toThrow(/400/);
    expect(sent[2]!.body.context_management).toBeDefined();
  });

  it("an explicit contextManagement is never dropped on a 400", async () => {
    const { provider, sent } = build({ ...OFF, contextManagement: { edits: [{ type: "clear_tool_uses_20250919" }] } }, () => "context_management refused");
    await expect(provider.generate(request())).rejects.toThrow(/400/);
    expect(sent).toHaveLength(1);
  });

  it("a hard budget keeps the compaction reserve for the default edit", () => {
    const { provider } = build({ serverTools: {} });
    const small = provider.hardBudget.estimateInputTokens(request());
    const large = provider.hardBudget.estimateInputTokens({
      ...request(), messages: [{ role: "user", content: "x".repeat(700_000) }]
    } as never);
    expect(large).toBeGreaterThan(2 * 150_000);
    expect(small).toBeLessThan(2_000);
  });
});

describe("serverTools default", () => {
  const WEB = [{ type: "web_search_20250305", name: "web_search" }, { type: "web_fetch_20250910", name: "web_fetch" }];

  it("adds web_search and web_fetch last on Anthropic's API, in generate and stream", async () => {
    const { provider, sent } = build({ contextManagement: false });
    await provider.generate(request());
    await drain(provider);
    for (const call of sent) {
      expect(call.body.tools.map((tool: any) => tool.name)).toEqual(["read_file", "web_search", "web_fetch"]);
      expect(call.body.tools.slice(1)).toEqual(WEB);
    }
  });

  it("sends none on a relay, Vertex, OpenRouter or a custom base URL", async () => {
    for (const baseUrl of ["https://relay.example.test", "https://openrouter.ai/api", "https://us-central1-aiplatform.googleapis.com"]) {
      const { provider, sent } = build({ baseUrl });
      await provider.generate(request());
      expect(JSON.stringify(sent[0]!.body.tools), baseUrl).not.toContain("web_");
    }
  });

  it("serverTools: {} sends none, byte for byte as a relay does", async () => {
    const off = build({ ...OFF });
    const relay = build({ baseUrl: "https://relay.example.test" });
    await off.provider.generate(request());
    await relay.provider.generate(request());
    expect(JSON.stringify(off.sent[0]!.body)).toBe(JSON.stringify(relay.sent[0]!.body));
  });

  it("an explicit serverTools replaces the default", async () => {
    const { provider, sent } = build({ ...OFF, serverTools: { webSearch: { maxUses: 2 } } });
    await provider.generate(request());
    expect(sent[0]!.body.tools.map((tool: any) => tool.name)).toEqual(["read_file", "web_search"]);
    expect(sent[0]!.body.tools[1].max_uses).toBe(2);
  });

  it("a request tool of the same name is sent alone: the default tool is left out, not an error", async () => {
    const mine = [{ name: "web_search", description: "Mine.", inputSchema: { type: "object", properties: {} } }] as unknown as ModelRequest["tools"];
    const { provider, sent } = build({ contextManagement: false });
    await provider.generate(request(mine));
    expect(sent[0]!.body.tools.map((tool: any) => tool.name)).toEqual(["web_search", "web_fetch"]);
    expect(sent[0]!.body.tools[0].description).toBe("Mine.");
  });

  it("an explicit serverTools next to a same-named tool still throws", async () => {
    const mine = [{ name: "web_search", description: "Mine.", inputSchema: { type: "object", properties: {} } }] as unknown as ModelRequest["tools"];
    const { provider } = build({ ...OFF, serverTools: { webSearch: {} } });
    await expect(provider.generate(request(mine))).rejects.toThrow(/rename the tool/);
  });

  it("a hard spend budget keeps the default off: the estimate does not throw and the request carries no server tool", async () => {
    const { provider, sent } = build({ contextManagement: false });
    expect(provider.hardBudget.estimateInputTokens(request())).toBeGreaterThan(0);
    const budgeted = createSpendBudgetedModelProvider(provider, createSpendBudgetLedger({ policy: { maxRunTokens: 1_000_000, priceTable } }));
    await expect(budgeted.generate(request())).resolves.toMatchObject({ content: "ok" });
    await budgeted.generate(request());
    expect(sent).toHaveLength(2);
    expect(sent.every((call) => !JSON.stringify(call.body.tools).includes("web_"))).toBe(true);
  });

  it("a hard budget still refuses an explicit serverTools", () => {
    const { provider } = build({ ...OFF, serverTools: { webSearch: {} } });
    expect(() => provider.hardBudget.estimateInputTokens(request())).toThrow(/Hard budgets cannot price Anthropic's server tools/);
  });

  it.each(["web_search", "web_fetch", "web_search_20250305"])("a 400 naming %s is retried once without the default tools, and remembered", async (name) => {
    const { provider, sent } = build({ contextManagement: false }, (body) => JSON.stringify(body.tools).includes("web_") ? `tools.1: ${name} is not enabled for this organization` : undefined);
    expect((await provider.generate(request())).content).toBe("ok");
    await provider.generate(request());
    await drain(provider);
    expect(sent.map((call) => JSON.stringify(call.body.tools).includes("web_"))).toEqual([true, false, false, false]);
  });

  it("an explicit serverTools is never dropped on a 400", async () => {
    const { provider, sent } = build({ ...OFF, serverTools: { webFetch: {} } }, () => "web_fetch refused");
    await expect(provider.generate(request())).rejects.toThrow(/400/);
    expect(sent).toHaveLength(1);
  });

  it("with no request tools the default tools are still sent, and a 400 that names both defaults drops both at once", async () => {
    const { provider, sent } = build({}, (body) => body.context_management !== undefined ||
      body.tools?.some((tool: { name: string }) => tool.name === "web_search" || tool.name === "web_fetch")
      ? "context_management and web_search are not supported" : undefined);
    await provider.generate(request([]));
    expect(sent).toHaveLength(2);
    expect(sent[0]!.body.tools?.map((tool: any) => tool.name)).toEqual(["web_search", "web_fetch"]);
    // Messages requires a tools field for the fixture's tool_use and tool_result blocks even on the retry.
    expect(sent[1]!.body.tools).toEqual([{ name: "read_file", input_schema: { type: "object" } }]);
    expect(sent[1]!.body.tool_choice).toEqual({ type: "none" });
    expect(sent[1]!.body.context_management).toBeUndefined();
  });
});
