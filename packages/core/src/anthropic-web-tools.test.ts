import { describe, expect, it, vi } from "vitest";
import {
  AnthropicMessagesProvider,
  type AnthropicMessagesOptions,
  type Message,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelToolSchema
} from "./index.js";

// Anthropic's server-side web search and web fetch on Anthropic Messages. Wire shapes follow the Claude docs "Web search
// tool", "Web fetch tool" and "Server tools": tool types `web_search_20250305` (basic) / `web_search_20260209` /
// `web_search_20260318` and `web_fetch_20250910` (basic) / `web_fetch_20260209` / `web_fetch_20260309` /
// `web_fetch_20260318`, names `web_search` / `web_fetch`, no beta header, `server_tool_use` plus `web_search_tool_result`
// / `web_fetch_tool_result` blocks sent back exactly as received, text `citations` (streamed as `citations_delta`),
// `usage.server_tool_use.web_search_requests` / `web_fetch_requests`, and $10 per 1,000 searches.

const tool = (name: string): ModelToolSchema => ({
  name,
  description: `The ${name} tool.`,
  inputSchema: { type: "object", properties: { id: { type: "string" } } }
});

function request(tools: readonly ModelToolSchema[] = [], messages?: Message[]): ModelRequest {
  return {
    agent: { id: "web", name: "Web", instructions: "Answer with sources.", model: "test" },
    messages: messages ?? [{ role: "user", content: "When was Claude Shannon born?" }],
    modalities: ["text"],
    tools: [...tools]
  };
}

const SEARCH_RESULT = {
  type: "web_search_tool_result",
  tool_use_id: "srvtoolu_01",
  content: [{ type: "web_search_result", url: "https://en.wikipedia.org/wiki/Claude_Shannon", title: "Claude Shannon", encrypted_content: "EqgfCioIARgB", page_age: "April 30, 2025" }]
};
const CITATION = {
  type: "web_search_result_location",
  url: "https://en.wikipedia.org/wiki/Claude_Shannon",
  title: "Claude Shannon",
  encrypted_index: "Eo8BCioIAhgB",
  cited_text: "Claude Elwood Shannon (April 30, 1916 - February 24, 2001)"
};
const SEARCH_TURN: Record<string, unknown>[] = [
  { type: "text", text: "I'll search for that." },
  { type: "server_tool_use", id: "srvtoolu_01", name: "web_search", input: { query: "claude shannon birth date" } },
  SEARCH_RESULT,
  { type: "text", text: "Claude Shannon was born on April 30, 1916.", citations: [CITATION] }
];
const FETCH_TURN: Record<string, unknown>[] = [
  { type: "server_tool_use", id: "srvtoolu_02", name: "web_fetch", input: { url: "https://example.com/article" } },
  {
    type: "web_fetch_tool_result",
    tool_use_id: "srvtoolu_02",
    content: {
      type: "web_fetch_result",
      url: "https://example.com/article",
      content: { type: "document", source: { type: "text", media_type: "text/plain", data: "Full text" }, title: "Article Title", citations: { enabled: true } },
      retrieved_at: "2025-08-25T10:30:00Z"
    }
  },
  { type: "tool_use", id: "toolu_01", name: "notes_save", input: { id: "7" } }
];
const SEARCH_USAGE = { input_tokens: 10, output_tokens: 5, server_tool_use: { web_search_requests: 1 } };

function sse(events: readonly Record<string, unknown>[]): Response {
  return new Response(events.map((event) => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" }
  });
}

