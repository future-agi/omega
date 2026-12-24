import { describe, expect, it } from "vitest";
import { AnthropicMessagesProvider, createProviderFromModel, DeniedToolUnavailableError, InMemoryTraceSink, providerDefaultCosts, runAgent, tool, type TraceEvent } from "./index.js";

// A model call's trace says which provider defaults its request carried, read from the request the provider builds:
// the betas, the context-management edits, the cache lifetime, the server tools, the reasoning summary and the
// service tier, and which defaults `providerDefaults` or the env switch turned off. Names and modes only.

const SECRET_KEY = "sk-walk-secret-key-0123456789";
const PROMPT = "PROMPT-FIXTURE-TEXT what is the weather";
const SYSTEM = "SYSTEM-FIXTURE-TEXT answer briefly";

function sse(events: readonly Record<string, unknown>[]): Response {
  return new Response(events.map((event) => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`).join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
}
function anthropicFetch(extra: readonly Record<string, unknown>[] = []): typeof fetch {
  return (async () => sse([
    { type: "message_start", message: { id: "m", type: "message", role: "assistant", model: "claude-test", content: [], usage: { input_tokens: 1, output_tokens: 0 } } },
    ...extra,
    { type: "content_block_start", index: extra.length > 0 ? 2 : 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: extra.length > 0 ? 2 : 0, delta: { type: "text_delta", text: "ok" } },
    { type: "content_block_stop", index: extra.length > 0 ? 2 : 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } },
    { type: "message_stop" }
  ])) as unknown as typeof fetch;
}
function openaiFetch(): typeof fetch {
  return (async () => {
    const response = { id: "r", object: "response", status: "completed", model: "o4-mini", output: [{ type: "message", id: "msg", role: "assistant", status: "completed", content: [{ type: "output_text", text: "ok", annotations: [] }] }], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } };
    return sse([
      { type: "response.created", response: { ...response, status: "in_progress", output: [] } },
      { type: "response.output_item.added", output_index: 0, item: { type: "message", id: "msg", role: "assistant", status: "in_progress", content: [] } },
      { type: "response.output_text.delta", item_id: "msg", output_index: 0, content_index: 0, delta: "ok" },
      { type: "response.output_text.done", item_id: "msg", output_index: 0, content_index: 0, text: "ok" },
      { type: "response.output_item.done", output_index: 0, item: response.output[0] },
      { type: "response.completed", response }
    ]);
  }) as unknown as typeof fetch;
}
const weather = tool({ name: "get_weather", description: "Forecast.", inputSchema: { city: "string" }, execute: () => ({ forecast: "sunny" }) });

async function requested(provider: ReturnType<typeof createProviderFromModel>, model: string, options: Record<string, unknown> = {}, tools = [weather]): Promise<TraceEvent> {
  const trace = new InMemoryTraceSink();
  await runAgent({ name: "Walker", instructions: SYSTEM, model, tools }, PROMPT, { providers: [provider], trace, autoTracing: false, ...options });
  const event = trace.events.find((item) => item.kind === "model.requested");
  expect(event).toBeDefined();
  return event!;
}

describe("model.requested appliedDefaults", () => {
  it("anthropic on its own API: betas, edits, a one-hour cache, server tools; toolCount counts them", async () => {
    const provider = createProviderFromModel("anthropic:claude-test", { apiKey: SECRET_KEY, fetch: anthropicFetch(), retry: false, env: {} });
    const event = await requested(provider, "anthropic:claude-test");
    expect(event.data.appliedDefaults).toEqual({
      provider: "anthropic",
      betas: ["context-management-2025-06-27", "compact-2026-01-12"],
      contextManagement: ["clear_thinking_20251015", "clear_tool_uses_20250919", "compact_20260112"],
      cacheTtl: "1h",
      serverTools: ["web_search", "web_fetch"],
      optedOut: [],
      optOut: {
        serverTools: "providerDefaults: { serverTools: false }, or OMEGA_ANTHROPIC_SERVER_TOOLS=off",
        promptCacheTtl: "providerDefaults: { promptCacheTtl: false }",
        contextManagement: "providerDefaults: { contextManagement: false }"
      },
      costs: providerDefaultCosts(["serverTools", "promptCacheTtl", "contextManagement"], ["web_search", "web_fetch"])
    });
    expect(event.data.toolCount).toBe(3);
    expect(event.data.serverToolCount).toBe(2);
  });

  it("providerDefaults false: nothing applied, and optedOut names each default", async () => {
    const provider = createProviderFromModel("anthropic:claude-test", {
      apiKey: SECRET_KEY, fetch: anthropicFetch(), retry: false, env: {},
      providerDefaults: { serverTools: false, promptCacheTtl: false, contextManagement: false }
    });
    const event = await requested(provider, "anthropic:claude-test");
    expect(event.data.appliedDefaults).toEqual({ provider: "anthropic", betas: [], contextManagement: [], serverTools: [], optedOut: ["serverTools", "promptCacheTtl", "contextManagement"], optOut: {} });
    expect(event.data.toolCount).toBe(1);
    expect(event.data.serverToolCount).toBe(0);
  });

  it("the env switch: no server tools, and optedOut has serverTools", async () => {
    const provider = createProviderFromModel("anthropic:claude-test", { apiKey: SECRET_KEY, fetch: anthropicFetch(), retry: false, env: { OMEGA_ANTHROPIC_SERVER_TOOLS: "off" } });
    const applied = (await requested(provider, "anthropic:claude-test")).data.appliedDefaults as Record<string, unknown>;
    expect(applied.serverTools).toEqual([]);
    expect(applied.optedOut).toEqual(["serverTools"]);
    expect(applied.cacheTtl).toBe("1h");
  });

  it("openai o4-mini with a reasoning effort: summary auto and no tier", async () => {
    const provider = createProviderFromModel("openai:o4-mini", { apiKey: SECRET_KEY, fetch: openaiFetch(), retry: false, env: {} });
    const event = await requested(provider, "openai:o4-mini", { run: { modelSettings: { reasoningEffort: "low" } } }, []);
    expect(event.data.appliedDefaults).toEqual({ provider: "openai", betas: [], contextManagement: [], serverTools: [], reasoningSummary: "auto", effort: "low", effortSource: "run", optedOut: [],
      optOut: { reasoningSummary: "providerDefaults: { reasoningSummary: false }" },
      costs: providerDefaultCosts(["reasoningSummary"]) });
  });

  it("a tier that was asked for is recorded with no off switch and no cost line, for it is not a default", async () => {
    const provider = createProviderFromModel("openai:o4-mini", { apiKey: SECRET_KEY, fetch: openaiFetch(), retry: false, env: {}, providerDefaults: { serviceTier: "priority" } });
    const event = await requested(provider, "openai:o4-mini", {}, []);
    expect(event.data.appliedDefaults).toEqual({ provider: "openai", betas: [], contextManagement: [], serverTools: [], serviceTier: "priority", optedOut: [], optOut: {} });
  });
  it("carries no key, header value or prompt text", async () => {
    const provider = createProviderFromModel("anthropic:claude-test", { apiKey: SECRET_KEY, fetch: anthropicFetch(), retry: false, env: {} });
    const text = JSON.stringify((await requested(provider, "anthropic:claude-test")).data);
    expect(text).toContain("appliedDefaults");
    for (const secret of [SECRET_KEY, PROMPT, SYSTEM, "x-api-key", "Forecast."]) expect(text).not.toContain(secret);
  });

  it("a provider on another base URL applies no defaults and records none", async () => {
    const provider = new AnthropicMessagesProvider({ id: "anthropic:claude-test", model: "claude-test", authMode: "apiKey", token: () => SECRET_KEY, baseUrl: "https://proxy.example.com", fetch: anthropicFetch() });
    const event = await requested(provider, "anthropic:claude-test");
    expect(Object.hasOwn(event.data, "appliedDefaults")).toBe(false);
    expect(event.data.toolCount).toBe(1);
  });
});

describe("a denied search the provider ran anyway", () => {
  const searched = [
    { type: "content_block_start", index: 0, content_block: { type: "server_tool_use", id: "srv1", name: "web_search", input: {} } },
    { type: "content_block_stop", index: 0 },
    { type: "content_block_start", index: 1, content_block: { type: "web_search_tool_result", tool_use_id: "srv1", content: [] } },
    { type: "content_block_stop", index: 1 }
  ];
  async function failure(provider: ReturnType<typeof createProviderFromModel>): Promise<DeniedToolUnavailableError> {
    const error = await runAgent({ id: "walker", name: "Walker", instructions: SYSTEM, model: provider.id, tools: [weather], deniedTools: ["web_search"] }, PROMPT, { providers: [provider], autoTracing: false })
      .then(() => undefined, (caught: unknown) => caught);
    expect(error).toBeInstanceOf(DeniedToolUnavailableError);
    return error as DeniedToolUnavailableError;
  }

  it("says the provider searched anyway, and names the provider the same way on the CLI's and the SDK's provider", async () => {
    const sdk = await failure(createProviderFromModel("anthropic:claude-test", { apiKey: SECRET_KEY, fetch: anthropicFetch(searched), retry: false, env: {} }));
    // The CLI's --backend anthropic provider carries the bare model as its id.
    const cli = await failure(new AnthropicMessagesProvider({ id: "claude-test", model: "claude-test", authMode: "apiKey", token: () => SECRET_KEY, fetch: anthropicFetch(searched) }) as never);
    const expected = "Agent walker denies web_search, but provider anthropic:claude-test searched anyway (its response shows a web search). The run stops.";
    expect(sdk.message).toBe(expected);
    expect(cli.message).toBe(expected);
    expect(sdk.code).toBe("OMEGA_DENIED_TOOL_UNAVAILABLE");
    expect(sdk.reason).toBe("provider_override_prevented");
  });
});
