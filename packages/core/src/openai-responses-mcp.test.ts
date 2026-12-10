import { inspect } from "node:util";
import { describe, expect, it, vi } from "vitest";
import {
  ChatCompletionsCompatibleProvider,
  OpenAIResponsesMcpApprovalRequiredError,
  StructuredResponsesProvider,
  type ModelStreamEvent,
  type ModelRequest,
  type StructuredResponsesOptions
} from "./index.js";

// The `mcpServers` option: remote MCP servers on the Responses API, the `mcp` tool of `tools`
// (https://platform.openai.com/docs/guides/tools-connectors-mcp). The output holds `mcp_list_tools`, `mcp_call` and
// `mcp_approval_request` items; an approval is answered with an `mcp_approval_response` input item.

const TOKEN = "mcp-token-not-real";
const HEADER_SECRET = "mcp-header-secret-not-real";
const URL_ = "https://mcp.example.test/sse";
const request: ModelRequest = {
  agent: { id: "mcp", name: "Mcp", instructions: "Answer.", model: "test" },
  messages: [{ role: "user", content: "Roll a die." }],
  modalities: ["text"]
};
const MESSAGE = { type: "message", id: "msg_1", role: "assistant", status: "completed", content: [{ type: "output_text", text: "done", annotations: [] }] };
const LIST = { type: "mcp_list_tools", id: "mcpl_1", server_label: "dice", tools: [{ name: "roll", input_schema: {} }] };
const CALL_OK = { type: "mcp_call", id: "mcp_1", server_label: "dice", name: "roll", arguments: "{\"secret\":\"in\"}", output: "4", error: null, status: "completed" };
const CALL_ERR = { type: "mcp_call", id: "mcp_2", server_label: "dice", name: "roll", arguments: "{}", output: null, error: "boom", status: "failed" };
const ASK = { type: "mcp_approval_request", id: "mcpr_1", server_label: "dice", name: "roll", arguments: "{\"sides\":6}" };

function responses(outputs: Record<string, unknown>[][], options: Record<string, unknown> = {}) {
  const calls: { body: Record<string, unknown>; text: string }[] = [];
  let turn = 0;
  const fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
    const text = String(init?.body);
    calls.push({ body: JSON.parse(text) as Record<string, unknown>, text });
    const output = outputs[Math.min(turn++, outputs.length - 1)]!;
    return Response.json({ id: `resp_${turn}`, model: "test", status: "completed", output, usage: { input_tokens: 5, output_tokens: 2 } });
  });
  const build = (extra: Record<string, unknown> = {}) => new StructuredResponsesProvider({
    id: "test", model: "test", baseUrl: "https://api.openai.com/v1", apiKey: "sk-test", fetch, ...options, ...extra
  } as StructuredResponsesOptions);
  return { build, calls, fetch };
}

const SERVER = { label: "dice", url: URL_, authorization: TOKEN, allowedTools: ["roll"], requireApproval: "never" as const };