/** The SSE events for a turn, as the docs' streaming sections show them: text and citations arrive as deltas. */
function turnEvents(blocks: readonly Record<string, unknown>[], stopReason: string, usage: Record<string, unknown>): Record<string, unknown>[] {
  const events: Record<string, unknown>[] = [
    { type: "message_start", message: { id: "msg_1", model: "test", usage: { input_tokens: usage.input_tokens, output_tokens: 0 } } }
  ];
  blocks.forEach((block, index) => {
    if (block.type === "text") {
      const cited = Array.isArray(block.citations);
      events.push({ type: "content_block_start", index, content_block: { type: "text", text: "", ...(cited ? { citations: [] } : {}) } });
      for (const citation of cited ? block.citations as unknown[] : []) {
        events.push({ type: "content_block_delta", index, delta: { type: "citations_delta", citation } });
      }
      events.push({ type: "content_block_delta", index, delta: { type: "text_delta", text: block.text } });
    } else if (block.type === "server_tool_use" || block.type === "tool_use") {
      events.push({ type: "content_block_start", index, content_block: { type: block.type, id: block.id, name: block.name, input: {} } });
      events.push({ type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: JSON.stringify(block.input) } });
    } else {
      events.push({ type: "content_block_start", index, content_block: block });
    }
    events.push({ type: "content_block_stop", index });
  });
  const { input_tokens: _input, ...rest } = usage;
  events.push({ type: "message_delta", delta: { stop_reason: stopReason }, usage: rest });
  events.push({ type: "message_stop" });
  return events;
}

function anthropic(
  options: Record<string, unknown> = {},
  content: Record<string, unknown>[] = [{ type: "text", text: "done" }],
  reply: { stopReason?: string; usage?: Record<string, unknown> } = {}
) {
  const bodies: Record<string, unknown>[] = [];
  const bytes: string[] = [];
  const headers: Record<string, string>[] = [];
  const stopReason = reply.stopReason ?? (content.some((block) => block.type === "tool_use") ? "tool_use" : "end_turn");
  const usage = reply.usage ?? { input_tokens: 1, output_tokens: 1 };
  const fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
    const serialized = String(init?.body);
    bytes.push(serialized);
    headers.push({ ...(init?.headers as Record<string, string>) });
    const body = JSON.parse(serialized) as Record<string, unknown>;
    bodies.push(body);
    if (body.stream) return sse(turnEvents(content, stopReason, usage));
    return Response.json({ id: "msg_1", model: "test", role: "assistant", content, stop_reason: stopReason, usage });
  });
  const provider = new AnthropicMessagesProvider({
    id: "test", model: "test", authMode: "apiKey", token: () => "unused", fetch, promptCacheTtl: false, contextManagement: false, serverTools: {}, ...options
  } as AnthropicMessagesOptions);
  return { provider, bodies, bytes, headers };
}

async function invoke(provider: ModelProvider, input: ModelRequest, stream: boolean): Promise<ModelResponse> {
  if (!stream) return provider.generate(input);
  let response: ModelResponse | undefined;
  for await (const event of provider.stream!(input)) {
    if (event.kind === "model.stream.completed") response = event.response;
  }
  return response!;
}

const wireTools = (body: Record<string, unknown> | undefined) => body?.tools as Record<string, unknown>[] | undefined;
const webSearch = { serverTools: { webSearch: {} } };

