import { afterEach, describe, expect, it, vi } from "vitest";
import {
  agent,
  AnthropicMessagesProvider,
  createProviderFromModel,
  InMemoryTraceSink,
  runAgent,
  structuredResponsesModel,
  tool,
  type ModelProvider,
  type TraceEvent
} from "./index.js";

// The defaults a model string turns on can be turned off on the agent (`agent({ providerDefaults })`), and `false` turns
// every one off. The trace's appliedDefaults names how to turn each applied default off for the way the provider was
// built (`optOut`), and the reasoning effort the request sends (`effort`).

const KEY = "sk-optout-fixture-0123456789";

function anthropicReply(): Response {
  return Response.json({ id: "m", type: "message", role: "assistant", model: "claude-test", content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } });
}
function anthropicSse(): Response {
  const events = [
    { type: "message_start", message: { id: "m", type: "message", role: "assistant", model: "claude-test", content: [], usage: { input_tokens: 1, output_tokens: 0 } } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } },
    { type: "message_stop" }
  ];
  return new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
}
function openaiSse(): Response {
  const response = { id: "r", object: "response", status: "completed", model: "o4-mini", output: [{ type: "message", id: "msg", role: "assistant", status: "completed", content: [{ type: "output_text", text: "ok", annotations: [] }] }], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } };
  const events = [
    { type: "response.created", response: { ...response, status: "in_progress", output: [] } },
    { type: "response.output_item.added", output_index: 0, item: { type: "message", id: "msg", role: "assistant", status: "in_progress", content: [] } },
    { type: "response.output_text.delta", item_id: "msg", output_index: 0, content_index: 0, delta: "ok" },
    { type: "response.output_text.done", item_id: "msg", output_index: 0, content_index: 0, text: "ok" },
    { type: "response.output_item.done", output_index: 0, item: response.output[0] },
    { type: "response.completed", response }
  ];
  return new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
}

function recorder(reply: (stream: boolean) => Response) {
  const sent: { body: any; headers: Record<string, string> }[] = [];
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    sent.push({ body, headers: Object.fromEntries(new Headers(init.headers).entries()) });
    return reply(body.stream === true);
  }) as unknown as typeof fetch;
  return { sent, fetchImpl };
}

const weather = tool({ name: "get_weather", description: "Forecast.", inputSchema: { city: "string" }, execute: () => ({ forecast: "sunny" }) });
const serverToolNames = (body: any): string[] => (body.tools ?? []).filter((entry: any) => typeof entry.type === "string" && entry.type !== "custom" && entry.name !== "get_weather").map((entry: any) => entry.name);

describe("providerDefaults on the agent", () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

  async function sentFor(agentOptions: Record<string, unknown>, runOptions: Record<string, unknown> = {}) {
    const seen = recorder((stream) => stream ? anthropicSse() : anthropicReply());
    vi.stubGlobal("fetch", seen.fetchImpl);
    vi.stubEnv("ANTHROPIC_API_KEY", KEY);
    vi.stubEnv("OMEGA_ANTHROPIC_SERVER_TOOLS", "");
    await runAgent(agent({ name: "a", instructions: "x", model: "anthropic:claude-test", tools: [weather], ...agentOptions } as never), "hi", runOptions as never);
    return seen.sent[0]!;
  }

  it("agent({ providerDefaults: false }) sends no default: no server tools, no one-hour cache, no context management, no beta", async () => {
    const on = await sentFor({});
    expect(serverToolNames(on.body)).toEqual(["web_search", "web_fetch"]);
    expect(on.body.context_management).toBeDefined();
    const off = await sentFor({ providerDefaults: false });
    expect(serverToolNames(off.body)).toEqual([]);
    expect(off.body.context_management).toBeUndefined();
    expect(JSON.stringify(off.body)).not.toContain("\"ttl\":\"1h\"");
    expect(off.headers["anthropic-beta"] ?? "").not.toMatch(/context-management|compact/);
  });

  it("agent({ providerDefaults: { serverTools: false } }) turns off that default only", async () => {
    const off = await sentFor({ providerDefaults: { serverTools: false } });
    expect(serverToolNames(off.body)).toEqual([]);
    expect(off.body.context_management).toBeDefined();
  });

  it("an openai: model string sends a tier only when the agent or runAgent asks for it, and runAgent's setting wins", async () => {
    const tierFor = async (agentOptions: Record<string, unknown>, runOptions: Record<string, unknown> = {}) => {
      const seen = recorder(() => openaiSse());
      vi.stubGlobal("fetch", seen.fetchImpl);
      vi.stubEnv("OPENAI_API_KEY", KEY);
      await runAgent(agent({ name: "a", instructions: "x", model: "openai:o4-mini", tools: [weather], ...agentOptions } as never), "hi", runOptions as never);
      return seen.sent.map((request) => request.body.service_tier);
    };
    expect(await tierFor({})).toEqual([undefined]);
    expect(await tierFor({ providerDefaults: { serviceTier: "priority" } })).toEqual(["priority"]);
    expect(await tierFor({}, { providerDefaults: { serviceTier: "priority" } })).toEqual(["priority"]);
    expect(await tierFor({ providerDefaults: { serviceTier: "priority" } }, { providerDefaults: false })).toEqual([undefined]);
  });

  it("runAgent's own providerDefaults wins over the agent's", async () => {
    const sent = await sentFor({ providerDefaults: false }, { providerDefaults: { promptCacheTtl: false } });
    expect(serverToolNames(sent.body)).toEqual(["web_search", "web_fetch"]);
  });

  it("agent() keeps providerDefaults off the spec, so the spec stays the JSON agent spec", () => {
    const made = agent({ name: "a", instructions: "x", model: "anthropic:claude-test", providerDefaults: false } as never);
    expect(Object.hasOwn(made.spec, "providerDefaults")).toBe(false);
    expect((made as { providerDefaults?: unknown }).providerDefaults).toBe(false);
  });

  it("createProviderFromModel takes providerDefaults: false, and refuses true", () => {
    expect(() => createProviderFromModel("anthropic:claude-test", { apiKey: KEY, providerDefaults: false } as never)).not.toThrow();
    expect(() => createProviderFromModel("anthropic:claude-test", { apiKey: KEY, providerDefaults: true } as never)).toThrow(TypeError);
  });
});

