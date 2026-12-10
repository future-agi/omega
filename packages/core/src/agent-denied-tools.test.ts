import { describe, expect, it } from "vitest";
import { AnthropicMessagesProvider, effectiveAgentTools, parseAgentSpec, validateAgentSpec, type ModelRequest } from "./index.js";
import { agent, tool } from "./framework.js";
import { OmegaRuntime } from "./runtime.js";
import { ToolRegistry } from "./tools.js";
import { ProviderRegistry } from "./models.js";
import { scriptedModel } from "./testing/scripted-model.js";
import type { AgentSpec } from "./types.js";

// `AgentSpec.deniedTools` names tools an agent is never offered and cannot call; deny wins over `tools` and `toolAccess: "all"`.

const ANTHROPIC_BODY = { id: "msg", type: "message", role: "assistant", model: "claude-test", content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } };
const call = (id: string, name: string) => ({ id, name, arguments: {} as never });
const spec = (model: string, extra: Partial<AgentSpec> = {}): AgentSpec => ({ id: "a", name: "a", instructions: "x", model, ...extra });
const offered = (model: ReturnType<typeof scriptedModel>, i = 0) => (model.requests[i]!.tools ?? []).map((t) => t.name);
function counter(name: string) {
  const ran: string[] = [];
  return { ran, def: tool({ name, description: `tool ${name}`, inputSchema: {}, execute: () => { ran.push(name); return { ok: name }; } }) };
}

async function anthropicBody(agentFields: Record<string, unknown>, options: Record<string, unknown> = {}): Promise<any> {
  const sent: any[] = [];
  const fetchImpl = (async (_url: string, init: RequestInit) => { sent.push(JSON.parse(String(init.body))); return Response.json(ANTHROPIC_BODY); }) as unknown as typeof fetch;
  const provider = new AnthropicMessagesProvider({ id: "p", model: "claude-test", authMode: "apiKey", token: () => "k", fetch: fetchImpl, ...options } as never);
  await provider.generate({
    agent: { id: "tester", instructions: "test", ...agentFields },
    messages: [{ role: "user", content: "go" }],
    tools: [{ name: "read_file", description: "Read.", inputSchema: { type: "object", properties: {} } }], modalities: ["text"]
  } as unknown as ModelRequest);
  return sent[0];
}
const serverNames = (body: any): string[] => (body.tools ?? []).map((t: any) => t.name).filter((name: string) => name !== "read_file");

describe("deniedTools on provider server tools", () => {
  it("web_fetch denied: no web_fetch in the Anthropic request, web_search stays", async () => {
    expect(serverNames(await anthropicBody({ deniedTools: ["web_fetch"] }))).toEqual(["web_search"]);
  });
  it("web_search denied leaves web_fetch; both denied leaves none; unset sends both", async () => {
    expect(serverNames(await anthropicBody({ deniedTools: ["web_search"] }))).toEqual(["web_fetch"]);
    expect(serverNames(await anthropicBody({ deniedTools: ["web_search", "web_fetch"] }))).toEqual([]);
    expect(serverNames(await anthropicBody({}))).toEqual(["web_search", "web_fetch"]);
  });
  it("deny beats toolAccess: \"all\" and a tools list that does not remove server tools", async () => {
    expect(serverNames(await anthropicBody({ toolAccess: "all", deniedTools: ["web_fetch"] }))).toEqual(["web_search"]);
    expect(serverNames(await anthropicBody({ tools: ["read_file"], deniedTools: ["web_search"] }))).toEqual(["web_fetch"]);
    expect(serverNames(await anthropicBody({ tools: ["read_file"] }))).toEqual(["web_search", "web_fetch"]);
    expect(serverNames(await anthropicBody({ tools: [] }))).toEqual([]);
  });
  it("applies to server tools the caller set on the provider", async () => {
    const body = await anthropicBody({ deniedTools: ["web_fetch"] }, { serverTools: { webSearch: {}, webFetch: {} } });
    expect(serverNames(body)).toEqual(["web_search"]);
  });
});