describe("OpenAI Responses mcpServers option", () => {
  it("sends the exact mcp tool entry, and the token only in the body", async () => {
    const t = responses([[LIST, CALL_OK, MESSAGE]]);
    await t.build({ mcpServers: [SERVER] }).generate(request);
    expect(t.calls[0]!.body.tools).toEqual([
      { type: "mcp", server_label: "dice", server_url: URL_, allowed_tools: ["roll"], require_approval: "never", authorization: TOKEN }
    ]);
  });

  it("sends headers, a never-list and the default of always", async () => {
    const t = responses([[MESSAGE]]);
    await t.build({
      mcpServers: [
        { label: "a", url: URL_, headers: { "x-key": HEADER_SECRET }, requireApproval: { never: ["roll"] } },
        { label: "b", url: URL_ }
      ]
    }).generate(request);
    expect(t.calls[0]!.body.tools).toEqual([
      { type: "mcp", server_label: "a", server_url: URL_, require_approval: { never: { tool_names: ["roll"] } }, headers: { "x-key": HEADER_SECRET } },
      { type: "mcp", server_label: "b", server_url: URL_, require_approval: "always" }
    ]);
  });

  it("resolves a token function for each request", async () => {
    const t = responses([[MESSAGE]]);
    let n = 0;
    const provider = t.build({ mcpServers: [{ label: "dice", url: URL_, authorization: () => `tok-${++n}` }] });
    await provider.generate(request);
    await provider.generate(request);
    expect(t.calls.map((call) => (call.body.tools as { authorization: string }[])[0]!.authorization)).toEqual(["tok-1", "tok-2"]);
  });

  it("refuses a bad value when the provider is built", () => {
    const t = responses([[MESSAGE]]);
    expect(() => t.build({ mcpServers: [{ label: "dice", url: "http://mcp.example.test" }] })).toThrow(TypeError);
    expect(() => t.build({ mcpServers: [{ label: "dice", url: URL_ }, { label: "dice", url: URL_ }] })).toThrow(/unique/);
    expect(() => t.build({ mcpServers: [{ label: "dice", url: URL_, allowedTools: [] }] })).toThrow(TypeError);
    expect(() => t.build({ mcpServers: [{ label: "dice", url: URL_, requireApproval: "sometimes" }] })).toThrow(TypeError);
    expect(() => t.build({ mcpServers: [] })).toThrow(TypeError);
  });

  it("reports each call as { server, tool, isError } and nothing else", async () => {
    const t = responses([[LIST, CALL_OK, CALL_ERR, MESSAGE]]);
    const response = await t.build({ mcpServers: [SERVER] }).generate(request);
    expect(response.metadata?.mcpCalls).toEqual([
      { server: "dice", tool: "roll", isError: false },
      { server: "dice", tool: "roll", isError: true }
    ]);
    expect(JSON.stringify(response.metadata)).not.toContain("secret");
  });

  it("does not approve on its own: a typed error names the server and tool", async () => {
    const t = responses([[LIST, ASK]]);
    const error = await t.build({ mcpServers: [{ ...SERVER, requireApproval: "always" }] }).generate(request).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(OpenAIResponsesMcpApprovalRequiredError);
    expect((error as OpenAIResponsesMcpApprovalRequiredError).requests).toEqual([{ id: "mcpr_1", server: "dice", tool: "roll" }]);
    expect(String(error)).not.toContain("sides");
    expect(t.calls).toHaveLength(1);
  });

  it("hands the approval handler the arguments string byte for byte", async () => {
    const raw = "{ \"sides\" : 6,\n  \"note\":\"\\u00e9 \" }";
    const t = responses([[LIST, { ...ASK, arguments: raw }], [CALL_OK, MESSAGE]]);
    const seen: { arguments: unknown; server: unknown; tool: unknown; id: unknown }[] = [];
    await t.build({
      mcpServers: [{ ...SERVER, requireApproval: "always" }],
      mcpApproval: (ask: { arguments: unknown; server: unknown; tool: unknown; id: unknown }) => { seen.push(ask); return true; }
    }).generate(request);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.arguments).toBe(raw);
    expect([seen[0]!.id, seen[0]!.server, seen[0]!.tool]).toEqual(["mcpr_1", "dice", "roll"]);
  });

  it("denies an approval request without a string arguments field and does not call the handler", async () => {
    const { arguments: _omitted, ...withoutArguments } = ASK;
    for (const bad of [withoutArguments, { ...ASK, arguments: null }, { ...ASK, arguments: { sides: 6 } }, { ...ASK, arguments: 6 }]) {
      const t = responses([[LIST, bad], [MESSAGE]]);
      const handler = vi.fn(() => true);
      await t.build({ mcpServers: [{ ...SERVER, requireApproval: "always" }], mcpApproval: handler }).generate(request);
      expect(handler).not.toHaveBeenCalled();
      const input = t.calls[1]!.body.input as Record<string, unknown>[];
      expect(input.at(-1)).toEqual({ type: "mcp_approval_response", approval_request_id: "mcpr_1", approve: false });
    }
  });

  it("sends mcp_approval_response with the same id after an approval, and approve false after a denial", async () => {
    for (const approve of [true, false]) {
      const t = responses([[LIST, ASK], [CALL_OK, MESSAGE]]);
      const seen: unknown[] = [];
      const response = await t.build({
        mcpServers: [{ ...SERVER, requireApproval: "always" }],
        mcpApproval: (ask: unknown) => { seen.push(ask); return approve; }
      }).generate(request);
      expect(seen).toEqual([{ id: "mcpr_1", server: "dice", tool: "roll", arguments: "{\"sides\":6}" }]);
      expect(t.calls).toHaveLength(2);
      const input = t.calls[1]!.body.input as Record<string, unknown>[];
      expect(input.at(-1)).toEqual({ type: "mcp_approval_response", approval_request_id: "mcpr_1", approve });
      expect(input.some((item) => item.type === "mcp_approval_request" && item.id === "mcpr_1")).toBe(true);
      expect(response.content).toBe("done");
      expect(response.usage?.inputTokens).toBe(10);
      expect(response.metadata?.mcpCalls).toEqual([{ server: "dice", tool: "roll", isError: false }]);
    }
  });

  it("keeps the token out of the provider, its options view, a failed request and the error", async () => {
    const t = responses([[MESSAGE]]);
    const provider = t.build({ mcpServers: [{ ...SERVER, headers: { "x-key": HEADER_SECRET } }] });
    const views = [JSON.stringify(provider), inspect(provider, { depth: 8, showHidden: true }), JSON.stringify(Object.entries(provider))];
    for (const view of views) {
      expect(view).not.toContain(TOKEN);
      expect(view).not.toContain(HEADER_SECRET);
    }
    const failing = vi.fn(async (_url: string | URL | Request, init?: RequestInit) =>
      new Response(`bad request: ${String(init?.body)}`, { status: 401 }));
    const broken = new StructuredResponsesProvider({
      id: "test", model: "test", baseUrl: "https://api.openai.com/v1", apiKey: "sk-test", fetch: failing,
      mcpServers: [{ ...SERVER, headers: { "x-key": HEADER_SECRET } }]
    } as StructuredResponsesOptions);
    const error = await broken.generate(request).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    const shown = `${String(error)}\n${(error as Error).stack}\n${inspect(error, { depth: 8 })}`;
    expect(shown).not.toContain(TOKEN);
    expect(shown).not.toContain(HEADER_SECRET);
  });

  it("reports calls on a stream, and a stream that asks for approval throws without approving", async () => {
    const events = (output: Record<string, unknown>[]) => [
      { type: "response.created", response: { id: "resp_1", model: "test", status: "in_progress", output: [] } },
      ...output.map((item, index) => ({ type: "response.output_item.done", output_index: index, item })),
      { type: "response.completed", response: { id: "resp_1", model: "test", status: "completed", output, usage: { input_tokens: 1, output_tokens: 1 } } }
    ];
    const streamOf = (output: Record<string, unknown>[]) => vi.fn(async () => new Response(
      events(output).map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
      { headers: { "content-type": "text/event-stream" } }
    ));
    // A decider sends the approval round non-streamed (runtime-mcp-stream-approval.test.ts); without one the stream throws.
    const build = (output: Record<string, unknown>[], decider = true) => new StructuredResponsesProvider({
      id: "test", model: "test", baseUrl: "https://api.openai.com/v1", apiKey: "sk-test", fetch: streamOf(output),
      mcpServers: [SERVER], ...(decider ? { mcpApproval: () => true } : {})
    } as StructuredResponsesOptions);
    const seen: ModelStreamEvent[] = [];
    for await (const event of build([LIST, CALL_ERR, MESSAGE]).stream(request)) seen.push(event);
    const done = seen.find((event) => event.kind === "model.stream.completed");
    expect(done?.kind === "model.stream.completed" ? done.response.metadata?.mcpCalls : undefined).toEqual([{ server: "dice", tool: "roll", isError: true }]);
    await expect((async () => { for await (const _ of build([LIST, ASK], false).stream(request)); })())
      .rejects.toBeInstanceOf(OpenAIResponsesMcpApprovalRequiredError);
  });

  it("refuses a hard spend budget and a Chat Completions provider", () => {
    const t = responses([[MESSAGE]]);
    const provider = t.build({ mcpServers: [SERVER] });
    expect(() => provider.hardBudget.estimateInputTokens(request)).toThrow(/mcpServers/);
    expect(() => new ChatCompletionsCompatibleProvider({
      id: "cc", model: "m", baseUrl: "https://api.example.test/v1", mcpServers: [SERVER]
    } as never)).toThrow(TypeError);
  });
});
