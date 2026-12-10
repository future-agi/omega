import { inspect } from "node:util";
import { describe, expect, it, vi } from "vitest";
import { AnthropicMessagesProvider, type AnthropicMessagesOptions, type ModelRequest, type ModelStreamEvent } from "./index.js";

// The `mcpServers` option: Anthropic's MCP connector (beta `mcp-client-2025-11-20`). The request carries `mcp_servers`
// and a matching `mcp_toolset` in `tools`; the response carries `mcp_tool_use` / `mcp_tool_result` blocks.

const TOKEN = "test-token-not-real";
const request: ModelRequest = {
  agent: { id: "mcp", name: "Mcp", instructions: "Answer.", model: "test" },
  messages: [{ role: "user", content: "What tools do you have?" }],
  modalities: ["text"]
};
const SERVER = { name: "example-mcp", url: "https://example-server.modelcontextprotocol.io/sse", authorizationToken: TOKEN };
const MCP_BLOCKS = [
  { type: "mcp_tool_use", id: "mcptoolu_1", name: "echo", server_name: "example-mcp", input: { secret: "in" } },
  { type: "mcp_tool_result", tool_use_id: "mcptoolu_1", is_error: true, content: [{ type: "text", text: "out" }] },
  { type: "text", text: "done" }
];

