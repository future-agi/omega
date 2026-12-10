import { describe, expect, it, vi } from "vitest";
import {
  AnthropicMessagesProvider,
  ChatCompletionsCompatibleProvider,
  type AnthropicMessagesOptions,
  type Message,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent,
  type ModelToolSchema
} from "./index.js";

// Provider-native tool search on Anthropic Messages. Wire shapes follow the Claude docs "Tool search tool":
// `tool_search_tool_regex_20251119` / `tool_search_tool_bm25_20251119`, `defer_loading: true` on deferred tools,
// "At least one tool must have defer_loading=false", a deferred tool cannot carry `cache_control`, and the
// assistant's `server_tool_use` and `tool_search_tool_result` blocks are passed back unchanged on the next request.

type Tool = ModelToolSchema & { readonly deferLoading?: boolean };
const tool = (name: string, deferLoading?: boolean): Tool => ({
  name,
  description: `The ${name} tool.`,
  inputSchema: { type: "object", properties: { id: { type: "string" } } },
  ...(deferLoading !== undefined ? { deferLoading } : {})
});

function request(tools: readonly Tool[], messages?: Message[]): ModelRequest {
  return {
    agent: { id: "tool-search", name: "Tool search", instructions: "Find and use a records tool.", model: "test" },
    messages: messages ?? [{ role: "user", content: "Archive record 7." }],
    modalities: ["text"],
    tools: [...tools] as ModelToolSchema[]
  };
}

const SEARCH_TURN: Record<string, unknown>[] = [
  { type: "text", text: "Let me find a records tool." },
  { type: "server_tool_use", id: "srvtoolu_01", name: "tool_search_tool_regex", input: { pattern: "archive" } },
  {
    type: "tool_search_tool_result",
    tool_use_id: "srvtoolu_01",
    content: { type: "tool_search_tool_search_result", tool_references: [{ type: "tool_reference", tool_name: "records_archive" }] }
  },
  { type: "text", text: " Found it." },
  { type: "tool_use", id: "toolu_01", name: "records_archive", input: { id: "7" } }
];

function sse(events: readonly Record<string, unknown>[]): Response {
  return new Response(events.map((event) => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" }
  });
}

const THINKING = { type: "thinking", thinking: "Search for an archive tool first.", signature: "sig-thinking-1" };

/** A search turn with two client tool calls, both found by one search. */
const TWO_CALL_TURN: Record<string, unknown>[] = [
  { type: "server_tool_use", id: "srvtoolu_02", name: "tool_search_tool_regex", input: { pattern: "records" } },
  {
    type: "tool_search_tool_result",
    tool_use_id: "srvtoolu_02",
    content: {
      type: "tool_search_tool_search_result",
      tool_references: [{ type: "tool_reference", tool_name: "records_archive" }, { type: "tool_reference", tool_name: "records_search" }]
    }
  },
  { type: "tool_use", id: "toolu_01", name: "records_archive", input: { id: "7" } },
  { type: "tool_use", id: "toolu_02", name: "records_search", input: { id: "8" } }
];

interface StreamFixture {
  /** Start a `server_tool_use` block with no `input` field, as a stream may. */
  readonly serverStartWithoutInput?: boolean;
}

/** The SSE events for a turn, block by block, as the docs' streaming section shows them. */
function turnEvents(blocks: readonly Record<string, unknown>[], fixture: StreamFixture = {}): Record<string, unknown>[] {
  const events: Record<string, unknown>[] = [
    { type: "message_start", message: { id: "msg_1", model: "test", usage: { input_tokens: 1, output_tokens: 0 } } }
  ];
  blocks.forEach((block, index) => {
    if (block.type === "text") {
      events.push({ type: "content_block_start", index, content_block: { type: "text", text: "" } });
      events.push({ type: "content_block_delta", index, delta: { type: "text_delta", text: block.text } });
    } else if (block.type === "thinking") {
      events.push({ type: "content_block_start", index, content_block: { type: "thinking", thinking: "" } });
      events.push({ type: "content_block_delta", index, delta: { type: "thinking_delta", thinking: block.thinking } });
      events.push({ type: "content_block_delta", index, delta: { type: "signature_delta", signature: block.signature } });
    } else if (block.type === "server_tool_use" || block.type === "tool_use") {
      const omitInput = block.type === "server_tool_use" && fixture.serverStartWithoutInput === true;
      events.push({
        type: "content_block_start", index,
        content_block: { type: block.type, id: block.id, name: block.name, ...(omitInput ? {} : { input: {} }) }
      });
      events.push({ type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: JSON.stringify(block.input) } });
    } else {
      events.push({ type: "content_block_start", index, content_block: block });
    }
    events.push({ type: "content_block_stop", index });
  });
  events.push({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 9 } });
  events.push({ type: "message_stop" });
  return events;
}