for (const stream of [false, true]) {
  const mode = stream ? "stream" : "generate";

  describe(`Anthropic ${mode} web tools request`, () => {
    it("(control) sends no server tool and the same bytes without serverTools", async () => {
      const plain = anthropic();
      const unset = anthropic({ serverTools: undefined });
      await invoke(plain.provider, request([tool("notes.save")]), stream);
      await invoke(unset.provider, request([tool("notes.save")]), stream);
      // serverTools: {} is the opt-out; an undefined serverTools now means the default-on web tools.
      expect(plain.bytes[0]).not.toMatch(/web_search|web_fetch/);
      expect(unset.bytes[0]).toMatch(/web_search/);
      expect(unset.bytes[0]).toMatch(/web_fetch/);
    });

    it("adds the basic web search tool after the caller's tools, with no cache_control", async () => {
      const { provider, bodies } = anthropic({ ...webSearch, promptCaching: true });
      await invoke(provider, request([tool("notes.save")]), stream);
      const tools = wireTools(bodies[0])!;
      expect(tools.map((entry) => entry.name)).toEqual(["notes_save", "web_search"]);
      expect(tools[0]!.cache_control).toEqual({ type: "ephemeral" });
      expect(tools[1]).toEqual({ type: "web_search_20250305", name: "web_search" });
    });

    it("maps every option field one-to-one onto the documented snake_case fields", async () => {
      const { provider, bodies } = anthropic({
        serverTools: {
          webSearch: {
            version: "20260318", maxUses: 3, allowedDomains: ["en.wikipedia.org"], allowedCallers: ["direct"],
            userLocation: { city: "San Francisco", region: "California", country: "US", timezone: "America/Los_Angeles" }
          },
          webFetch: { version: "20260309", maxUses: 2, blockedDomains: ["example.net"], citations: { enabled: true }, maxContentTokens: 50000 }
        }
      });
      await invoke(provider, request(), stream);
      expect(wireTools(bodies[0])).toEqual([
        {
          type: "web_search_20260318", name: "web_search", max_uses: 3, allowed_domains: ["en.wikipedia.org"], allowed_callers: ["direct"],
          user_location: { type: "approximate", city: "San Francisco", region: "California", country: "US", timezone: "America/Los_Angeles" }
        },
        // A 20260209+ version without allowedCallers is called directly (r2).
        { type: "web_fetch_20260309", name: "web_fetch", max_uses: 2, blocked_domains: ["example.net"], allowed_callers: ["direct"], citations: { enabled: true }, max_content_tokens: 50000 }
      ]);
      expect(bodies[0]!.tool_choice).toBeUndefined();
    });

    it("sends the basic web fetch tool and no anthropic-beta header", async () => {
      const { provider, bodies, headers } = anthropic({ serverTools: { webFetch: {} } });
      await invoke(provider, request(), stream);
      expect(wireTools(bodies[0])).toEqual([{ type: "web_fetch_20250910", name: "web_fetch" }]);
      expect(Object.keys(headers[0]!).map((name) => name.toLowerCase())).not.toContain("anthropic-beta");
    });

    it("refuses a caller tool whose wire name is a configured server tool's", async () => {
      const { provider, bodies } = anthropic(webSearch);
      await expect(invoke(provider, request([tool("web.search")]), stream)).rejects.toThrow(/web_search/);
      expect(bodies).toHaveLength(0);
    });
  });

  describe(`Anthropic ${mode} web tools turns`, () => {
    it("keeps a text turn with search blocks and citations, reports {url, title} and the search count, and sends it back unchanged", async () => {
      const first = anthropic(webSearch, SEARCH_TURN, { usage: SEARCH_USAGE });
      const response = await invoke(first.provider, request(), stream);
      expect(response.content).toBe("I'll search for that.Claude Shannon was born on April 30, 1916.");
      expect(response.metadata?.citations).toEqual([{ url: CITATION.url, title: CITATION.title }]);
      expect(JSON.stringify(response.metadata?.citations)).not.toMatch(/cited_text|encrypted|1916/);
      expect(response.metadata?.serverToolUse).toEqual({ webSearchRequests: 1 });
      const next = anthropic(webSearch);
      await invoke(next.provider, request([], [
        { role: "user", content: "When was Claude Shannon born?" },
        { role: "assistant", content: response.content, metadata: response.metadata },
        { role: "user", content: "And where?" }
      ]), stream);
      const messages = next.bodies[0]!.messages as Record<string, unknown>[];
      expect(messages[1]).toEqual({ role: "assistant", content: SEARCH_TURN });
    });

    it("keeps a fetch turn that ends in a client tool call and sends it back unchanged", async () => {
      const first = anthropic({ serverTools: { webFetch: {} } }, FETCH_TURN, { usage: { input_tokens: 10, output_tokens: 5, server_tool_use: { web_fetch_requests: 1 } } });
      const response = await invoke(first.provider, request([tool("notes.save")]), stream);
      expect(response.toolCalls?.map((call) => call.name)).toEqual(["notes.save"]);
      expect(response.metadata?.serverToolUse).toEqual({ webFetchRequests: 1 });
      const next = anthropic({ serverTools: { webFetch: {} } });
      await invoke(next.provider, request([tool("notes.save")], [
        { role: "user", content: "Save the article." },
        { role: "assistant", content: response.content, toolCalls: response.toolCalls! },
        { role: "tool", toolCallId: "toolu_01", name: "notes.save", content: "saved" }
      ]), stream);
      const messages = next.bodies[0]!.messages as Record<string, unknown>[];
      expect(messages[1]).toEqual({ role: "assistant", content: FETCH_TURN });
    });

    it("a paused turn that ran web_search carries the paused key, the search counts and citations, and no provider-turn key", async () => {
      const { provider } = anthropic(webSearch, SEARCH_TURN, { stopReason: "pause_turn", usage: SEARCH_USAGE });
      const response = await invoke(provider, request(), stream);
      expect(response.toolCalls).toBeUndefined();
      expect(response.decline).toBeUndefined();
      expect(response.metadata?.omegaPausedTurn).toEqual(SEARCH_TURN);
      expect(response.metadata?.omegaProviderTurn).toBeUndefined();
      expect(response.metadata?.serverToolUse).toEqual({ webSearchRequests: 1 });
      expect(response.metadata?.citations).toEqual([{ url: CITATION.url, title: CITATION.title }]);
    });

    it("a paused web_search turn at the tail goes back unchanged, with its citations", async () => {
      const first = anthropic(webSearch, SEARCH_TURN, { stopReason: "pause_turn", usage: SEARCH_USAGE });
      const response = await invoke(first.provider, request(), stream);
      const next = anthropic(webSearch);
      await invoke(next.provider, request([], [
        { role: "user", content: "When was Claude Shannon born?" },
        { role: "assistant", content: response.content, metadata: response.metadata }
      ]), stream);
      const messages = next.bodies[0]!.messages as Record<string, unknown>[];
      expect(messages[1]).toEqual({ role: "assistant", content: SEARCH_TURN });
    });

    it("the same paused web_search turn mid-history goes back as text only", async () => {
      const first = anthropic(webSearch, SEARCH_TURN, { stopReason: "pause_turn", usage: SEARCH_USAGE });
      const response = await invoke(first.provider, request(), stream);
      const next = anthropic(webSearch);
      await invoke(next.provider, request([], [
        { role: "user", content: "When was Claude Shannon born?" },
        { role: "assistant", content: response.content, metadata: response.metadata },
        { role: "assistant", content: "Done." },
        { role: "user", content: "And where?" }
      ]), stream);
      const sent = next.bytes[0]!;
      expect(sent).not.toContain("server_tool_use");
      expect(sent).not.toContain("web_search_tool_result");
      expect(sent).not.toContain("encrypted_index");
      expect(sent).toContain("I'll search for that.");
    });
  });
}