describe("deniedTools on registered tools", () => {
  it("deny of a function tool removes it and refuses a call to it", async () => {
    const a = counter("alpha");
    const b = counter("beta");
    const model = scriptedModel({ turns: [{ toolCalls: [call("c1", "alpha")] }, "done"] });
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(model), tools: new ToolRegistry().register(a.def).register(b.def) });
    const out = await runtime.run(spec(model.id, { tools: ["alpha", "beta"], deniedTools: ["alpha"] }), { input: "go" });
    expect(offered(model)).toEqual(["beta"]);
    expect(a.ran).toEqual([]);
    expect(out.toolResults[0]!.ok).toBe(false);
  });
  it("deny beats toolAccess: \"all\"", async () => {
    const a = counter("alpha");
    const b = counter("beta");
    const model = scriptedModel({ turns: [{ toolCalls: [call("c1", "beta")] }, "done"] });
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(model), tools: new ToolRegistry().register(a.def).register(b.def) });
    const out = await runtime.run(spec(model.id, { toolAccess: "all", deniedTools: ["beta"] }), { input: "go" });
    expect(offered(model)).toEqual(["alpha"]);
    expect(b.ran).toEqual([]);
    expect(out.toolResults[0]!.ok).toBe(false);
  });
  it("an unknown name is refused when the run starts", async () => {
    const model = scriptedModel({ turns: ["ok"] });
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(model), tools: new ToolRegistry().register(counter("alpha").def) });
    await expect(runtime.run(spec(model.id, { deniedTools: ["alpah"] }), { input: "go" })).rejects.toThrow(/unknown tool "alpah"/);
  });
  it("a server tool name is known without a registered tool", async () => {
    const model = scriptedModel({ turns: ["ok"] });
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(model), tools: new ToolRegistry() });
    await expect(runtime.run(spec(model.id, { deniedTools: ["web_search", "web_fetch"] }), { input: "go" })).resolves.toBeDefined();
  });
});

describe("deniedTools in the spec", () => {
  it("validateAgentSpec refuses a value that is not a list of non-empty names, and accepts a list", () => {
    const base = { id: "a", name: "a", instructions: "x", model: "echo", tools: [] };
    expect(validateAgentSpec({ ...base, deniedTools: ["web_fetch"] }).ok).toBe(true);
    expect(validateAgentSpec({ ...base, deniedTools: "web_fetch" }).issues.map((i) => i.path)).toContain("$.deniedTools");
    expect(validateAgentSpec({ ...base, deniedTools: [""] }).ok).toBe(false);
    expect(validateAgentSpec({ ...base, deniedTools: ["web_fetch"] }).warnings ?? []).toEqual([]);
    expect(parseAgentSpec({ ...base, deniedTools: ["web_fetch"] }).deniedTools).toEqual(["web_fetch"]);
  });
  it("agent() keeps deniedTools next to tools and toolAccess", () => {
    expect(agent({ name: "x", instructions: "x", tools: [tool({ name: "t", description: "t", inputSchema: {}, execute: () => 1 })], deniedTools: ["web_fetch"] }).spec.deniedTools).toEqual(["web_fetch"]);
    expect(agent({ name: "x", instructions: "x", toolAccess: "all", deniedTools: ["web_fetch"] }).spec).toMatchObject({ toolAccess: "all", deniedTools: ["web_fetch"] });
  });
});

describe("effectiveAgentTools", () => {
  it("lists the function and server tools, minus the denied ones", () => {
    expect(effectiveAgentTools(spec("m"), ["a", "b"])).toEqual({ tools: ["a", "b"], serverTools: ["web_search", "web_fetch"] });
    expect(effectiveAgentTools(spec("m", { deniedTools: ["web_fetch", "a"] }), ["a", "b"])).toEqual({ tools: ["b"], serverTools: ["web_search"] });
    expect(effectiveAgentTools(spec("m", { tools: ["a"] }), ["a", "b"])).toEqual({ tools: ["a"], serverTools: ["web_search", "web_fetch"] });
    expect(effectiveAgentTools(spec("m", { tools: [] }), ["a", "b"])).toEqual({ tools: [], serverTools: [] });
    expect(effectiveAgentTools(spec("m", { toolAccess: "all", deniedTools: ["b"] }), ["a", "b"])).toEqual({ tools: ["a"], serverTools: ["web_search", "web_fetch"] });
  });
});