function anthropic(
  options: Partial<AnthropicMessagesOptions> = {},
  content: Record<string, unknown>[] = [{ type: "text", text: "done" }],
  fixture: StreamFixture = {}
) {
  const bodies: Record<string, unknown>[] = [];
  const bytes: string[] = [];
  const headers: Record<string, string>[] = [];
  const fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
    const serialized = String(init?.body);
    bytes.push(serialized);
    headers.push({ ...(init?.headers as Record<string, string>) });
    const body = JSON.parse(serialized) as Record<string, unknown>;
    bodies.push(body);
    if (body.stream) return sse(turnEvents(content, fixture));
    return Response.json({
      id: "msg_1", model: "test", role: "assistant", content,
      stop_reason: content.some((block) => block.type === "tool_use") ? "tool_use" : "end_turn",
      usage: { input_tokens: 1, output_tokens: 1 }
    });
  });
  const token = vi.fn(() => "unused");
  const provider = new AnthropicMessagesProvider({ id: "test", model: "test", authMode: "apiKey", token, fetch, fineGrainedToolStreaming: false, promptCacheTtl: false, contextManagement: false, serverTools: {}, ...options });
  return { provider, fetch, token, bodies, bytes, headers };
}

async function invoke(provider: ModelProvider, input: ModelRequest, stream: boolean): Promise<{ response: ModelResponse; events: ModelStreamEvent[] }> {
  if (!stream) return { response: await provider.generate(input), events: [] };
  const events: ModelStreamEvent[] = [];
  let response: ModelResponse | undefined;
  for await (const event of provider.stream!(input)) {
    events.push(event);
    if (event.kind === "model.stream.completed") response = event.response;
  }
  return { response: response!, events };
}

const searchTools = [tool("records.lookup"), tool("records.search", true), tool("records.archive", true)];
const wireTools = (body: Record<string, unknown> | undefined) => body?.tools as Record<string, unknown>[];