async function appliedDefaults(provider: ModelProvider, model: string, runOptions: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  const trace = new InMemoryTraceSink();
  await runAgent({ name: "Walker", instructions: "Answer briefly.", model, tools: [weather] }, "Weather?", { providers: [provider], trace, autoTracing: false, ...runOptions } as never);
  const event = trace.events.find((item: TraceEvent) => item.kind === "model.requested");
  return event!.data.appliedDefaults as Record<string, unknown>;
}

describe("appliedDefaults.optOut and effort", () => {
  it("a model-string Anthropic provider: each applied default is turned off through providerDefaults", async () => {
    const provider = createProviderFromModel("anthropic:claude-test", { apiKey: KEY, fetch: recorder(() => anthropicSse()).fetchImpl, retry: false, env: {} });
    const applied = await appliedDefaults(provider, "anthropic:claude-test");
    expect(applied.optOut).toEqual({
      serverTools: "providerDefaults: { serverTools: false }, or OMEGA_ANTHROPIC_SERVER_TOOLS=off",
      promptCacheTtl: "providerDefaults: { promptCacheTtl: false }",
      contextManagement: "providerDefaults: { contextManagement: false }"
    });
  });

  it("a hand-built AnthropicMessagesProvider: the hint names the constructor option", async () => {
    const provider = new AnthropicMessagesProvider({ id: "anthropic:claude-test", model: "claude-test", authMode: "apiKey", token: () => KEY, fetch: recorder(() => anthropicSse()).fetchImpl });
    const applied = await appliedDefaults(provider, "anthropic:claude-test");
    expect(applied.optOut).toEqual({
      serverTools: "serverTools: false, or OMEGA_ANTHROPIC_SERVER_TOOLS=off",
      promptCacheTtl: "promptCacheTtl: false",
      contextManagement: "contextManagement: false"
    });
  });

  it("a model-string OpenAI reasoning model: the summary through providerDefaults, and the effort is recorded", async () => {
    const provider = createProviderFromModel("openai:o4-mini", { apiKey: KEY, fetch: recorder(() => openaiSse()).fetchImpl, retry: false, env: {} });
    const applied = await appliedDefaults(provider, "openai:o4-mini", { run: { modelSettings: { reasoningEffort: "low" } } });
    expect(applied.optOut).toEqual({ reasoningSummary: "providerDefaults: { reasoningSummary: false }" });
    expect(applied.effort).toBe("low");
  });

  it("structuredResponsesModel: the hint names its own options, and the provider's effort is recorded", async () => {
    const provider = structuredResponsesModel({ id: "reasoner", model: "o4-mini", baseUrl: "https://api.openai.com/v1", apiKey: KEY, reasoningEffort: "medium", fetch: recorder(() => openaiSse()).fetchImpl } as never);
    const applied = await appliedDefaults(provider, "reasoner");
    expect(applied.optOut).toEqual({ reasoningSummary: "reasoningSummary: false" });
    expect(applied.effort).toBe("medium");
  });

  it("an Anthropic request with a thinking effort records it", async () => {
    const provider = createProviderFromModel("anthropic:claude-test", { apiKey: KEY, fetch: recorder(() => anthropicSse()).fetchImpl, retry: false, env: {} });
    const applied = await appliedDefaults(provider, "anthropic:claude-test", { run: { modelSettings: { reasoningEffort: "high" } } });
    expect(applied.effort).toBe("high");
  });

  it("a default turned off has no optOut entry", async () => {
    const provider = createProviderFromModel("anthropic:claude-test", { apiKey: KEY, fetch: recorder(() => anthropicSse()).fetchImpl, retry: false, env: {}, providerDefaults: { serverTools: false } });
    const applied = await appliedDefaults(provider, "anthropic:claude-test");
    expect(Object.keys(applied.optOut as object)).toEqual(["promptCacheTtl", "contextManagement"]);
    expect(applied.optedOut).toEqual(["serverTools"]);
    expect(Object.hasOwn(applied, "effort")).toBe(false);
  });
});