describe("Anthropic web tools options", () => {
  const build = (serverTools: unknown) => () => anthropic({ serverTools });

  it("throws a TypeError for a malformed option when the provider is built", () => {
    for (const bad of [
      true, [], { webSearch: true }, { webSearch: { maxResults: 3 } },
      { webSearch: { version: "20250910" } }, { webFetch: { version: "20250305" } }, { webSearch: { maxUses: 0 } },
      { webSearch: { maxUses: 1.5 } }, { webSearch: { allowedDomains: ["a.com"], blockedDomains: ["b.com"] } },
      { webSearch: { allowedDomains: "a.com" } }, { webSearch: { allowedDomains: [""] } }, { webSearch: { userLocation: {} } },
      { webSearch: { userLocation: { city: 1 } } }, { webSearch: { userLocation: { type: "approximate", city: "Paris" } } },
      { webSearch: { citations: { enabled: true } } }, { webFetch: { userLocation: { city: "Paris" } } },
      { webFetch: { citations: true } }, { webFetch: { citations: { enabled: "yes" } } }, { webFetch: { maxContentTokens: 0 } },
      { webFetch: { allowedCallers: [] } }, { codeExecution: false }, { webSearch: {}, codeExecution: { container: "" } }
    ]) {
      expect(build(bad), JSON.stringify(bad)).toThrow(TypeError);
    }
  });

  it("reads own fields only: a serverTools, webSearch or maxUses value on Object.prototype is never read", async () => {
    for (const [key, value] of [["serverTools", { webSearch: {} }], ["webSearch", {}], ["maxUses", 0]] as const) {
      Object.defineProperty(Object.prototype, key, { value, configurable: true, writable: true });
      try {
        const unset = anthropic();
        await unset.provider.generate(request());
        expect(wireTools(unset.bodies[0]), key).toBeUndefined();
        const absent = anthropic({ serverTools: undefined });
        await absent.provider.generate(request());
        expect(wireTools(absent.bodies[0]), key).toEqual([{ type: "web_search_20250305", name: "web_search" }, { type: "web_fetch_20250910", name: "web_fetch" }]);
        const set = anthropic({ serverTools: { webFetch: {} } });
        await set.provider.generate(request());
        expect(wireTools(set.bodies[0]), key).toEqual([{ type: "web_fetch_20250910", name: "web_fetch" }]);
      } finally {
        delete (Object.prototype as Record<string, unknown>)[key];
      }
    }
  });

  it("a hard spend budget refuses server web tools, whose search fee and fetched pages no estimate covers", () => {
    for (const serverTools of [{ webSearch: {} }, { webFetch: {} }]) {
      const { provider } = anthropic({ serverTools });
      expect(() => provider.hardBudget.estimateInputTokens(request())).toThrow(/Hard budgets cannot price Anthropic's server tools/);
    }
  });

  it("(control) a hard spend budget estimates as before without serverTools", () => {
    const { provider } = anthropic();
    expect(provider.hardBudget.estimateInputTokens(request())).toBeGreaterThan(0);
  });
});

// r2. Docs, "Web search tool" > Dynamic filtering: "on `web_search_20260209` and later, the tool's `allowed_callers`
// field defaults to `["code_execution_20260120"]` ... To call web search directly, without dynamic filtering, set
// `allowed_callers: ["direct"]`. Models that don't support programmatic tool calling require this setting. Without it,
// the API returns a 400 error". Code-execution callers would also need the `code_execution`, `bash_code_execution` and
// `text_editor_code_execution` blocks and the response's `container` id sent back, so this slice refuses them.
const SEARCH_ERROR_TURN: Record<string, unknown>[] = [
  { type: "server_tool_use", id: "srvtoolu_03", name: "web_search", input: { query: "q" } },
  { type: "web_search_tool_result", tool_use_id: "srvtoolu_03", content: { type: "web_search_tool_result_error", error_code: "max_uses_exceeded" } },
  { type: "server_tool_use", id: "srvtoolu_04", name: "web_fetch", input: { url: "https://example.com/private" } },
  { type: "web_fetch_tool_result", tool_use_id: "srvtoolu_04", content: { type: "web_fetch_tool_result_error", error_code: "url_not_accessible" } },
  { type: "text", text: "I could not search further." }
];

for (const stream of [false, true]) {
  const mode = stream ? "stream" : "generate";

  describe(`Anthropic ${mode} web tools r2: allowed_callers and error codes`, () => {
    it("sends allowed_callers [\"direct\"] by default on every 20260209+ version", async () => {
      for (const version of ["20260209", "20260318"]) {
        const { provider, bodies } = anthropic({ serverTools: { webSearch: { version } } });
        await invoke(provider, request(), stream);
        expect(wireTools(bodies[0]), version).toEqual([{ type: `web_search_${version}`, name: "web_search", allowed_callers: ["direct"] }]);
      }
      for (const version of ["20260209", "20260309", "20260318"]) {
        const { provider, bodies } = anthropic({ serverTools: { webFetch: { version } } });
        await invoke(provider, request(), stream);
        expect(wireTools(bodies[0]), version).toEqual([{ type: `web_fetch_${version}`, name: "web_fetch", allowed_callers: ["direct"] }]);
      }
    });

    it("passes an explicit allowedCallers [\"direct\"] through, on a basic version too", async () => {
      const { provider, bodies } = anthropic({ serverTools: { webSearch: { allowedCallers: ["direct"] }, webFetch: { version: "20260209", allowedCallers: ["direct"] } } });
      await invoke(provider, request(), stream);
      expect(wireTools(bodies[0])).toEqual([
        { type: "web_search_20250305", name: "web_search", allowed_callers: ["direct"] },
        { type: "web_fetch_20260209", name: "web_fetch", allowed_callers: ["direct"] }
      ]);
    });

    it("(control) basic versions send no allowed_callers by default", async () => {
      const { provider, bodies } = anthropic({ serverTools: { webSearch: {}, webFetch: {} } });
      await invoke(provider, request(), stream);
      expect(wireTools(bodies[0])).toEqual([{ type: "web_search_20250305", name: "web_search" }, { type: "web_fetch_20250910", name: "web_fetch" }]);
    });

    it("reports web_search / web_fetch error codes in metadata.serverToolErrors, never content", async () => {
      const { provider } = anthropic({ serverTools: { webSearch: {}, webFetch: {} } }, SEARCH_ERROR_TURN);
      const response = await invoke(provider, request(), stream);
      expect(response.metadata?.serverToolErrors).toEqual([
        { tool: "web_search", errorCode: "max_uses_exceeded" },
        { tool: "web_fetch", errorCode: "url_not_accessible" }
      ]);
      expect(JSON.stringify(response.metadata?.serverToolErrors)).not.toMatch(/srvtoolu|example\.com|query/);
    });

    it("(control) a turn with no error block reports no serverToolErrors", async () => {
      const { provider } = anthropic(webSearch, SEARCH_TURN, { usage: SEARCH_USAGE });
      const response = await invoke(provider, request(), stream);
      expect(response.metadata?.serverToolErrors).toBeUndefined();
    });
  });
}

describe("Anthropic web tools r2 options", () => {
  it("refuses a code-execution caller with a TypeError: this slice calls the web tools directly only", () => {
    for (const serverTools of [
      { webSearch: { version: "20260209", allowedCallers: ["code_execution_20260120"] } },
      { webFetch: { version: "20260318", allowedCallers: ["direct", "code_execution_20260120"] } },
      { webSearch: { allowedCallers: ["code_execution_20260120"] } }
    ]) {
      expect(() => anthropic({ serverTools }), JSON.stringify(serverTools)).toThrow(TypeError);
      expect(() => anthropic({ serverTools }), JSON.stringify(serverTools)).toThrow(/allowedCallers/);
    }
  });

  // Docs, "Citations" > Streaming support: "citations arrive as a `citations_delta` delta type inside
  // `content_block_delta` events. Each delta contains a single citation to add to the `citations` list on the current
  // `text` content block." A citations_delta on any other block has no documented place, so it is dropped.
  it("(control) a citations_delta on a non-text block is dropped and the turn is kept as streamed", async () => {
    const events: Record<string, unknown>[] = [
      { type: "message_start", message: { id: "msg_1", model: "test", usage: { input_tokens: 1, output_tokens: 0 } } },
      { type: "content_block_start", index: 0, content_block: { type: "server_tool_use", id: "srvtoolu_01", name: "web_search", input: {} } },
      { type: "content_block_delta", index: 0, delta: { type: "citations_delta", citation: CITATION } },
      { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "{\"query\":\"q\"}" } },
      { type: "content_block_stop", index: 0 },
      { type: "content_block_start", index: 1, content_block: SEARCH_RESULT },
      { type: "content_block_stop", index: 1 },
      { type: "content_block_start", index: 2, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 2, delta: { type: "text_delta", text: "Done." } },
      { type: "content_block_stop", index: 2 },
      { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
      { type: "message_stop" }
    ];
    const fetch = vi.fn(async () => sse(events));
    const provider = new AnthropicMessagesProvider({
      id: "test", model: "test", authMode: "apiKey", token: () => "unused", fetch, serverTools: { webSearch: {} }
    } as AnthropicMessagesOptions);
    const response = await invoke(provider, request(), true);
    expect(response.metadata?.citations).toBeUndefined();
    expect((response.metadata?.omegaProviderTurn as { anthropic: { content: unknown } }).anthropic.content).toEqual([
      { type: "server_tool_use", id: "srvtoolu_01", name: "web_search", input: { query: "q" } },
      SEARCH_RESULT,
      { type: "text", text: "Done." }
    ]);
  });
});
