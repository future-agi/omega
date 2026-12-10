import { describe, expect, it } from "vitest";
import { AnthropicMessagesProvider, ChatCompletionsCompatibleProvider, StructuredResponsesProvider, createOmega, type ModelRequest } from "./index.js";
import { agent, agentStep, defineWorkflow, inputStep, outputStep, tool } from "./framework.js";
import { createCohereChatProvider } from "./cohere-chat.js";
import { createBedrockProvider } from "./bedrock-provider.js";
import { createVertexAnthropicProvider } from "./vertex-anthropic-chat.js";
import { createVertexGeminiStreamingProvider } from "./vertex-gemini-stream.js";
import { OmegaRuntime } from "./runtime.js";
import { ProviderRegistry } from "./models.js";
import { ToolRegistry } from "./tools.js";
import { scriptedModel } from "./testing/scripted-model.js";
import type { AgentSpec } from "./types.js";

// A deny the agent sets holds on every provider: the provider's own search is left out of the request, or the run is
// refused before any provider call when the model searches on every request.

const OPENROUTER = "https://openrouter.ai/api/v1";
const CHAT_BODY = { id: "c", object: "chat.completion", model: "m", choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } };
const RESPONSES_BODY = { id: "r", object: "response", status: "completed", model: "m", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] }], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } };
const ANTHROPIC_BODY = { id: "msg", type: "message", role: "assistant", model: "claude-test", content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } };

const request = (deny: readonly string[] | undefined, extra: Record<string, unknown> = {}): ModelRequest => ({
  agent: { id: "tester", name: "tester", instructions: "x", model: "m", ...(deny === undefined ? {} : { deniedTools: deny }) },
  messages: [{ role: "user", content: "go" }],
  tools: [],
  modalities: ["text"],
  ...extra
} as unknown as ModelRequest);

function recorder(reply: unknown) {
  const sent: Array<{ url: string; body: any }> = [];
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    sent.push({ url: String(url), body: JSON.parse(String(init?.body)) });
    return Response.json(reply);
  }) as unknown as typeof fetch;
  return { sent, fetch: fetchImpl };
}

function chat(model: string, baseUrl: string, extra: Record<string, unknown> = {}) {
  const wire = recorder(CHAT_BODY);
  return { wire, provider: new ChatCompletionsCompatibleProvider({ id: "p", model, baseUrl, apiKey: "k", fetch: wire.fetch, ...extra } as never) };
}

const REFUSED = { code: "OMEGA_DENIED_TOOL_UNAVAILABLE", tool: "web_search", agentId: "tester" };

describe("DeniedToolUnavailableError", () => {
  it("is exported from the package root", async () => {
    const index: any = await import("./index.js");
    const error = new index.DeniedToolUnavailableError("a", "web_search", "p", "online_model");
    expect(error).toBeInstanceOf(Error);
    expect(error).toMatchObject({ code: "OMEGA_DENIED_TOOL_UNAVAILABLE", agentId: "a", tool: "web_search", provider: "p", reason: "online_model" });
  });
});

