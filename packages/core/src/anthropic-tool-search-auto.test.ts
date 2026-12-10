import { describe, expect, it, vi } from "vitest";
import { AnthropicMessagesProvider, type AnthropicMessagesOptions, type ModelRequest, type ModelToolSchema } from "./index.js";

// Tool search is on by default on Anthropic Messages: a request with a deferred tool (`deferLoading: true`) and no
// `toolSearch` option adds the regex search tool and sends `defer_loading`, on the models the Claude docs "Tool search
// tool" list (Opus 4.1 and earlier do not support it). An explicit `toolSearch` wins; `toolSearch: false` sends plain tools.

type Tool = ModelToolSchema & { readonly deferLoading?: boolean };
const tool = (name: string, deferLoading?: boolean): Tool => ({
  name,
  description: `The ${name} tool.`,
  inputSchema: { type: "object", properties: { id: { type: "string" } } },
  ...(deferLoading !== undefined ? { deferLoading } : {})
});

const request = (tools: readonly Tool[]): ModelRequest => ({
  agent: { id: "auto-search", name: "Auto search", instructions: "Use a records tool.", model: "test" },
  messages: [{ role: "user", content: "Archive record 7." }],
  modalities: ["text"],
  tools: [...tools] as ModelToolSchema[]
});

function anthropic(model: string, options: Record<string, unknown> = {}) {
  const bytes: string[] = [];
  const fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
    bytes.push(String(init?.body));
    return Response.json({
      id: "msg_1", model, role: "assistant", content: [{ type: "text", text: "done" }],
      stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 }
    });
  });
  const provider = new AnthropicMessagesProvider({
    id: "test", model, authMode: "apiKey", token: () => "unused", fetch, promptCacheTtl: false, contextManagement: false, serverTools: {}, ...options
  } as AnthropicMessagesOptions);
  return { provider, bytes };
}

async function sent(model: string, tools: readonly Tool[], options: Record<string, unknown> = {}): Promise<string> {
  const run = anthropic(model, options);
  await run.provider.generate(request(tools));
  return run.bytes[0]!;
}

const deferred = [tool("records.lookup"), tool("records.search", true), tool("records.archive", true)];
const plain = deferred.map((entry) => tool(entry.name));
const wireTools = (bytes: string) => (JSON.parse(bytes) as { tools: Record<string, unknown>[] }).tools;

const SUPPORTED = [
  "claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5", "claude-opus-5", "claude-sonnet-5", "claude-fable-5-2",
  "claude-mythos-5-1", "claude-mythos-preview", "claude-opus-4-8", "claude-opus-4-7", "claude-opus-4-6", "claude-sonnet-4-6",
  "claude-opus-4-5-20251101", "claude-sonnet-4-5-20250929", "claude-sonnet-4-5", "claude-haiku-4-5-20251001",
  "anthropic.claude-sonnet-4-5-20250929-v1:0", "us.anthropic.claude-opus-4-6-v1", "claude-opus-4-5@20251101"
];
const UNSUPPORTED = [
  "claude-opus-4-1-20250805", "claude-opus-4-20250514", "claude-sonnet-4-20250514", "claude-3-7-sonnet-20250219",
  "claude-3-5-haiku-20241022", "claude-haiku-4-4", "MiniMax-M2", "test"
];

describe("Anthropic tool search on by default", () => {
  for (const model of SUPPORTED) {
    it(`${model}: deferred tools and toolSearch unset send the regex search tool and defer_loading`, async () => {
      // A first request that offers tools caches its prefix: the last tool loaded up front carries the breakpoint.
      expect(wireTools(await sent(model, deferred))).toEqual([
        { name: "records_lookup", description: "The records.lookup tool.", input_schema: deferred[0]!.inputSchema, cache_control: { type: "ephemeral" } },
        { name: "records_search", description: "The records.search tool.", input_schema: deferred[1]!.inputSchema, defer_loading: true },
        { name: "records_archive", description: "The records.archive tool.", input_schema: deferred[2]!.inputSchema, defer_loading: true },
        { type: "tool_search_tool_regex_20251119", name: "tool_search_tool_regex" }
      ]);
    });
  }

  it("no deferred tool: the body is unchanged (control)", async () => {
    const model = "claude-sonnet-4-5";
    const unset = await sent(model, [tool("records.lookup"), tool("records.archive", false)]);
    expect(unset).toBe(await sent(model, [tool("records.lookup"), tool("records.archive")]));
    expect(unset).not.toContain("tool_search_tool");
    expect(unset).not.toContain("defer_loading");
  });

  it("toolSearch: false sends deferred tools as plain tools", async () => {
    const model = "claude-opus-5-5";
    const off = await sent(model, deferred, { toolSearch: false });
    expect(off).toBe(await sent(model, plain));
    expect(off).not.toContain("tool_search_tool");
    expect(off).not.toContain("defer_loading");
  });

  for (const model of UNSUPPORTED) {
    it(`${model}: an unsupported model sends deferred tools as plain tools`, async () => {
      const unset = await sent(model, deferred);
      expect(unset).toBe(await sent(model, plain));
      expect(unset).not.toContain("tool_search_tool");
    });
  }

  it("an explicit toolSearch still wins: bm25 on a supported model, regex on an unlisted one", async () => {
    const bm25 = wireTools(await sent("claude-sonnet-4-5", deferred, { toolSearch: "bm25" }));
    expect(bm25.at(-1)).toEqual({ type: "tool_search_tool_bm25_20251119", name: "tool_search_tool_bm25" });
    const regex = wireTools(await sent("test", deferred, { toolSearch: "regex" }));
    expect(regex.at(-1)).toEqual({ type: "tool_search_tool_regex_20251119", name: "tool_search_tool_regex" });
  });

  it("a toolSearch value other than regex, bm25 or false throws a TypeError", () => {
    for (const toolSearch of ["hosted", true, "", null]) {
      expect(() => anthropic("claude-sonnet-4-5", { toolSearch })).toThrow(TypeError);
    }
  });
});

describe("Anthropic tool search default and the route", () => {
  it("a third-party baseUrl sends plain tools unless toolChoiceControls trusts it", async () => {
    const thirdParty = { baseUrl: "https://gateway.example.invalid/anthropic" };
    const unset = await sent("claude-sonnet-4-5", deferred, thirdParty);
    expect(unset).toBe(await sent("claude-sonnet-4-5", plain, thirdParty));
    expect(unset).not.toContain("tool_search_tool");
    const trusted = wireTools(await sent("claude-sonnet-4-5", deferred, { ...thirdParty, toolChoiceControls: true }));
    expect(trusted.at(-1)).toEqual({ type: "tool_search_tool_regex_20251119", name: "tool_search_tool_regex" });
    const anthropicApi = wireTools(await sent("claude-sonnet-4-5", deferred, { baseUrl: "https://api.anthropic.com" }));
    expect(anthropicApi.at(-1)).toEqual({ type: "tool_search_tool_regex_20251119", name: "tool_search_tool_regex" });
  });
});
