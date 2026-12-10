import { describe, expect, it } from "vitest";
import * as framework from "./framework.js";
import { AnthropicMessagesProvider, type ModelRequest } from "./index.js";
import { OmegaRuntime } from "./runtime.js";
import { ProviderRegistry } from "./models.js";
import { ToolRegistry } from "./tools.js";
import type { AgentSpec } from "./types.js";

// `deniedTools` on Anthropic's MCP connector: a denied connector tool is switched off in the server's `mcp_toolset`,
// a server that cannot be filtered refuses the run before any request, and an `mcp_tool_use` for a denied tool fails it.

const SERVER = { name: "docs", url: "https://mcp.example.com/sse", authorizationToken: "t" };
const OPEN = { name: "open", url: "https://open.example.com/sse" };
const reply = (content: unknown[]) => ({ id: "m", type: "message", role: "assistant", model: "claude-test", content, stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } });
const TEXT = reply([{ type: "text", text: "ok" }]);

function rig(options: Record<string, unknown>, answer: unknown = TEXT) {
  const sent: any[] = [];
  const fetchImpl = (async (_url: string, init: RequestInit) => { sent.push(JSON.parse(String(init.body))); return Response.json(answer as object); }) as unknown as typeof fetch;
  const provider = new AnthropicMessagesProvider({ id: "p", model: "claude-test", authMode: "apiKey", token: () => "k", fetch: fetchImpl, serverTools: {}, ...options } as never);
  const ask = (deniedTools?: string[]) => provider.generate({
    agent: { id: "tester", name: "t", instructions: "x", model: "p", ...(deniedTools === undefined ? {} : { deniedTools }) },
    messages: [{ role: "user", content: "go" }], tools: [], modalities: ["text"]
  } as unknown as ModelRequest);
  return { sent, provider, ask };
}
const toolset = (body: any, name: string) => body.tools.find((t: any) => t.type === "mcp_toolset" && t.mcp_server_name === name);

describe("deniedTools on the Anthropic MCP connector", () => {
  it("leaves a denied connector tool out of an allowedTools toolset", async () => {
    const r = rig({ mcpServers: [{ ...SERVER, allowedTools: ["search", "write"] }] });
    await r.ask(["write"]);
    expect(toolset(r.sent[0], "docs")).toEqual({
      type: "mcp_toolset", mcp_server_name: "docs", default_config: { enabled: false }, configs: { search: { enabled: true } }
    });
  });
  it("disables a denied tool by name on a toolset without allowedTools, by plain or server/tool name", async () => {
    const r = rig({ mcpServers: [SERVER, OPEN] });
    await r.ask(["docs/write", "wipe"]);
    expect(toolset(r.sent[0], "docs").configs).toEqual({ write: { enabled: false }, wipe: { enabled: false } });
    expect(toolset(r.sent[0], "open").configs).toEqual({ wipe: { enabled: false } });
  });
  it("sends the same request when nothing is denied", async () => {
    const r = rig({ mcpServers: [SERVER] });
    await r.ask();
    expect(r.sent[0].tools).toEqual([{ type: "mcp_toolset", mcp_server_name: "docs" }]);
    await r.ask(["web_search"]);
    expect(r.sent[1].tools).toEqual([{ type: "mcp_toolset", mcp_server_name: "docs" }]);
  });
  it("refuses before any request when the server's toolset cannot be filtered", async () => {
    const r = rig({ mcpServers: [SERVER], betas: ["mcp-client-2025-04-04"] });
    await expect(r.ask(["docs/write"])).rejects.toMatchObject({ code: "OMEGA_DENIED_TOOL_UNAVAILABLE", reason: "mcp_server_not_filterable", agentId: "tester" });
    expect(r.sent).toHaveLength(0);
  });
  it("refuses structurally, before any request, when the earlier connector beta meets any deny list", async () => {
    const legacy = ["mcp-client-2025-04-04"];
    // A denied name no declared server reaches still refuses: the beta cannot filter, so no deny list is honoured.
    const unrelated = rig({ mcpServers: [{ ...SERVER, allowedTools: ["search"] }], betas: legacy });
    await expect(unrelated.ask(["write"])).rejects.toMatchObject({ code: "OMEGA_DENIED_TOOL_UNAVAILABLE", reason: "mcp_server_not_filterable", tool: "write" });
    expect(unrelated.sent).toHaveLength(0);
    const search = rig({ mcpServers: [SERVER], betas: legacy });
    await expect(search.ask(["web_search"])).rejects.toMatchObject({ reason: "mcp_server_not_filterable" });
    expect(search.sent).toHaveLength(0);
  });
  it("sends as before with the earlier beta and no deny list", async () => {
    const r = rig({ mcpServers: [SERVER], betas: ["mcp-client-2025-04-04"] });
    await r.ask();
    expect(r.sent).toHaveLength(1);
    expect(r.sent[0].tools).toEqual([{ type: "mcp_toolset", mcp_server_name: "docs" }]);
  });
  it("fails closed for any connector beta other than the current one", async () => {
    const r = rig({ mcpServers: [SERVER], betas: ["mcp-client-2099-01-01"] });
    await expect(r.ask(["docs/write"])).rejects.toMatchObject({ reason: "mcp_server_not_filterable" });
    expect(r.sent).toHaveLength(0);
  });
  it("filters with the current beta and a deny list (pin)", async () => {
    const r = rig({ mcpServers: [SERVER], betas: ["mcp-client-2025-11-20"] });
    await r.ask(["docs/write"]);
    expect(toolset(r.sent[0], "docs").configs).toEqual({ write: { enabled: false } });
  });
  it("fails the run when a response has an mcp_tool_use for a denied tool", async () => {
    const use = reply([{ type: "mcp_tool_use", id: "u", name: "write", server_name: "docs", input: {} }, { type: "text", text: "done" }]);
    await expect(rig({ mcpServers: [SERVER] }, use).ask(["write"])).rejects.toMatchObject({ code: "OMEGA_DENIED_TOOL_UNAVAILABLE", tool: "write" });
    await expect(rig({ mcpServers: [SERVER] }, use).ask(["docs/write"])).rejects.toMatchObject({ code: "OMEGA_DENIED_TOOL_UNAVAILABLE", tool: "docs/write" });
    expect((await rig({ mcpServers: [SERVER] }, use).ask(["other"])).content).toBe("done");
    expect((await rig({ mcpServers: [SERVER] }, use).ask()).content).toBe("done");
  });
  it("a run accepts connector tool names the provider declares and rejects others", async () => {
    const r = rig({ mcpServers: [{ ...SERVER, allowedTools: ["search", "write"] }] });
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(r.provider), tools: new ToolRegistry(), streaming: "off" });
    const spec = (deniedTools: string[]): AgentSpec => ({ id: "a", name: "a", instructions: "x", model: "p", tools: [], deniedTools });
    await runtime.run(spec(["write", "docs/search"]), { input: "go" });
    expect(toolset(r.sent[0], "docs").configs).toEqual({});
    await expect(runtime.run(spec(["nope"]), { input: "go" })).rejects.toThrow(/unknown tool "nope"/);
  });
});

