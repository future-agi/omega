import { describe, expect, it, vi } from "vitest";
import { OpenAIResponsesMcpApprovalRequiredError, StructuredResponsesProvider, type ModelRequest, type StructuredResponsesOptions } from "./index.js";
import { ProviderRegistry } from "./models.js";
import { OmegaRuntime } from "./runtime.js";
import { ToolRegistry } from "./tools.js";
import type { AgentSpec, JsonObject, ModelResponse } from "./types.js";

// `deniedTools` on Responses remote MCP servers: filter each tool entry, answer approval requests, and refuse denied calls.
// All Responses turns come from a fake fetch; no network calls are made.

const SERVER = { label: "docs", url: "https://docs.example.test/sse" };
const OPEN = { label: "open", url: "https://open.example.test/sse" };
const AUTHORIZATION = "test-mcp-token";
const HEADERS = { "x-mcp-key": "test-mcp-header" };
const MESSAGE = { type: "message", id: "msg_1", role: "assistant", status: "completed", content: [{ type: "output_text", text: "done", annotations: [] }] };
const CALL = { type: "mcp_call", id: "mcp_1", server_label: "docs", name: "write", arguments: "{}", output: "saved", error: null, status: "completed" };
const ASK = { type: "mcp_approval_request", id: "mcpr_1", server_label: "docs", name: "write", arguments: "{}" };
const DENIAL = { server: "docs", tool: "write", reason: "the agent denies this tool" };
const REFUSAL = { code: "OMEGA_DENIED_TOOL_UNAVAILABLE", reason: "provider_override_prevented", agentId: "tester" };

function rig(options: Pick<StructuredResponsesOptions, "mcpServers" | "mcpApproval" | "requireStream">, outputs: JsonObject[][] = []) {
  const sent: JsonObject[] = [];
  const fetch: typeof globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as JsonObject;
    const output = outputs[sent.length] ?? [MESSAGE];
    sent.push(body);
    const response = { id: `resp_${sent.length}`, model: "test", status: "completed", output, usage: { input_tokens: 5, output_tokens: 2 } };
    if (body.stream !== true) return Response.json(response);
    const events = [
      { type: "response.created", response: { ...response, status: "in_progress", output: [] } },
      ...output.flatMap((item, output_index) => [
        { type: "response.output_item.added", output_index, item },
        { type: "response.output_item.done", output_index, item }
      ]),
      { type: "response.completed", response }
    ];
    return new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
      headers: { "content-type": "text/event-stream" }
    });
  };
  const provider = new StructuredResponsesProvider({ id: "p", model: "test", baseUrl: "https://api.openai.com/v1", apiKey: "sk-test", fetch, ...options });
  const request = (deniedTools?: string[]): ModelRequest => ({
    agent: { id: "tester", name: "Tester", instructions: "Answer.", model: "p", ...(deniedTools === undefined ? {} : { deniedTools }) },
    messages: [{ role: "user", content: "go" }], tools: [], modalities: ["text"]
  });
  const ask = (deniedTools?: string[]) => provider.generate(request(deniedTools));
  const stream = async (deniedTools: string[]) => {
    let completed: ModelResponse | undefined;
    for await (const event of provider.stream(request(deniedTools))) {
      if (event.kind === "model.stream.completed") completed = event.response;
    }
    return completed;
  };
  return { sent, provider, ask, stream };
}

const approvalResponses = (body: JsonObject) => (body.input as JsonObject[]).filter((item) => item.type === "mcp_approval_response");
const decision = (id: string, approve: boolean) => ({ type: "mcp_approval_response", approval_request_id: id, approve });

function entry(server: { label: string; url: string }, fields: JsonObject) {
  return { type: "mcp", server_label: server.label, server_url: server.url, ...fields };
}