describe("OpenRouter", () => {
  it("disables the web plugin for the request and keeps the caller's plugins", async () => {
    const { wire, provider } = chat("openai/gpt-5.2", OPENROUTER, { openRouter: { plugins: [{ id: "response-healing" }] } });
    await provider.generate(request(["web_search"]));
    expect(wire.sent[0]!.body.plugins).toEqual([{ id: "response-healing" }, { id: "web", enabled: false }]);
  });
  it("disables the web plugin when the caller sets no plugins", async () => {
    const { wire, provider } = chat("openai/gpt-5.2", OPENROUTER);
    await provider.generate(request(["web_search"]));
    expect(wire.sent[0]!.body.plugins).toEqual([{ id: "web", enabled: false }]);
  });
  it("leaves out the openRouter.webSearch tool", async () => {
    const { wire, provider } = chat("openai/gpt-5.2", OPENROUTER, { openRouter: { webSearch: { engine: "exa" } } });
    await provider.generate(request(["web_search"]));
    expect(JSON.stringify(wire.sent[0]!.body.tools ?? [])).not.toContain("web_search");
    const open = chat("openai/gpt-5.2", OPENROUTER, { openRouter: { webSearch: { engine: "exa" } } });
    await open.provider.generate(request(undefined));
    expect(open.wire.sent[0]!.body.tools).toEqual([{ type: "openrouter:web_search", parameters: { engine: "exa" } }]);
  });
  it("still refuses a caller-supplied web plugin", async () => {
    const { wire, provider } = chat("openai/gpt-5.2", OPENROUTER, { openRouter: { plugins: [{ id: "web", enabled: false }] } });
    await expect(provider.generate(request(["web_search"]))).rejects.toThrow(/unsupported id/);
    expect(wire.sent).toHaveLength(0);
  });
  it("sends no plugins without a deny, or with only web_fetch denied", async () => {
    for (const deny of [undefined, ["web_fetch"], []] as const) {
      const { wire, provider } = chat("openai/gpt-5.2", OPENROUTER);
      await provider.generate(request(deny as never));
      expect(wire.sent[0]!.body).not.toHaveProperty("plugins");
    }
  });
  it("refuses an :online model before any fetch", async () => {
    for (const model of ["openai/gpt-5.2:online", "openai/gpt-oss-20b:free:online"]) {
      const { wire, provider } = chat(model, OPENROUTER);
      await expect(provider.generate(request(["web_search"]))).rejects.toMatchObject({ ...REFUSED, reason: "online_model" });
      await expect(provider.stream!(request(["web_search"])).next()).rejects.toMatchObject({ ...REFUSED, reason: "online_model" });
      expect(wire.sent).toHaveLength(0);
    }
  });
  it("sends an :online model unchanged without a deny", async () => {
    const { wire, provider } = chat("openai/gpt-5.2:online", OPENROUTER);
    await provider.generate(request(undefined));
    expect(wire.sent[0]!.body).toMatchObject({ model: "openai/gpt-5.2:online" });
    expect(wire.sent[0]!.body).not.toHaveProperty("plugins");
  });
  it("sends no web plugin to another host", async () => {
    const { wire, provider } = chat("gpt-5.2", "https://fixture.invalid/v1");
    await provider.generate(request(["web_search"]));
    expect(wire.sent[0]!.body).not.toHaveProperty("plugins");
  });
});

