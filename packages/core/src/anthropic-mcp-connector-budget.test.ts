import { describe, expect, it, vi } from "vitest";
import {
  AnthropicMessagesProvider, ModelProviderHttpError, runAgent, createSpendBudgetLedger, createSpendBudgetedModelProvider, withModelFallbacks,
  type AnthropicMessagesOptions, type ModelRequest, type ModelStreamEvent
} from "./index.js";

// The `mcpServers` option under a hard spend budget, with every other server-side feature on, and an error body that echoes tokens.

const TOKEN = "test-token-not-real";
const SERVER = { name: "example-mcp", url: "https://example-server.modelcontextprotocol.io/sse", authorizationToken: TOKEN };
const request: ModelRequest = {
  agent: { id: "mcp", name: "Mcp", instructions: "Answer.", model: "test" },
  messages: [{ role: "user", content: "What tools do you have?" }],
  modalities: ["text"]
};
const toolRequest = {
  ...request,
  tools: [{ name: "lookup", description: "d", inputSchema: { type: "object", properties: {} }, deferLoading: true }]
} as unknown as ModelRequest;

const CONTENT = [
  { type: "server_tool_use", id: "srvtoolu_1", name: "web_search", input: { query: "q" } },
  { type: "web_search_tool_result", tool_use_id: "srvtoolu_1", content: [{ type: "web_search_result", url: "https://example.com", title: "t" }] },
  { type: "mcp_tool_use", id: "mcptoolu_1", name: "echo", server_name: "example-mcp", input: {} },
  { type: "mcp_tool_result", tool_use_id: "mcptoolu_1", is_error: false, content: [] },
  { type: "text", text: "done", citations: [{ type: "web_search_result_location", url: "https://example.com", title: "t", cited_text: "c" }] }
] as const;
const SERVER_USAGE = { server_tool_use: { web_search_requests: 1 } };