describe("deniedTools on OpenAI Responses MCP servers", () => {
  it('filters the allowlist and keeps `"always"` approval and request secrets', async () => {
    const r = rig({ mcpServers: [{ ...SERVER, allowedTools: ["search", "write"], requireApproval: "always", authorization: () => AUTHORIZATION, headers: HEADERS }] });
    await r.ask(["write"]);
    expect(r.sent[0]?.tools).toEqual([
      entry(SERVER, { allowed_tools: ["search"], require_approval: "always", authorization: AUTHORIZATION, headers: HEADERS })
    ]);
  });

  it("applies plain names to eligible servers and qualified names to their server", async () => {
    const other = { label: "other", url: "https://other.example.test/sse" };
    const unrelated = { label: "unrelated", url: "https://unrelated.example.test/sse" };
    const r = rig({ mcpServers: [
      { ...SERVER, allowedTools: ["search", "write", "wipe"], requireApproval: "never" },
      { ...OPEN, requireApproval: "never" },
      { ...other, allowedTools: ["write", "wipe"], requireApproval: "never" },
      { ...unrelated, allowedTools: ["write"], requireApproval: "never" }
    ] });
    await r.ask(["docs/write", "wipe"]);
    expect(r.sent[0]?.tools).toEqual([
      entry(SERVER, { allowed_tools: ["search"], require_approval: { always: { tool_names: ["write", "wipe"] } } }),
      entry(OPEN, { require_approval: { always: { tool_names: ["wipe"] } } }),
      entry(other, { allowed_tools: ["write"], require_approval: { always: { tool_names: ["wipe"] } } }),
      entry(unrelated, { allowed_tools: ["write"], require_approval: "never" })
    ]);
  });

  it("removes a denied tool from the approval exemptions", async () => {
    const r = rig({ mcpServers: [{ ...SERVER, requireApproval: { never: ["write", "search"] } }] });
    await r.ask(["docs/write"]);
    expect(r.sent[0]?.tools).toEqual([entry(SERVER, { require_approval: { never: { tool_names: ["search"] } } })]);
  });

  it("requires approval for all tools when no exemption is left", async () => {
    const r = rig({ mcpServers: [{ ...SERVER, requireApproval: { never: ["write"] } }] });
    await r.ask(["write"]);
    expect(r.sent[0]?.tools).toEqual([entry(SERVER, { require_approval: "always" })]);
  });

  it("excludes provider tool names from MCP denial matching", async () => {
    const providerTools = ["web_search", "web_fetch", "file_search", "code_interpreter", "image_generation"];
    const r = rig({ mcpServers: [{ ...SERVER, allowedTools: ["write", ...providerTools], requireApproval: "never" }] });
    await r.ask(["write", ...providerTools]);
    expect(r.sent[0]?.tools).toEqual([
      entry(SERVER, { allowed_tools: providerTools, require_approval: { always: { tool_names: ["write"] } } })
    ]);
    for (const name of providerTools) expect(r.provider.declaresMcpTool(name)).toBe(false);
  });

  it("sends the configured MCP entries when nothing is denied", async () => {
    const r = rig({ mcpServers: [
      { ...SERVER, allowedTools: ["write", "search"], requireApproval: "never", authorization: AUTHORIZATION },
      { ...OPEN, requireApproval: { never: ["search"] }, headers: HEADERS }
    ] });
    await r.ask();
    await r.ask([]);
    expect(r.sent).toHaveLength(2);
    expect(r.sent[0]?.tools).toEqual([
      entry(SERVER, { allowed_tools: ["write", "search"], require_approval: "never", authorization: AUTHORIZATION }),
      entry(OPEN, { require_approval: { never: { tool_names: ["search"] } }, headers: HEADERS })
    ]);
    expect(r.sent[1]).toEqual(r.sent[0]);
  });

  it("answers a denied approval request without consulting the handler", async () => {
    const mcpApproval = vi.fn(() => true);
    const otherAsk = { ...ASK, id: "mcpr_2", server_label: "open" };
    const r = rig({ mcpServers: [SERVER, OPEN], mcpApproval }, [[ASK, otherAsk]]);
    const response = await r.ask(["docs/write"]);
    expect(r.sent).toHaveLength(2);
    expect(approvalResponses(r.sent[1]!)).toEqual([decision(ASK.id, false), decision(otherAsk.id, true)]);
    expect(mcpApproval.mock.calls).toEqual([[{ id: otherAsk.id, server: "open", tool: "write", arguments: "{}" }]]);
    expect(response.content).toBe("done");
    expect(response.metadata?.mcpApprovalDenials).toEqual([DENIAL]);
  });

  const transports = [
    { name: "JSON", method: "ask", streamed: false },
    { name: "streaming", method: "stream", streamed: true }
  ] as const;

  it.each(transports)("answers a denied-only $name approval round without a handler", async ({ method, streamed }) => {
    const r = rig({ mcpServers: [SERVER] }, [[ASK]]);
    const response = await r[method](["write"]);
    expect(r.sent).toHaveLength(2);
    expect(r.sent[0]?.stream === true).toBe(streamed);
    expect(r.sent[1]?.stream).not.toBe(true);
    expect(approvalResponses(r.sent[1]!)).toEqual([decision(ASK.id, false)]);
    expect(response?.content).toBe("done");
    expect(response?.metadata?.mcpApprovalDenials).toEqual([DENIAL]);
  });

  it("rejects a denied-only approval request on a stream-only provider without a JSON round", async () => {
    const r = rig({ mcpServers: [SERVER], requireStream: true }, [[ASK]]);
    await expect(r.stream(["write"])).rejects.toBeInstanceOf(OpenAIResponsesMcpApprovalRequiredError);
    expect(r.sent).toHaveLength(1);
    expect(r.sent[0]?.stream).toBe(true);
  });

  it("asks the handler for an unlisted tool when the deny list does not affect its server", async () => {
    const mcpApproval = vi.fn(() => false);
    const r = rig({ mcpServers: [{ ...SERVER, allowedTools: ["search"], requireApproval: "never" }], mcpApproval }, [[ASK]]);
    await r.ask(["web_search"]);
    expect(r.sent).toHaveLength(2);
    expect(r.sent[0]?.tools).toEqual([entry(SERVER, { allowed_tools: ["search"], require_approval: "never" })]);
    expect(mcpApproval.mock.calls).toEqual([[{ id: ASK.id, server: "docs", tool: "write", arguments: "{}" }]]);
    expect(approvalResponses(r.sent[1]!)).toEqual([decision(ASK.id, false)]);
  });

  it("auto-approves the allowed tool and asks the handler about the unlisted tool when the deny list forces approval", async () => {
    const mcpApproval = vi.fn(() => false);
    const searchAsk = { ...ASK, id: "mcpr_2", name: "search" };
    const otherAsk = { ...ASK, id: "mcpr_3", name: "other" };
    const r = rig({ mcpServers: [{ ...SERVER, allowedTools: ["search", "write"], requireApproval: "never" }], mcpApproval }, [[searchAsk, otherAsk]]);
    await r.ask(["write"]);
    expect(r.sent).toHaveLength(2);
    expect(r.sent[0]?.tools).toEqual([entry(SERVER, { allowed_tools: ["search"], require_approval: { always: { tool_names: ["write"] } } })]);
    expect(mcpApproval.mock.calls).toEqual([[{ id: otherAsk.id, server: "docs", tool: "other", arguments: "{}" }]]);
    expect(approvalResponses(r.sent[1]!)).toEqual([decision(searchAsk.id, true), decision(otherAsk.id, false)]);
  });

  it('approves a non-denied tool without consulting the handler under `"never"`', async () => {
    const mcpApproval = vi.fn(() => false);
    const searchAsk = { ...ASK, id: "mcpr_2", name: "search" };
    const r = rig({ mcpServers: [{ ...SERVER, requireApproval: "never" }], mcpApproval }, [[ASK, searchAsk]]);
    const response = await r.ask(["write"]);
    expect(r.sent).toHaveLength(2);
    expect(approvalResponses(r.sent[1]!)).toEqual([decision(ASK.id, false), decision(searchAsk.id, true)]);
    expect(mcpApproval).not.toHaveBeenCalled();
    expect(response.metadata?.mcpApprovalDenials).toEqual([DENIAL]);
  });

  for (const { name, method, streamed } of transports) {
    it.each(["write", "docs/write"])(`refuses a denied mcp_call in a ${name} response for %s`, async (tool) => {
      const r = rig({ mcpServers: [SERVER] }, [[CALL, MESSAGE]]);
      await expect(r[method]([tool])).rejects.toMatchObject({ ...REFUSAL, tool });
      expect(r.sent).toHaveLength(1);
      expect(r.sent[0]?.stream === true).toBe(streamed);
    });
  }

  it("accepts declared MCP tool names in a runtime run and rejects unknown names", async () => {
    const r = rig({ mcpServers: [{ ...SERVER, allowedTools: ["search", "write"] }] });
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(r.provider), tools: new ToolRegistry(), streaming: "off" });
    const spec = (deniedTools: string[]): AgentSpec => ({ id: "tester", name: "Tester", instructions: "Answer.", model: "p", tools: [], deniedTools });
    await runtime.run(spec(["write", "docs/search"]), { input: "go" });
    expect(r.sent[0]?.tools).toEqual([entry(SERVER, { allowed_tools: [], require_approval: "always" })]);
    await expect(runtime.run(spec(["nope"]), { input: "go" })).rejects.toThrow(/unknown tool "nope"/);
    expect(r.sent).toHaveLength(1);
  });
});
