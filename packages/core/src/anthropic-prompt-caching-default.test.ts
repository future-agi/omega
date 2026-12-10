import { describe, expect, it } from "vitest";
import { AnthropicMessagesProvider, type ModelRequest } from "./index.js";

// Prompt caching is on by default where the route supports it (Anthropic Messages). A first request without tools
// carries no cache markers, so a single tool-less call never pays for a cache write; a request that offers tools (an
// agent loop) or holds an assistant turn marks the last system block, the last tool and the last message block. A route turns it off
// with `promptCaching: false`, an agent with `promptCaching: false`.

const TOOLS = [
  { name: "read_file", description: "Read a file.", inputSchema: { type: "object", properties: {} } },
  { name: "write_file", description: "Write a file.", inputSchema: { type: "object", properties: {} } }
] as unknown as ModelRequest["tools"];

const BODY = {
  id: "msg_cache",
  model: "claude-test",
  content: [{ type: "text", text: "ok" }],
  usage: { input_tokens: 10, output_tokens: 2, cache_read_input_tokens: 900, cache_creation_input_tokens: 40 }
};

const agent = (extra: Record<string, unknown> = {}) =>
  ({ id: "tester", instructions: "test", ...extra }) as unknown as ModelRequest["agent"];

function firstRequest(agentSpec = agent()): ModelRequest {
  return {
    agent: agentSpec,
    messages: [{ role: "system", content: "Be helpful." }, { role: "user", content: "go" }],
    tools: TOOLS,
    modalities: ["text"]
  };
}

function laterRequest(agentSpec = agent()): ModelRequest {
  return {
    agent: agentSpec,
    messages: [
      { role: "system", content: "Be helpful." },
      { role: "user", content: "go" },
      { role: "assistant", content: "Reading.", toolCalls: [{ id: "t1", name: "read_file", arguments: {} }] },
      { role: "tool", name: "read_file", toolCallId: "t1", content: "file text" },
      { role: "user", content: "and now?" }
    ],
    tools: TOOLS,
    modalities: ["text"]
  } as unknown as ModelRequest;
}

function provider(options: { promptCaching?: boolean } = {}) {
  const sent: any[] = [];
  const instance = new AnthropicMessagesProvider({
    id: "anthropic-cache-default",
    model: "claude-test",
    authMode: "apiKey",
    token: () => "sk-ant-api03-x",
    promptCacheTtl: false, contextManagement: false, serverTools: {},
    ...options,
    fetch: (async (_url: string, init: RequestInit) => {
      sent.push(JSON.parse(String(init.body)));
      return new Response(JSON.stringify(BODY), { status: 200, headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch
  });
  return { instance, sent };
}

const markers = (body: unknown): number => (JSON.stringify(body).match(/"cache_control"/g) ?? []).length;

describe("Anthropic prompt caching is on by default", () => {
  it("a conversation's first request without tools carries no cache markers", async () => {
    const { instance, sent } = provider();
    await instance.generate({ ...firstRequest(), tools: [] });
    expect(markers(sent[0])).toBe(0);
  });

  it("a first request that offers tools (an agent loop) marks the last system block, the last tool and the last message block", async () => {
    const { instance, sent } = provider();
    await instance.generate(firstRequest());
    const body = sent[0];
    expect(body.system.at(-1).cache_control).toEqual({ type: "ephemeral" });
    expect(body.tools.at(-1).cache_control).toEqual({ type: "ephemeral" });
    expect(body.tools[0].cache_control).toBeUndefined();
    expect(markers(body)).toBe(3);
  });

  it("a later request marks the last system block, the last tool and the last message block (3 markers)", async () => {
    const { instance, sent } = provider();
    await instance.generate(laterRequest());
    const body = sent[0];
    expect(body.system.at(-1).cache_control).toEqual({ type: "ephemeral" });
    expect(body.tools.at(-1).cache_control).toEqual({ type: "ephemeral" });
    expect(body.tools[0].cache_control).toBeUndefined();
    const last = body.messages.at(-1);
    const lastBlock = Array.isArray(last.content) ? last.content.at(-1) : undefined;
    expect(lastBlock?.cache_control).toEqual({ type: "ephemeral" });
    expect(markers(body)).toBe(3);
  });

  it("a turn that adds more than 20 blocks also marks the previous turn's end (4 markers)", async () => {
    const { instance, sent } = provider();
    const calls = Array.from({ length: 11 }, (_, i) => ({ id: `t${i}`, name: "read_file", arguments: {} }));
    await instance.generate({ ...firstRequest(), messages: [{ role: "system", content: "Be helpful." }, { role: "user", content: "go" },
      { role: "assistant", content: "", toolCalls: calls }, ...calls.map((call) => ({ role: "tool", name: "read_file", toolCallId: call.id, content: "file text" }))] } as unknown as ModelRequest);
    const body = sent[0];
    expect(body.messages[0].content.at(-1).cache_control).toEqual({ type: "ephemeral" });
    expect(body.messages.at(-1).content.at(-1).cache_control).toEqual({ type: "ephemeral" });
    expect(markers(body)).toBe(4);
  });

  it("a last message given as plain text keeps its text when it becomes a marked block", async () => {
    const { instance, sent } = provider();
    await instance.generate(laterRequest());
    const last = sent[0].messages.at(-1);
    expect(JSON.stringify(last)).toContain("and now?");
  });

  it("the route turns it off with promptCaching: false", async () => {
    const { instance, sent } = provider({ promptCaching: false });
    await instance.generate(laterRequest());
    expect(markers(sent[0])).toBe(0);
  });

  it("an agent turns it off with promptCaching: false", async () => {
    const { instance, sent } = provider();
    await instance.generate(laterRequest(agent({ promptCaching: false })));
    expect(markers(sent[0])).toBe(0);
  });

  it("an explicit promptCaching: true still marks from the first request", async () => {
    const { instance, sent } = provider({ promptCaching: true });
    await instance.generate({ ...firstRequest(), tools: [] });
    expect(markers(sent[0])).toBeGreaterThanOrEqual(2);
  });

  it("cache reads and writes show in the reported usage", async () => {
    const { instance } = provider();
    const response = await instance.generate(laterRequest());
    expect(response.usage?.cacheReadInputTokens).toBe(900);
    expect(response.usage?.cacheWriteInputTokens).toBe(40);
  });
});