describe("models that search on every request", () => {
  const cases: Array<[string, string, string]> = [
    ["Perplexity sonar, direct", "sonar-pro", "https://api.perplexity.ai"],
    ["Perplexity sonar via OpenRouter", "perplexity/sonar-reasoning", OPENROUTER],
    ["Perplexity sonar behind another Chat Completions host", "sonar", "https://fixture.invalid/v1"],
    ["an older Perplexity online id", "perplexity/llama-3.1-sonar-large-128k-online", OPENROUTER],
    ["OpenAI search-preview chat model", "gpt-4o-search-preview", "https://api.openai.com/v1"],
    ["OpenAI search-api chat model", "openai/gpt-5-search-api", OPENROUTER],
    ["any model on the Perplexity API", "some-model", "https://api.perplexity.ai/"]
  ];
  for (const [label, model, baseUrl] of cases) {
    it(`refuses ${label} when web_search is denied, before any fetch`, async () => {
      const { wire, provider } = chat(model, baseUrl);
      await expect(provider.generate(request(["web_search"]))).rejects.toMatchObject({ ...REFUSED, reason: "provider_always_searches", provider: "p" });
      await expect(provider.stream!(request(["web_search"])).next()).rejects.toMatchObject(REFUSED);
      expect(wire.sent).toHaveLength(0);
    });
    it(`sends ${label} as before without a deny, or with only web_fetch denied`, async () => {
      for (const deny of [undefined, ["web_fetch"]] as const) {
        const { wire, provider } = chat(model, baseUrl);
        await provider.generate(request(deny as never));
        expect(wire.sent).toHaveLength(1);
        expect(wire.sent[0]!.body.model).toBe(model);
      }
    });
  }
  it("does not refuse a model whose id only contains the word search", async () => {
    const { wire, provider } = chat("vendor/searchlight-1", "https://fixture.invalid/v1");
    await provider.generate(request(["web_search"]));
    expect(wire.sent).toHaveLength(1);
  });
  it("refuses a Responses search model, and a Responses route sends none of its own search", async () => {
    const wire = recorder(RESPONSES_BODY);
    const provider = new StructuredResponsesProvider({ id: "p", model: "gpt-4o-search-preview", baseUrl: "https://fixture.invalid/v1", apiKey: "k", fetch: wire.fetch } as never);
    await expect(provider.generate(request(["web_search"]))).rejects.toMatchObject({ ...REFUSED, reason: "provider_always_searches" });
    expect(wire.sent).toHaveLength(0);
    const plain = recorder(RESPONSES_BODY);
    const hosted = new StructuredResponsesProvider({ id: "p", model: "gpt-5", baseUrl: "https://fixture.invalid/v1", apiKey: "k", fetch: plain.fetch, hostedTools: { webSearch: {} } } as never);
    await hosted.generate(request(["web_search"]));
    expect(JSON.stringify(plain.sent[0]!.body.tools ?? [])).not.toContain("web_search");
  });
});

describe("adapters with no search of their own", () => {
  const NONE = /web_search|web_fetch|google_search|googleSearch|url_context|urlContext|search_parameters|web_search_options|connectors|grounding/i;

  it("Chat Completions (OpenAI, Gemini, xAI hosts): a deny leaves the request unchanged", async () => {
    for (const [model, baseUrl] of [["gpt-5", "https://api.openai.com/v1"], ["gemini-3-flash", "https://generativelanguage.googleapis.com/v1beta/openai"], ["grok-4", "https://api.x.ai/v1"]] as const) {
      const denied = chat(model, baseUrl), open = chat(model, baseUrl);
      await denied.provider.generate(request(["web_search", "web_fetch"]));
      await open.provider.generate(request(undefined));
      expect(denied.wire.sent[0]!.body).toEqual(open.wire.sent[0]!.body);
      expect(JSON.stringify(denied.wire.sent[0]!.body)).not.toMatch(NONE);
    }
  });
  it("Cohere", async () => {
    const bodies: string[] = [];
    for (const deny of [["web_search", "web_fetch"], undefined] as const) {
      const sent: string[] = [];
      const fetchImpl = (async (_u: string, init?: RequestInit) => { sent.push(String(init?.body)); return Response.json({ id: "c", finish_reason: "COMPLETE", message: { role: "assistant", content: [{ type: "text", text: "ok" }] }, usage: { tokens: { input_tokens: 1, output_tokens: 1 } } }); }) as unknown as typeof fetch;
      await createCohereChatProvider({ model: "command-a-03-2025", apiKey: "k", fetch: fetchImpl }).generate(request(deny as never));
      bodies.push(sent[0]!);
    }
    expect(bodies[0]).toBe(bodies[1]);
    expect(bodies[0]).not.toMatch(NONE);
  });
  it("Bedrock", async () => {
    const bodies: string[] = [];
    for (const deny of [["web_search", "web_fetch"], undefined] as const) {
      const sent: string[] = [];
      const fetchImpl = (async (_u: string, init?: RequestInit) => { sent.push(String(init?.body)); return Response.json({ output: { message: { role: "assistant", content: [{ text: "ok" }] } }, stopReason: "end_turn", usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } }); }) as unknown as typeof fetch;
      await createBedrockProvider({ model: "anthropic.claude-3-5-sonnet-20241022-v2:0", apiKey: "k", region: "us-east-1", fetch: fetchImpl } as never).generate(request(deny as never));
      bodies.push(sent[0]!);
    }
    expect(bodies[0]).toBe(bodies[1]);
    expect(bodies[0]).not.toMatch(NONE);
  });
  it("Vertex Gemini", async () => {
    const bodies: string[] = [];
    for (const deny of [["web_search", "web_fetch"], undefined] as const) {
      const sent: string[] = [];
      const fetchImpl = (async (_u: string, init?: RequestInit) => {
        sent.push(String(init?.body));
        return new Response(`data: ${JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ text: "ok" }] }, finishReason: "STOP" }] })}\n\n`, { headers: { "content-type": "text/event-stream" } });
      }) as unknown as typeof fetch;
      const provider = createVertexGeminiStreamingProvider({ project: "p", location: "global", model: "gemini-3.5-flash", tokenSource: async () => "t", fetch: fetchImpl } as never);
      for await (const _event of provider.stream!(request(deny as never))) { /* drain */ }
      bodies.push(sent[0]!);
    }
    expect(bodies[0]).toBe(bodies[1]);
    expect(bodies[0]).not.toMatch(NONE);
  });
  it("Vertex Anthropic sends no server tool by default, and leaves out a denied one the caller set", async () => {
    const names = async (deny: readonly string[] | undefined, extra: Record<string, unknown>) => {
      const wire = recorder(ANTHROPIC_BODY);
      const provider = createVertexAnthropicProvider({ project: "p", location: "global", model: "claude-haiku-4-5", tokenSource: async () => "t", fetch: wire.fetch, ...extra } as never);
      await provider.generate(request(deny as never));
      return (wire.sent[0]!.body.tools ?? []).map((t: any) => t.name);
    };
    expect(await names(["web_search", "web_fetch"], {})).toEqual([]);
    const set = { serverTools: { webSearch: {}, webFetch: {} } };
    expect(await names(undefined, set)).toEqual(["web_search", "web_fetch"]);
    expect(await names(["web_fetch"], set)).toEqual(["web_search"]);
    expect(await names(["web_search"], set)).toEqual(["web_fetch"]);
    expect(await names(["web_search", "web_fetch"], set)).toEqual([]);
  });
});