for (const stream of [false, true]) {
  const mode = stream ? "stream" : "generate";

  describe(`Anthropic ${mode} tool search request`, () => {
    it("marks each deferred tool with defer_loading and adds exactly one regex search tool", async () => {
      const { provider, bodies } = anthropic({ toolSearch: "regex" } as Partial<AnthropicMessagesOptions>);
      await invoke(provider, request(searchTools), stream);
      // A first request that offers tools caches its prefix: the last tool loaded up front carries the breakpoint.
      expect(wireTools(bodies[0])).toEqual([
        { name: "records_lookup", description: "The records.lookup tool.", input_schema: searchTools[0]!.inputSchema, cache_control: { type: "ephemeral" } },
        { name: "records_search", description: "The records.search tool.", input_schema: searchTools[1]!.inputSchema, defer_loading: true },
        { name: "records_archive", description: "The records.archive tool.", input_schema: searchTools[2]!.inputSchema, defer_loading: true },
        { type: "tool_search_tool_regex_20251119", name: "tool_search_tool_regex" }
      ]);
    });

    it("sends the bm25 search tool when configured", async () => {
      const { provider, bodies } = anthropic({ toolSearch: "bm25" } as Partial<AnthropicMessagesOptions>);
      await invoke(provider, request(searchTools), stream);
      const search = wireTools(bodies[0]).filter((entry) => typeof entry.type === "string" && String(entry.type).startsWith("tool_search_tool_"));
      expect(search).toEqual([{ type: "tool_search_tool_bm25_20251119", name: "tool_search_tool_bm25" }]);
    });

    it("sends no anthropic-beta header: the docs mark tool search stable (control)", async () => {
      const { provider, headers } = anthropic({ toolSearch: "regex" } as Partial<AnthropicMessagesOptions>);
      await invoke(provider, request(searchTools), stream);
      expect(Object.keys(headers[0]!).map((name) => name.toLowerCase())).not.toContain("anthropic-beta");
    });

    it("sends deferred tools as plain tools when toolSearch is unset", async () => {
      const plainOf = (tools: readonly Tool[]) => tools.map((entry) => tool(entry.name));
      for (const tools of [searchTools, [tool("records.search", true), tool("records.archive", true)]]) {
        const deferredRun = anthropic();
        const plainRun = anthropic();
        await invoke(deferredRun.provider, request(tools), stream);
        await invoke(plainRun.provider, request(plainOf(tools)), stream);
        expect(deferredRun.bytes[0]).toBe(plainRun.bytes[0]);
        expect(deferredRun.bytes[0]).not.toContain("defer_loading");
        expect(deferredRun.bytes[0]).not.toContain("tool_search_tool");
      }
    });

    it("adds no search tool when every deferred tool was loaded by the rebuild or forced (control)", async () => {
      const tools = [tool("records.lookup"), tool("records.archive", true)];
      const forced = anthropic({ toolSearch: "regex" } as Partial<AnthropicMessagesOptions>);
      const choice = { type: "tool", name: "records.archive" } as unknown as NonNullable<ModelRequest["toolChoice"]>;
      await invoke(forced.provider, { ...request(tools), toolChoice: choice }, stream);
      const first = anthropic({ toolSearch: "regex" } as Partial<AnthropicMessagesOptions>, SEARCH_TURN);
      const response = await first.provider.generate(request(searchTools));
      const rebuilt = anthropic({ toolSearch: "regex" } as Partial<AnthropicMessagesOptions>);
      await invoke(rebuilt.provider, request(tools, [
        { role: "user", content: "Archive record 7." },
        { role: "assistant", content: response.content, toolCalls: response.toolCalls!.map((call) => ({ ...call, arguments: { id: "8" } })) },
        { role: "tool", toolCallId: "toolu_01", name: "records.archive", content: "archived" }
      ]), stream);
      for (const body of [forced.bodies[0], rebuilt.bodies[0]]) {
        expect(wireTools(body).map((entry) => entry.name)).toEqual(["records_lookup", "records_archive"]);
        expect(JSON.stringify(body?.tools)).not.toContain("defer_loading");
      }
    });

    it("sends the tool a named toolChoice forces without defer_loading", async () => {
      const { provider, bodies } = anthropic({ toolSearch: "regex" } as Partial<AnthropicMessagesOptions>);
      const forced = { type: "tool", name: "records.archive" } as unknown as NonNullable<ModelRequest["toolChoice"]>;
      await invoke(provider, { ...request(searchTools), toolChoice: forced }, stream);
      expect(wireTools(bodies[0])).toEqual([
        { name: "records_lookup", description: "The records.lookup tool.", input_schema: searchTools[0]!.inputSchema },
        { name: "records_search", description: "The records.search tool.", input_schema: searchTools[1]!.inputSchema, defer_loading: true },
        { name: "records_archive", description: "The records.archive tool.", input_schema: searchTools[2]!.inputSchema, cache_control: { type: "ephemeral" } },
        { type: "tool_search_tool_regex_20251119", name: "tool_search_tool_regex" }
      ]);
      expect(bodies[0]?.tool_choice).toEqual({ type: "tool", name: "records_archive" });
    });

    it("sends every tool deferred when the search tool is configured", async () => {
      const { provider, bodies } = anthropic({ toolSearch: "regex" } as Partial<AnthropicMessagesOptions>);
      await invoke(provider, request([tool("records.search", true)]), stream);
      expect(wireTools(bodies[0])).toEqual([
        { name: "records_search", description: "The records.search tool.", input_schema: searchTools[1]!.inputSchema, defer_loading: true },
        { type: "tool_search_tool_regex_20251119", name: "tool_search_tool_regex" }
      ]);
    });

    it("puts the tools cache marker on the last client tool that is not deferred", async () => {
      const { provider, bodies } = anthropic({ toolSearch: "regex", promptCaching: true } as Partial<AnthropicMessagesOptions>);
      await invoke(provider, request(searchTools), stream);
      const tools = wireTools(bodies[0]);
      expect(tools.filter((entry) => entry.cache_control !== undefined).map((entry) => entry.name)).toEqual(["records_lookup"]);
      expect(tools.some((entry) => entry.defer_loading === true && entry.cache_control !== undefined)).toBe(false);
    });

    it("sends no tools cache marker when every client tool is deferred", async () => {
      const { provider, bodies } = anthropic({ toolSearch: "regex", promptCaching: true } as Partial<AnthropicMessagesOptions>);
      await invoke(provider, request([tool("records.search", true)]), stream);
      expect(wireTools(bodies[0]).some((entry) => entry.cache_control !== undefined)).toBe(false);
    });

    it("sends the same body as today when no tool is deferred (control)", async () => {
      const plain = anthropic();
      const configured = anthropic({ toolSearch: "regex" } as Partial<AnthropicMessagesOptions>);
      const tools = [tool("records.lookup"), tool("records.archive", false)];
      await invoke(plain.provider, request(tools), stream);
      await invoke(configured.provider, request(tools), stream);
      expect(configured.bytes[0]).toBe(plain.bytes[0]);
      expect(wireTools(plain.bodies[0]).some((entry) => "defer_loading" in entry || "type" in entry)).toBe(false);
    });
  });
}