function sse(): Response {
  const events: unknown[] = [
    { type: "message_start", message: { id: "msg_1", model: "test", usage: { input_tokens: 1, output_tokens: 0 } } },
    ...CONTENT.flatMap((block, index) => [
      { type: "content_block_start", index, content_block: block.type === "text" ? { type: "text", text: "" } : block },
      ...(block.type === "text" ? [
        { type: "content_block_delta", index, delta: { type: "text_delta", text: "done" } },
        { type: "content_block_delta", index, delta: { type: "citations_delta", citation: block.citations[0] } }
      ] : []),
      { type: "content_block_stop", index }
    ]),
    { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1, ...SERVER_USAGE } },
    { type: "message_stop" }
  ];
  return new Response(events.map((event) => `event: ${(event as { type: string }).type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" }
  });
}

function wire(options: Record<string, unknown> = {}, answer?: (body: Record<string, unknown>) => Response) {
  const calls: { headers: Record<string, string>; body: Record<string, unknown> }[] = [];
  const fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    calls.push({ headers: { ...(init?.headers as Record<string, string>) }, body });
    if (answer !== undefined) return answer(body);
    return body.stream ? sse() : Response.json({
      id: "msg_1", model: "test", role: "assistant", content: CONTENT, stop_reason: "end_turn",
      usage: { input_tokens: 5, output_tokens: 7, ...SERVER_USAGE }
    });
  });
  const provider = new AnthropicMessagesProvider({
    id: "test", model: "test", authMode: "apiKey", token: () => "unused", fetch, ...options
  } as AnthropicMessagesOptions);
  return { provider, calls, fetch };
}

async function completed(stream: AsyncIterable<ModelStreamEvent>) {
  for await (const event of stream) if (event.kind === "model.stream.completed") return event.response;
  throw new Error("the stream did not complete");
}

const PRICE = { inputPerMillionUsd: 3, outputPerMillionUsd: 15 };
const POLICY = { maxRunTokens: 100000, priceTable: { test: PRICE, "anthropic:test": PRICE } };
const HARD = /Hard budgets cannot price Anthropic's server tools or MCP servers/;

describe("mcpServers under a hard spend budget", () => {
  it("the estimator refuses a provider with mcpServers, and names serverTools or mcpServers by which it was set", () => {
    expect(() => wire({ mcpServers: [SERVER] }).provider.hardBudget.estimateInputTokens(request)).toThrow(HARD);
    expect(() => wire({ mcpServers: [SERVER] }).provider.hardBudget.estimateInputTokens(request)).toThrow(/mcpServers on test/);
    expect(() => wire({ serverTools: { webSearch: {} } }).provider.hardBudget.estimateInputTokens(request)).toThrow(HARD);
    expect(() => wire({ serverTools: { webSearch: {} } }).provider.hardBudget.estimateInputTokens(request)).toThrow(/serverTools on test/);
  });

  it("(control) a provider without mcpServers or serverTools is still estimated", () => {
    expect(wire().provider.hardBudget.estimateInputTokens(request)).toBeGreaterThan(0);
  });

  it("a block-mode ledger refuses the call before any request, directly and behind withModelFallbacks", async () => {
    const direct = wire({ mcpServers: [SERVER] });
    const ledger = createSpendBudgetLedger({ policy: POLICY });
    await expect(createSpendBudgetedModelProvider(direct.provider, ledger).generate(request)).rejects.toThrow(HARD);
    const primary = wire({ mcpServers: [SERVER] });
    const budgeted = createSpendBudgetedModelProvider(primary.provider, createSpendBudgetLedger({ policy: POLICY }));
    await expect(withModelFallbacks(budgeted, []).generate(request)).rejects.toThrow(HARD);
    expect(direct.fetch).not.toHaveBeenCalled();
    expect(primary.fetch).not.toHaveBeenCalled();
  });

  it("(control) a soft budget (mode warn) still runs a provider with mcpServers", async () => {
    const run = wire({ mcpServers: [SERVER] });
    const result = await runAgent({ name: "a", instructions: "Answer.", model: "test" }, "hi", { providers: [run.provider], spendBudget: { mode: "warn", maxRunTokens: 100000 } });
    expect(result.content).toBe("done");
    expect(run.fetch).toHaveBeenCalledTimes(1);
  });
});

describe("serverTools, mcpServers, contextManagement and toolSearch together", () => {
  const all = {
    serverTools: { webSearch: {} }, mcpServers: [SERVER], contextManagement: { edits: [{ type: "compact_20260112" }] }, toolSearch: "regex"
  };

  it("sends every tool and field, one de-duplicated beta set, and the same metadata keys from generate and stream", async () => {
    const run = wire({ ...all, betas: ["mcp-client-2025-11-20", "compact-2026-01-12"] });
    const generated = await run.provider.generate(toolRequest);
    const streamed = await completed(run.provider.stream!(toolRequest));
    expect(run.calls).toHaveLength(2);
    for (const call of run.calls) {
      const tools = call.body.tools as { type?: string; name?: string; mcp_server_name?: string }[];
      expect(tools.map((tool) => tool.name ?? tool.mcp_server_name)).toEqual(["lookup", "tool_search_tool_regex", "web_search", "example-mcp"]);
      expect(tools.at(-1)).toEqual({ type: "mcp_toolset", mcp_server_name: "example-mcp" });
      expect(call.body.mcp_servers).toEqual([{ type: "url", url: SERVER.url, name: "example-mcp", authorization_token: TOKEN }]);
      expect(call.body.context_management).toEqual({ edits: [{ type: "compact_20260112" }] });
      expect(call.headers["anthropic-beta"]).toBe("mcp-client-2025-11-20,compact-2026-01-12");
    }
    const keys = (metadata: object | undefined) => Object.keys(metadata ?? {}).sort();
    expect(keys(generated.metadata)).toEqual(keys(streamed.metadata));
    expect(keys(generated.metadata)).toEqual(expect.arrayContaining(["citations", "mcpCalls", "serverToolUse"]));
    expect(generated.metadata?.mcpCalls).toEqual([{ server: "example-mcp", tool: "echo", isError: false }]);
    expect(streamed.metadata?.mcpCalls).toEqual(generated.metadata?.mcpCalls);
  });

  it("derives the same beta set without betas given", async () => {
    const run = wire(all);
    await run.provider.generate(toolRequest);
    expect(run.calls[0]!.headers["anthropic-beta"]).toBe("mcp-client-2025-11-20,compact-2026-01-12");
  });
});

describe("a gateway admission refusal built from an error body that echoes the MCP token", () => {
  it("carries no token in the error, its stack, or its admissionRefusal", async () => {
    const body = (echo: string) => JSON.stringify({
      error: { type: "payment_required", code: "agent_budget_exhausted", message: `refused: ${echo}`, metadata: { cap_scope: "agent", cap_ref: `agent-${echo}`, cap_kind: "run", policy_revision: 3 } }
    });
    for (const stream of [false, true]) {
      const run = wire({ mcpServers: [SERVER] }, (sent) => new Response(body(String((sent.mcp_servers as { authorization_token: string }[])[0]!.authorization_token)), { status: 402 }));
      const error = await (stream ? completed(run.provider.stream!(request)) : run.provider.generate(request)).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(ModelProviderHttpError);
      const http = error as ModelProviderHttpError;
      expect(http.admissionRefusal?.capRef).toBe("agent-[redacted]");
      expect(`${http.message}${http.stack ?? ""}${JSON.stringify(http)}`).not.toContain(TOKEN);
    }
  });
});