describe("the harness default web search tool", () => {
  it("is removed by a deny of web_search", async () => {
    const search = tool({ name: "web_search", description: "Search.", inputSchema: {}, execute: () => ({ results: [] }) });
    const model = scriptedModel({ turns: ["ok"] });
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(model), tools: new ToolRegistry().register(search) });
    await runtime.run({ id: "a", name: "a", instructions: "x", model: model.id, toolAccess: "all", deniedTools: ["web_search"] } as AgentSpec, { input: "go" });
    expect((model.requests[0]!.tools ?? []).map((t) => t.name)).toEqual([]);
  });
});

describe("a run cannot widen the spec's deny list", () => {
  const spec = (extra: Record<string, unknown> = {}): AgentSpec => ({ id: "a", name: "a", instructions: "x", model: "p", deniedTools: ["web_fetch"], ...extra } as AgentSpec);
  const secret = () => tool({ name: "secret", description: "Secret.", inputSchema: {}, execute: () => ({ ok: true }) });
  async function sentTools(agentSpec: AgentSpec, options: Record<string, unknown>): Promise<string[]> {
    const sent: any[] = [];
    const events: Array<[string, unknown]> = [
      ["message_start", { type: "message_start", message: { id: "m", type: "message", role: "assistant", model: "claude-test", content: [], usage: { input_tokens: 1, output_tokens: 0 } } }],
      ["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }],
      ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } }],
      ["content_block_stop", { type: "content_block_stop", index: 0 }],
      ["message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } }],
      ["message_stop", { type: "message_stop" }]
    ];
    const fetchImpl = (async (_u: string, init?: RequestInit) => {
      sent.push(JSON.parse(String(init?.body)));
      return new Response(events.map(([name, data]) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`).join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
    }) as unknown as typeof fetch;
    const provider = new AnthropicMessagesProvider({ id: "p", model: "claude-test", authMode: "apiKey", token: () => "k", fetch: fetchImpl } as never);
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider), tools: new ToolRegistry().register(secret()) });
    await runtime.run(agentSpec, { input: "go", ...options } as never);
    return (sent[0].tools ?? []).map((t: any) => t.name);
  }
  const RUNS: Array<[string, Record<string, unknown>]> = [
    ["tools naming web_fetch", { tools: ["web_fetch", "secret"] }],
    ["toolAccess all", { toolAccess: "all" }],
    ["strictToolAllowlist false", { strictToolAllowlist: false }],
    ["metadata naming the tool", { metadata: { tools: ["web_fetch"], deniedTools: [], toolAccess: "all" } }],
    ["a model override", { model: "p" }],
    ["agents holding a copy without the deny", { agents: [spec({ deniedTools: undefined })] }],
    ["an empty deniedTools", { deniedTools: [] }]
  ];
  for (const [label, options] of RUNS) {
    it(`keeps web_fetch out of the request: ${label}`, async () => {
      expect(await sentTools(spec(), options)).not.toContain("web_fetch");
    });
  }
  it("control: the request carries web_fetch when the spec denies nothing", async () => {
    expect(await sentTools(spec({ deniedTools: undefined }), {})).toContain("web_fetch");
    expect(await sentTools(spec({ deniedTools: undefined }), { model: "p" })).toContain("web_fetch");
  });
  it("keeps the deny when the spec holds it as a non-enumerable field and the run overrides the model", async () => {
    const hidden = spec();
    Object.defineProperty(hidden, "deniedTools", { value: ["web_fetch"], enumerable: false });
    expect(await sentTools(hidden, { model: "p" })).not.toContain("web_fetch");
  });
  it("keeps the deny when the spec uses the tools: \"all\" shorthand", async () => {
    expect(await sentTools(spec({ tools: "all" }), {})).not.toContain("web_fetch");
  });
  it("refuses a call to a denied function tool whatever the run options say", async () => {
    const model = scriptedModel({ turns: [{ toolCalls: [{ id: "c1", name: "secret", arguments: {} as never }] }, "done"] });
    const ran: string[] = [];
    const guarded = tool({ name: "secret", description: "Secret.", inputSchema: {}, execute: () => { ran.push("secret"); return { ok: true }; } });
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(model), tools: new ToolRegistry().register(guarded) });
    const out = await runtime.run({ id: "a", name: "a", instructions: "x", model: model.id, deniedTools: ["secret"] } as AgentSpec,
      { input: "go", toolAccess: "all", tools: ["secret"], strictToolAllowlist: false } as never);
    expect(ran).toEqual([]);
    expect(out.toolResults[0]!.ok).toBe(false);
  });
  it("keeps the deny in a workflow agent step whose hook returns widening options", async () => {
    const model = scriptedModel({ id: "wf-deny-model", turns: ["ok"] });
    const helper = agent({ id: "helper", name: "Helper", model: model.id, instructions: "Help.", memory: false, toolAccess: "all", deniedTools: ["secret"] });
    const workflow = defineWorkflow({ id: "deny", name: "Deny", steps: [inputStep("input"), agentStep("helper", helper), outputStep("final")] });
    const app = createOmega({ providers: [model], tools: [secret()] } as never);
    const hooks = { agentRunOptions: () => ({ toolAccess: "all", tools: ["secret"], deniedTools: [], strictToolAllowlist: false, agents: [] }) };
    const run = await app.runWorkflow(workflow, "go", { stepHooks: hooks as never });
    expect(run.status).toBe("succeeded");
    expect((model.requests[0]!.tools ?? []).map((t) => t.name)).not.toContain("secret");
  });
});