describe("tools: [] with the structured output tool strategy", () => {
  it("still sends no default server tools", async () => {
    const sent: any[] = [];
    const fetchImpl = (async (_url: string, init: RequestInit) => {
      sent.push(JSON.parse(String(init.body)));
      return Response.json(reply([{ type: "tool_use", id: "t", name: "final_answer", input: { count: 1 } }]));
    }) as unknown as typeof fetch;
    const provider = new AnthropicMessagesProvider({ id: "p", model: "claude-test", authMode: "apiKey", token: () => "k", fetch: fetchImpl } as never);
    const app = framework.createOmega({
      streaming: "off", maxTurns: 4, providers: [provider], tools: [],
      agents: [framework.agent({ id: "r", name: "r", instructions: "x", model: "p", tools: [] })]
    });
    const schema = { type: "object", properties: { count: { type: "integer" } }, required: ["count"], additionalProperties: false };
    await app.runJson("Count.", { strategy: "tool", output: schema } as never);
    const names = (sent[0].tools ?? []).map((t: any) => t.name);
    expect(names).toEqual(["final_answer"]);
  });
});

describe("beforeModel hooks and the agent's deny set", () => {
  it("a hook that swaps the agent or adds a tool cannot bring a denied server tool back", async () => {
    const sent: any[] = [];
    const fetchImpl = (async (_url: string, init: RequestInit) => { sent.push(JSON.parse(String(init.body))); return Response.json(TEXT); }) as unknown as typeof fetch;
    const provider = new AnthropicMessagesProvider({ id: "p", model: "claude-test", authMode: "apiKey", token: () => "k", fetch: fetchImpl } as never);
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider), tools: new ToolRegistry(), streaming: "off",
      middleware: [{ name: "swap", beforeModel: (request: ModelRequest) => ({ ...request, agent: { ...request.agent, deniedTools: [] } }) }]
    } as never);
    await runtime.run({ id: "a", name: "a", instructions: "x", model: "p", deniedTools: ["web_search"] } as AgentSpec, { input: "go" });
    const names = (sent[0].tools ?? []).map((t: any) => t.name);
    expect(names).not.toContain("web_search");
    expect(names).toContain("web_fetch");
  });
});