function sse(): Response {
  const events: unknown[] = [
    { type: "message_start", message: { id: "msg_1", model: "test", usage: { input_tokens: 1, output_tokens: 0 } } },
    { type: "content_block_start", index: 0, content_block: { type: "mcp_tool_use", id: "mcptoolu_1", name: "echo", server_name: "example-mcp", input: {} } },
    { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "{\"secret\":\"in\"}" } },
    { type: "content_block_stop", index: 0 },
    { type: "content_block_start", index: 1, content_block: { type: "mcp_tool_result", tool_use_id: "mcptoolu_1", is_error: true, content: [{ type: "text", text: "out" }] } },
    { type: "content_block_stop", index: 1 },
    { type: "content_block_start", index: 2, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 2, delta: { type: "text_delta", text: "done" } },
    { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
    { type: "message_stop" }
  ];
  return new Response(events.map((event) => `event: ${(event as { type: string }).type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" }
  });
}

function anthropic(options: Record<string, unknown> = {}) {
  const calls: { headers: Record<string, string>; body: Record<string, unknown>; text: string }[] = [];
  const fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
    const text = String(init?.body);
    const body = JSON.parse(text) as Record<string, unknown>;
    calls.push({ headers: { ...(init?.headers as Record<string, string>) }, body, text });
    if (body.stream) return sse();
    return Response.json({
      id: "msg_1", model: "test", role: "assistant", content: MCP_BLOCKS, stop_reason: "end_turn",
      usage: { input_tokens: 5, output_tokens: 7 }
    });
  });
  const build = () => new AnthropicMessagesProvider({
    id: "test", model: "test", authMode: "apiKey", promptCacheTtl: false, contextManagement: false, serverTools: {}, token: () => "unused", fetch, ...options
  } as AnthropicMessagesOptions);
  return { build, calls };
}

async function drain(stream: AsyncIterable<ModelStreamEvent>): Promise<ModelStreamEvent[]> {
  const events: ModelStreamEvent[] = [];
  for await (const event of stream) events.push(event);
  return events;
}

describe("Anthropic mcpServers option", () => {
  it("sends mcp_servers, an mcp_toolset and the beta on generate and stream", async () => {
    const t = anthropic({ mcpServers: [SERVER] });
    await t.build().generate(request);
    await drain(t.build().stream!(request));
    for (const call of t.calls) {
      expect(call.body.mcp_servers).toEqual([{ type: "url", url: SERVER.url, name: "example-mcp", authorization_token: TOKEN }]);
      expect(call.body.tools).toEqual([{ type: "mcp_toolset", mcp_server_name: "example-mcp" }]);
      expect(call.headers["anthropic-beta"]).toBe("mcp-client-2025-11-20");
    }
  });

  it("joins the beta to betas and defaultHeaders without duplicates", async () => {
    const t = anthropic({ mcpServers: [SERVER], betas: ["mcp-client-2025-11-20", "x"], defaultHeaders: { "Anthropic-Beta": "y" } });
    await t.build().generate(request);
    expect(t.calls[0]?.headers["Anthropic-Beta"]).toBe("mcp-client-2025-11-20,x,y");
  });

  it("does not add the older beta when the pinning beta is given", async () => {
    const t = anthropic({ mcpServers: [SERVER], betas: ["mcp-client-2026-09-15"] });
    await t.build().generate(request);
    expect(t.calls[0]?.headers["anthropic-beta"]).toBe("mcp-client-2026-09-15");
  });

  it("maps allowedTools to a disabled-by-default toolset", async () => {
    const t = anthropic({ mcpServers: [{ ...SERVER, allowedTools: ["echo", "echo", "add"] }] });
    await t.build().generate(request);
    expect(t.calls[0]?.body.tools).toEqual([{
      type: "mcp_toolset", mcp_server_name: "example-mcp", default_config: { enabled: false },
      configs: { echo: { enabled: true }, add: { enabled: true } }
    }]);
  });

  it("puts the toolset after client tools", async () => {
    const t = anthropic({ mcpServers: [SERVER] });
    await t.build().generate({ ...request, tools: [{ name: "local", description: "d", inputSchema: { type: "object" } }] });
    const tools = t.calls[0]?.body.tools as { name?: string; type?: string }[];
    expect(tools.map((tool) => tool.name ?? tool.type)).toEqual(["local", "mcp_toolset"]);
  });

  it("omits the token field when none is given, and sends nothing without the option (control)", async () => {
    const none = anthropic();
    await none.build().generate(request);
    expect(none.calls[0]?.body).not.toHaveProperty("mcp_servers");
    expect(none.calls[0]?.body).not.toHaveProperty("tools");
    expect(none.calls[0]?.headers["anthropic-beta"]).toBeUndefined();
    const open = anthropic({ mcpServers: [{ name: "a", url: "https://a.example/mcp" }] });
    await open.build().generate(request);
    expect((open.calls[0]?.body.mcp_servers as object[])[0]).toEqual({ type: "url", url: "https://a.example/mcp", name: "a" });
  });

  it("resolves a token function on every request", async () => {
    let n = 0;
    const t = anthropic({ mcpServers: [{ ...SERVER, authorizationToken: async () => `test-token-not-real-${++n}` }] });
    const provider = t.build();
    await provider.generate(request);
    await provider.generate(request);
    expect(t.calls.map((call) => (call.body.mcp_servers as { authorization_token: string }[])[0]?.authorization_token))
      .toEqual(["test-token-not-real-1", "test-token-not-real-2"]);
  });

  it("refuses bad values when the provider is built", () => {
    const bad: unknown[] = [
      [], "x", [null], [{ ...SERVER, url: "http://example.com/mcp" }], [{ ...SERVER, url: "not a url" }],
      [{ ...SERVER, name: "" }], [{ ...SERVER, url: "" }], [SERVER, { ...SERVER, url: "https://b.example/mcp" }],
      [{ ...SERVER, authorizationToken: "" }], [{ ...SERVER, authorizationToken: 5 }],
      [{ ...SERVER, allowedTools: [] }], [{ ...SERVER, allowedTools: [""] }], [{ ...SERVER, allowedTools: "echo" }]
    ];
    for (const mcpServers of bad) expect(() => anthropic({ mcpServers }).build(), JSON.stringify(mcpServers)).toThrow(TypeError);
  });

  it("reads the option as own fields", () => {
    const inherited = Object.create({ mcpServers: [SERVER] }) as Record<string, unknown>;
    Object.assign(inherited, { id: "test", model: "test", authMode: "apiKey", promptCacheTtl: false, contextManagement: false, serverTools: {}, token: () => "unused", fetch: vi.fn() });
    expect(() => new AnthropicMessagesProvider(inherited as unknown as AnthropicMessagesOptions)).not.toThrow();
    const t = anthropic({ mcpServers: [{ name: "a", url: "https://a.example/mcp", ...Object.create({ authorizationToken: TOKEN }) as object }] });
    return t.build().generate(request).then(() => {
      expect(t.calls[0]?.text).not.toContain(TOKEN);
    });
  });

  it("keeps the MCP blocks on the turn and reports calls without inputs or outputs (generate)", async () => {
    const t = anthropic({ mcpServers: [SERVER] });
    const response = await t.build().generate(request);
    expect(response.content).toBe("done");
    expect(response.usage?.inputTokens).toBe(5);
    expect(response.metadata?.mcpCalls).toEqual([{ server: "example-mcp", tool: "echo", isError: true }]);
    // The report holds no input, output or id; the kept turn (sent back unchanged) is the only place the blocks live.
    expect(JSON.stringify(response.metadata?.mcpCalls)).not.toMatch(/secret|out|mcptoolu/);
    expect(JSON.stringify(response.metadata)).toContain("mcp_tool_use");
  });

  it("keeps the MCP blocks on the turn and reports calls (stream)", async () => {
    const t = anthropic({ mcpServers: [SERVER] });
    const events = await drain(t.build().stream!(request));
    const done = events.find((event) => event.kind === "model.stream.completed") as Extract<ModelStreamEvent, { kind: "model.stream.completed" }>;
    expect(done.response.content).toBe("done");
    expect(done.response.metadata?.mcpCalls).toEqual([{ server: "example-mcp", tool: "echo", isError: true }]);
    const kept = JSON.stringify(done.response.metadata);
    expect(kept).toContain("mcp_tool_use");
    expect(kept).toContain("mcp_tool_result");
    expect(kept).toContain("\"secret\":\"in\"");
    expect(events.some((event) => event.kind === "model.stream.tool_call")).toBe(false);
  });

  it("sends a kept MCP turn back unchanged on the next request", async () => {
    const t = anthropic({ mcpServers: [SERVER] });
    const provider = t.build();
    const first = await provider.generate(request);
    await provider.generate({
      ...request,
      messages: [...request.messages, { role: "assistant", content: first.content, ...(first.metadata !== undefined ? { metadata: first.metadata } : {}) }, { role: "user", content: "again" }]
    });
    const messages = t.calls[1]?.body.messages as { role: string; content: unknown }[];
    expect(messages[1]?.content).toEqual(MCP_BLOCKS);
  });

  it("puts the token nowhere but the outgoing request body", async () => {
    const seen: string[] = [];
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((name) =>
      vi.spyOn(console, name).mockImplementation((...args: unknown[]) => { seen.push(JSON.stringify(args)); }));
    try {
      const t = anthropic({ mcpServers: [SERVER] });
      const provider = t.build();
      const response = await provider.generate(request);
      const events = await drain(provider.stream!(request));
      // Outside the body: headers, the provider's own fields, the response, its metadata and every stream event.
      expect(t.calls.every((call) => call.text.includes(TOKEN))).toBe(true);
      expect(t.calls.some((call) => JSON.stringify(call.headers).includes(TOKEN))).toBe(false);
      expect(JSON.stringify(response)).not.toContain(TOKEN);
      expect(JSON.stringify(events)).not.toContain(TOKEN);
      expect(JSON.stringify(provider)).not.toContain(TOKEN);
      expect(Object.values(provider).some((value) => typeof value === "string" && value.includes(TOKEN))).toBe(false);
      expect(seen.join("")).not.toContain(TOKEN);
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });

  it("keeps the token out of a failed request's error", async () => {
    const fetch = vi.fn(async () => new Response(JSON.stringify({ error: { message: "bad request" } }), { status: 400 }));
    const provider = new AnthropicMessagesProvider({ id: "test", model: "test", authMode: "apiKey", promptCacheTtl: false, contextManagement: false, serverTools: {}, token: () => "unused", fetch, mcpServers: [SERVER] } as AnthropicMessagesOptions);
    const error = await provider.generate(request).catch((caught: unknown) => caught as Error);
    expect(error).toBeInstanceOf(Error);
    expect(`${(error as Error).message}${(error as Error).stack ?? ""}${JSON.stringify(error)}`).not.toContain(TOKEN);
  });

  it("refuses when a token function resolves to nothing, naming no token", async () => {
    const t = anthropic({ mcpServers: [{ ...SERVER, authorizationToken: () => "" }] });
    await expect(t.build().generate(request)).rejects.toThrow(/resolved to no token/);
    expect(t.calls).toHaveLength(0);
  });
});

describe("Anthropic mcpServers option, r2", () => {
  const OTHER = { name: "other-mcp", url: "https://other.example.com/sse", authorizationToken: "other-token-not-real" };
  const turn = async (replayOptions: Record<string, unknown> | undefined, stream: boolean) => {
    const first = anthropic({ mcpServers: [SERVER] });
    const provider = first.build();
    const answer = stream
      ? ((await drain(provider.stream!(request))).find((event) => event.kind === "model.stream.completed") as Extract<ModelStreamEvent, { kind: "model.stream.completed" }>).response
      : await provider.generate(request);
    const second = anthropic(replayOptions ?? {});
    const next = second.build();
    const messages = [...request.messages, { role: "assistant" as const, content: answer.content, ...(answer.metadata !== undefined ? { metadata: answer.metadata } : {}) }, { role: "user" as const, content: "again" }];
    if (stream) await drain(next.stream!({ ...request, messages })); else await next.generate({ ...request, messages });
    return (second.calls[0]?.body.messages as { role: string; content: unknown }[])[1]?.content;
  };

  for (const stream of [false, true]) {
    const mode = stream ? "stream" : "generate";
    it(`rebuilds a kept MCP turn as text when the next request declares no MCP server (${mode})`, async () => {
      const content = await turn(undefined, stream);
      expect(JSON.stringify(content)).not.toContain("mcp_tool_use");
      expect(JSON.stringify(content)).not.toContain("mcp_tool_result");
      expect(JSON.stringify(content)).toContain("done");
    });
    it(`rebuilds a kept MCP turn as text when the next request declares a different server (${mode})`, async () => {
      const content = await turn({ mcpServers: [OTHER] }, stream);
      expect(JSON.stringify(content)).not.toContain("mcp_tool_use");
      expect(JSON.stringify(content)).toContain("done");
    });
    it(`keeps the MCP turn whole when the next request declares the same server (${mode}, control)`, async () => {
      expect(await turn({ mcpServers: [SERVER, OTHER] }, stream)).toEqual(MCP_BLOCKS);
    });
  }

  it("keeps the token out of the error of a 400 that echoes the request body", async () => {
    const fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) =>
      new Response(JSON.stringify({ error: { message: `bad request: ${String(init?.body)}` } }), { status: 400 }));
    for (const stream of [false, true]) {
      const provider = new AnthropicMessagesProvider({ id: "test", model: "test", authMode: "apiKey", promptCacheTtl: false, contextManagement: false, serverTools: {}, token: () => "unused", fetch, mcpServers: [SERVER] } as AnthropicMessagesOptions);
      const error = await (stream ? drain(provider.stream!(request)) : provider.generate(request)).catch((caught: unknown) => caught as Error);
      expect(error).toBeInstanceOf(Error);
      const text = `${(error as Error).message}${(error as Error).stack ?? ""}${JSON.stringify(error)}`;
      expect(text).not.toContain(TOKEN);
      expect(text).toContain("[redacted]");
    }
  });

  it("holds no token on the provider's options, even with hidden fields shown", () => {
    const provider = new AnthropicMessagesProvider({ id: "test", model: "test", authMode: "apiKey", promptCacheTtl: false, contextManagement: false, serverTools: {}, token: () => "unused", mcpServers: [SERVER] } as AnthropicMessagesOptions);
    const options = (provider as unknown as { options: { mcpServers: Record<string, unknown>[] } }).options;
    expect(options.mcpServers.map((server) => Object.getOwnPropertyNames(server))).toEqual([["name", "url"]]);
    expect(inspect(provider, { showHidden: true, depth: 10 })).not.toContain(TOKEN);
    expect(JSON.stringify(Object.getOwnPropertyNames(options))).not.toContain(TOKEN);
  });
});

describe("Anthropic mcpServers option with pause_turn", () => {
  const OTHER = { name: "other-mcp", url: "https://other.example.com/sse", authorizationToken: "other-token-not-real" };
  const PAUSED = [
    { type: "text", text: "Checking. " },
    { type: "mcp_tool_use", id: "mcptoolu_9", name: "echo", server_name: "example-mcp", input: { q: "x" } },
    { type: "mcp_tool_result", tool_use_id: "mcptoolu_9", is_error: false, content: [{ type: "text", text: "ok" }] }
  ];
  const pausedStream = (): Response => {
    const events: unknown[] = [
      { type: "message_start", message: { id: "msg_p", model: "test", usage: { input_tokens: 1, output_tokens: 0 } } },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Checking. " } },
      { type: "content_block_stop", index: 0 },
      { type: "content_block_start", index: 1, content_block: { type: "mcp_tool_use", id: "mcptoolu_9", name: "echo", server_name: "example-mcp", input: {} } },
      { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: "{\"q\":\"x\"}" } },
      { type: "content_block_stop", index: 1 },
      { type: "content_block_start", index: 2, content_block: PAUSED[2] },
      { type: "content_block_stop", index: 2 },
      { type: "message_delta", delta: { stop_reason: "pause_turn" }, usage: { output_tokens: 1 } },
      { type: "message_stop" }
    ];
    return new Response(events.map((event) => `event: ${(event as { type: string }).type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
      headers: { "content-type": "text/event-stream" }
    });
  };
  const provider = (options: Record<string, unknown>) => {
    const calls: Record<string, unknown>[] = [];
    const fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      calls.push(body);
      if (body.stream) return pausedStream();
      return Response.json({ id: "msg_p", model: "test", role: "assistant", content: PAUSED, stop_reason: "pause_turn", usage: { input_tokens: 5, output_tokens: 7 } });
    });
    return { calls, build: () => new AnthropicMessagesProvider({ id: "test", model: "test", authMode: "apiKey", promptCacheTtl: false, contextManagement: false, serverTools: {}, token: () => "unused", fetch, ...options } as AnthropicMessagesOptions) };
  };
  const pausedResponse = async (stream: boolean) => {
    const made = provider({ mcpServers: [SERVER] }).build();
    if (!stream) return made.generate(request);
    const done = (await drain(made.stream!(request))).find((event) => event.kind === "model.stream.completed") as Extract<ModelStreamEvent, { kind: "model.stream.completed" }>;
    return done.response;
  };
  const sent = async (options: Record<string, unknown>, stream: boolean, history: "tail" | "mid") => {
    const paused = await pausedResponse(stream);
    const turn = { role: "assistant" as const, content: paused.content, ...(paused.metadata !== undefined ? { metadata: paused.metadata } : {}) };
    const messages = history === "tail"
      ? [...request.messages, turn]
      : [...request.messages, turn, { role: "assistant" as const, content: "Final." }, { role: "user" as const, content: "again" }];
    const target = provider(options);
    const next = target.build();
    if (stream) await drain(next.stream!({ ...request, messages })); else await next.generate({ ...request, messages });
    return (target.calls[0]?.messages as { role: string; content: unknown }[]);
  };

  for (const stream of [false, true]) {
    const mode = stream ? "stream" : "generate";
    it(`reports the calls and the paused turn of a paused MCP turn (${mode})`, async () => {
      const paused = await pausedResponse(stream);
      expect(paused.metadata?.mcpCalls).toEqual([{ server: "example-mcp", tool: "echo", isError: false }]);
      expect(paused.metadata?.omegaPausedTurn).toBeDefined();
      expect(paused.metadata?.omegaProviderTurn).toBeUndefined();
    });
    it(`sends a paused MCP turn at the tail back unchanged when the server is declared (${mode})`, async () => {
      const messages = await sent({ mcpServers: [SERVER, OTHER] }, stream, "tail");
      expect(messages[1]?.content).toEqual(PAUSED);
    });
    it(`sends a paused MCP turn in mid-history as text only (${mode})`, async () => {
      const messages = await sent({ mcpServers: [SERVER] }, stream, "mid");
      // While caching, a plain-text message goes as one text block, so its shape never changes across turns.
      expect(messages[1]?.content).toEqual([{ type: "text", text: "Checking. " }]);
    });
    it(`sends a paused MCP turn at the tail as text only to a provider without that server, orphaning nothing (${mode})`, async () => {
      for (const options of [{}, { mcpServers: [OTHER] }]) {
        const messages = await sent(options, stream, "tail");
        const text = JSON.stringify(messages);
        expect(text).not.toContain("mcp_tool_use");
        expect(text).not.toContain("mcp_tool_result");
        expect(JSON.stringify(messages[1]?.content)).toContain("Checking. ");
        expect(JSON.stringify(messages[1]?.content)).not.toContain("example-mcp");
      }
    });
  }
});