describe("Anthropic tool search response and replay", () => {
  const regex = { toolSearch: "regex" } as Partial<AnthropicMessagesOptions>;

  /** One search turn, then the next request with its tool results, sent with `nextTools` by a provider built with `nextOptions`. */
  async function replay(
    stream: boolean,
    turn: Record<string, unknown>[] = SEARCH_TURN,
    { fixture = {}, nextTools = searchTools, nextOptions = regex }: {
      fixture?: StreamFixture; nextTools?: readonly Tool[]; nextOptions?: Partial<AnthropicMessagesOptions>;
    } = {}
  ) {
    const first = anthropic(regex, turn, fixture);
    const { response, events } = await invoke(first.provider, request(searchTools), stream);
    const assistant: Message = { role: "assistant", content: response.content, toolCalls: response.toolCalls ?? [] };
    const results: Message[] = (response.toolCalls ?? []).map((call) => ({ role: "tool", toolCallId: call.id, name: call.name, content: "done" }));
    const second = anthropic(nextOptions);
    await second.provider.generate(request(nextTools, [{ role: "user", content: "Archive record 7." }, assistant, ...results]));
    return { response, events, second, assistant, sent: second.bodies[0]?.messages as Record<string, unknown>[] };
  }

  const rebuiltSearchTurn = {
    role: "assistant",
    content: [
      { type: "text", text: "Let me find a records tool. Found it." },
      { type: "tool_use", id: "toolu_01", name: "records_archive", input: { id: "7" } }
    ]
  };

  it("rebuilds the turn when the next request sends no search tool (control)", async () => {
    const plainTools = [tool("records.lookup"), tool("records.search"), tool("records.archive")];
    const { sent, second } = await replay(false, SEARCH_TURN, { nextTools: plainTools, nextOptions: {} });
    expect(sent[1]).toEqual(rebuiltSearchTurn);
    expect(JSON.stringify(second.bodies[0])).not.toContain("tool_reference");
  });

  it("rebuilds the turn when the next request no longer sends a tool its search found (control)", async () => {
    const { sent, second } = await replay(false, SEARCH_TURN, { nextTools: [tool("records.lookup"), tool("records.search", true)] });
    expect(sent[1]).toEqual(rebuiltSearchTurn);
    expect(JSON.stringify(second.bodies[0])).not.toContain("tool_reference");
  });

  for (const stream of [false, true]) {
    const mode = stream ? "stream" : "generate";

    it(`${mode}: keeps thinking first, with its signature, in a replayed search turn`, async () => {
      const { sent } = await replay(stream, [THINKING, ...SEARCH_TURN]);
      expect(sent[1]).toEqual({ role: "assistant", content: [THINKING, ...SEARCH_TURN] });
      if (!stream) expect(JSON.stringify(sent[1])).toBe(JSON.stringify({ role: "assistant", content: [THINKING, ...SEARCH_TURN] }));
    });

    it(`${mode}: replays a search turn with two client tool calls, each answered once`, async () => {
      const { response, sent } = await replay(stream, TWO_CALL_TURN);
      expect(response.toolCalls?.map((call) => [call.id, call.name])).toEqual([["toolu_01", "records.archive"], ["toolu_02", "records.search"]]);
      expect(sent[1]).toEqual({ role: "assistant", content: TWO_CALL_TURN });
      expect(sent.slice(2).flatMap((entry) => (entry.content as Record<string, unknown>[]).map((block) => block.tool_use_id)))
        .toEqual(["toolu_01", "toolu_02"]);
    });
  }

  it("stream: replays a search turn whose server_tool_use start carries no input", async () => {
    const { sent } = await replay(true, SEARCH_TURN, { fixture: { serverStartWithoutInput: true } });
    expect(sent[1]).toEqual({ role: "assistant", content: SEARCH_TURN });
  });

  it("parses server_tool_use and tool_search_tool_result beside a client tool_use, then replays the turn byte-equal", async () => {
    const { response, second } = await replay(false);
    expect(response.content).toBe("Let me find a records tool. Found it.");
    expect(response.toolCalls?.map((call) => [call.id, call.name, call.arguments])).toEqual([["toolu_01", "records.archive", { id: "7" }]]);
    const messages = second.bodies[0]?.messages as Record<string, unknown>[];
    expect(JSON.stringify(messages[1])).toBe(JSON.stringify({ role: "assistant", content: SEARCH_TURN }));
    // The only tool_result answers the client call; the server search never gets one.
    expect(messages[2]).toEqual({ role: "user", content: [expect.objectContaining({ type: "tool_result", tool_use_id: "toolu_01" })] });
  });

  it("parses the streamed search turn without a tool call for the server block, then replays it", async () => {
    const { response, events, second } = await replay(true);
    expect(response.toolCalls?.map((call) => [call.id, call.name, call.arguments])).toEqual([["toolu_01", "records.archive", { id: "7" }]]);
    // Only the client tool_use (block 4) streams tool-call deltas; the server search (block 1) does not.
    const deltaIndexes = events.flatMap((event) => event.kind === "model.stream.tool_call_delta" ? [event.toolCallDelta?.index] : []);
    expect(deltaIndexes).toEqual([4]);
    const messages = second.bodies[0]?.messages as Record<string, unknown>[];
    expect(messages[1]).toEqual({ role: "assistant", content: SEARCH_TURN });
  });

  it("falls back to the rebuilt turn when the replayed tool call no longer matches the kept blocks (control)", async () => {
    const first = anthropic(regex, SEARCH_TURN);
    const response = await first.provider.generate(request(searchTools));
    const edited = response.toolCalls!.map((call) => ({ ...call, arguments: { id: "8" } }));
    const second = anthropic(regex);
    await second.provider.generate(request(searchTools, [
      { role: "user", content: "Archive record 7." },
      { role: "assistant", content: response.content, toolCalls: edited },
      { role: "tool", toolCallId: "toolu_01", name: "records.archive", content: "archived" }
    ]));
    const messages = second.bodies[0]?.messages as Record<string, unknown>[];
    expect(messages[1]).toEqual({
      role: "assistant",
      content: [
        { type: "text", text: "Let me find a records tool. Found it." },
        { type: "tool_use", id: "toolu_01", name: "records_archive", input: { id: "8" } }
      ]
    });
  });

  it("sends a tool the dropped search had loaded without defer_loading, so the rebuilt call still has its tool", async () => {
    const first = anthropic(regex, SEARCH_TURN);
    const response = await first.provider.generate(request(searchTools));
    const edited = response.toolCalls!.map((call) => ({ ...call, arguments: { id: "8" } }));
    const second = anthropic(regex);
    await second.provider.generate(request(searchTools, [
      { role: "user", content: "Archive record 7." },
      { role: "assistant", content: response.content, toolCalls: edited },
      { role: "tool", toolCallId: "toolu_01", name: "records.archive", content: "archived" }
    ]));
    expect(wireTools(second.bodies[0])).toEqual([
      { name: "records_lookup", description: "The records.lookup tool.", input_schema: searchTools[0]!.inputSchema },
      { name: "records_search", description: "The records.search tool.", input_schema: searchTools[1]!.inputSchema, defer_loading: true },
      expect.objectContaining({ name: "records_archive" }),
      { type: "tool_search_tool_regex_20251119", name: "tool_search_tool_regex" }
    ]);
    expect(wireTools(second.bodies[0])[2]).not.toHaveProperty("defer_loading");
  });

  it("keeps defer_loading on a found tool while its search turn is replayed", async () => {
    const { second } = await replay(false);
    expect(wireTools(second.bodies[0])[2]).toEqual(expect.objectContaining({ name: "records_archive", defer_loading: true }));
  });
});

describe("other providers ignore deferLoading (control)", () => {
  it("Chat Completions sends a deferred tool as a plain function", async () => {
    const bodies: Record<string, unknown>[] = [];
    const fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return Response.json({
        id: "c1", object: "chat.completion", model: "fixture",
        choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "done" } }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }
      });
    });
    const provider = new ChatCompletionsCompatibleProvider({ id: "cc", model: "fixture", baseUrl: "https://fixture.invalid/v1", fetch });
    await provider.generate(request([tool("records.search", true)]));
    const sent = JSON.stringify(bodies[0]?.tools);
    expect(sent).not.toContain("defer_loading");
    expect(sent).not.toContain("deferLoading");
    expect(sent).not.toContain("tool_search_tool");
  });
});
