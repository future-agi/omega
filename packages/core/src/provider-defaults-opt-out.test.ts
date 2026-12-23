import { afterEach, describe, expect, it, vi } from "vitest";
import { AnthropicMessagesProvider, createProviderFromModel, runAgent, type ModelRequest } from "./index.js";

// A provider built from a model string takes the opt-outs of `providerDefaults`; `OMEGA_ANTHROPIC_SERVER_TOOLS=off`
// switches the default server tools off for a process; an agent with an empty `tools` list sends no default server tool.

const ANTHROPIC_BODY = { id: "msg", type: "message", role: "assistant", model: "claude-test", content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } };
const OPENAI_BODY = {
  id: "r", object: "response", status: "completed", model: "gpt-5",
  output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] }],
  usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 }
};

function request(agent: Record<string, unknown> = {}, extra: Record<string, unknown> = {}): ModelRequest {
  return {
    agent: { id: "tester", instructions: "test", ...agent },
    messages: [
      { role: "system", content: "Be helpful." },
      { role: "user", content: "go" },
      { role: "assistant", content: "Reading.", toolCalls: [{ id: "t1", name: "read_file", arguments: {} }] },
      { role: "tool", name: "read_file", toolCallId: "t1", content: "file text" },
      { role: "user", content: "and now?" }
    ],
    tools: [{ name: "read_file", description: "Read.", inputSchema: { type: "object", properties: {} } }], modalities: ["text"], ...extra
  } as unknown as ModelRequest;
}

function recorder(body: unknown) {
  const sent: any[] = [];
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    const parsed = JSON.parse(String(init.body));
    sent.push(parsed);
    if (parsed.stream === true && (body as any).type === "message") {
      const events = [
        { type: "message_start", message: { id: "m", model: "claude-test", usage: { input_tokens: 1, output_tokens: 0 } } },
        { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
        { type: "content_block_stop", index: 0 },
        { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } },
        { type: "message_stop" }
      ];
      return new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
    }
    return Response.json(body);
  }) as unknown as typeof fetch;
  return { sent, fetchImpl };
}

const toolNames = (body: any): string[] => (body.tools ?? []).map((tool: any) => tool.name).filter((name: string) => name !== "read_file");
const hasBeta = (body: any): boolean => JSON.stringify(body).includes("context_management");

describe("providerDefaults on a provider built from a model string", () => {
  it("anthropic: unset sends the defaults, false opts out of each", async () => {
    const on = recorder(ANTHROPIC_BODY);
    await createProviderFromModel("anthropic:claude-test", { apiKey: "k", fetch: on.fetchImpl, retry: false, env: {} }).generate(request());
    expect(toolNames(on.sent[0])).toEqual(["web_search", "web_fetch"]);
    expect(hasBeta(on.sent[0])).toBe(true);
    expect(JSON.stringify(on.sent[0])).toContain('"ttl":"1h"');

    const off = recorder(ANTHROPIC_BODY);
    await createProviderFromModel("anthropic:claude-test", {
      apiKey: "k", fetch: off.fetchImpl, retry: false, env: {},
      providerDefaults: { serverTools: false, promptCacheTtl: false, contextManagement: false }
    }).generate(request());
    expect(toolNames(off.sent[0])).toEqual([]);
    expect(hasBeta(off.sent[0])).toBe(false);
    expect(JSON.stringify(off.sent[0])).not.toContain('"ttl"');
  });

  it("anthropic: each field opts out alone", async () => {
    const only = async (field: "serverTools" | "promptCacheTtl" | "contextManagement") => {
      const seen = recorder(ANTHROPIC_BODY);
      await createProviderFromModel("claude:claude-test", { apiKey: "k", fetch: seen.fetchImpl, retry: false, env: {}, providerDefaults: { [field]: false } }).generate(request());
      return seen.sent[0];
    };
    expect(toolNames(await only("serverTools"))).toEqual([]);
    expect(toolNames(await only("promptCacheTtl"))).toEqual(["web_search", "web_fetch"]);
    expect(hasBeta(await only("contextManagement"))).toBe(false);
    expect(JSON.stringify(await only("promptCacheTtl"))).not.toContain('"ttl"');
  });

  it("openai: unset sends a reasoning summary and no tier, and false opts out of the summary", async () => {
    const reasoning = { reasoningEffort: "low" };
    const on = recorder(OPENAI_BODY);
    await createProviderFromModel("openai:gpt-5", { apiKey: "k", fetch: on.fetchImpl, retry: false, env: {} }).generate(request({}, reasoning));
    expect(on.sent[0]).not.toHaveProperty("service_tier");
    expect(on.sent[0].reasoning?.summary).toBe("auto");

    const off = recorder(OPENAI_BODY);
    await createProviderFromModel("openai:gpt-5", {
      apiKey: "k", fetch: off.fetchImpl, retry: false, env: {}, providerDefaults: { serviceTier: false, reasoningSummary: false }
    }).generate(request({}, reasoning));
    expect(off.sent[0].service_tier).toBeUndefined();
    expect(off.sent[0].reasoning?.summary).toBeUndefined();
  });

  it("openai: serviceTier \"priority\" sends the tier beside the defaults, and a hard budget refuses it", async () => {
    const seen = recorder(OPENAI_BODY);
    const provider = createProviderFromModel("openai:gpt-5", { apiKey: "k", fetch: seen.fetchImpl, retry: false, env: {}, providerDefaults: { serviceTier: "priority" } });
    await provider.generate(request({}, { reasoningEffort: "low" }));
    expect(seen.sent[0].service_tier).toBe("priority");
    expect(seen.sent[0].reasoning?.summary).toBe("auto");
    expect(() => provider.hardBudget!.estimateInputTokens(request())).toThrow(/Hard budgets cannot price OpenAI's priority service tier/);
  });

  it("serviceTier \"priority\" adds nothing to another vendor's request", async () => {
    const bodyWith = async (providerDefaults?: { serviceTier: "priority" }) => {
      const seen = recorder(ANTHROPIC_BODY);
      await createProviderFromModel("anthropic:claude-test", { apiKey: "k", fetch: seen.fetchImpl, retry: false, env: {}, ...(providerDefaults !== undefined ? { providerDefaults } : {}) }).generate(request());
      return seen.sent[0];
    };
    expect(await bodyWith({ serviceTier: "priority" })).toEqual(await bodyWith());
  });

  it("refuses an unknown field and any value but false, or \"priority\" for the tier", () => {
    for (const serviceTier of [true, "fast", "flex", ""]) {
      expect(() => createProviderFromModel("openai:gpt-5", { apiKey: "k", providerDefaults: { serviceTier } as never })).toThrow(/serviceTier must be "priority" or false/);
    }
    expect(() => createProviderFromModel("openai:gpt-5", { apiKey: "k", providerDefaults: { reasoningSummary: "priority" } as never })).toThrow(/reasoningSummary must be false/);
    expect(() => createProviderFromModel("anthropic:claude-test", { apiKey: "k", providerDefaults: { serverTools: true } as never })).toThrow(/serverTools must be false/);
    expect(() => createProviderFromModel("anthropic:claude-test", { apiKey: "k", providerDefaults: { nothing: false } as never })).toThrow(/unknown field "nothing"/);
  });

  describe("runAgent", () => {
    afterEach(() => vi.unstubAllGlobals());
    const bodyOf = async (providerDefaults?: Record<string, unknown>) => {
      const seen = recorder(ANTHROPIC_BODY);
      vi.stubGlobal("fetch", seen.fetchImpl);
      vi.stubEnv("ANTHROPIC_API_KEY", "k");
      await runAgent({ id: "a", name: "a", instructions: "x", model: "anthropic:claude-test" } as never, "hi", providerDefaults !== undefined ? { providerDefaults } as never : {});
      return seen.sent[0];
    };
    it("passes providerDefaults to the provider it builds", async () => {
      expect(toolNames(await bodyOf())).toEqual(["web_search", "web_fetch"]);
      expect(toolNames(await bodyOf({ serverTools: false }))).toEqual([]);
    });
  });
});

describe("OMEGA_ANTHROPIC_SERVER_TOOLS", () => {
  afterEach(() => vi.unstubAllEnvs());
  it("off leaves the default server tools out for a provider built directly and from a model string", async () => {
    vi.stubEnv("OMEGA_ANTHROPIC_SERVER_TOOLS", "off");
    const direct = recorder(ANTHROPIC_BODY);
    await new AnthropicMessagesProvider({ id: "p", model: "claude-test", authMode: "apiKey", token: () => "k", fetch: direct.fetchImpl } as never).generate(request());
    expect(toolNames(direct.sent[0])).toEqual([]);
    const fromString = recorder(ANTHROPIC_BODY);
    await createProviderFromModel("anthropic:claude-test", { apiKey: "k", fetch: fromString.fetchImpl, retry: false }).generate(request());
    expect(toolNames(fromString.sent[0])).toEqual([]);
    const withEnv = recorder(ANTHROPIC_BODY);
    vi.unstubAllEnvs();
    await createProviderFromModel("anthropic:claude-test", { apiKey: "k", fetch: withEnv.fetchImpl, retry: false, env: { OMEGA_ANTHROPIC_SERVER_TOOLS: "off" } }).generate(request());
    expect(toolNames(withEnv.sent[0])).toEqual([]);
  });

  it("a serverTools object the caller sets is still sent", async () => {
    vi.stubEnv("OMEGA_ANTHROPIC_SERVER_TOOLS", "off");
    const seen = recorder(ANTHROPIC_BODY);
    await new AnthropicMessagesProvider({ id: "p", model: "claude-test", authMode: "apiKey", token: () => "k", serverTools: { webSearch: {} }, fetch: seen.fetchImpl } as never).generate(request());
    expect(toolNames(seen.sent[0])).toEqual(["web_search"]);
  });

  it("any other value, and no value, keeps the defaults", async () => {
    for (const value of ["on", "", "1"]) {
      vi.stubEnv("OMEGA_ANTHROPIC_SERVER_TOOLS", value);
      const seen = recorder(ANTHROPIC_BODY);
      await new AnthropicMessagesProvider({ id: "p", model: "claude-test", authMode: "apiKey", token: () => "k", fetch: seen.fetchImpl } as never).generate(request());
      expect(toolNames(seen.sent[0]), value).toEqual(["web_search", "web_fetch"]);
    }
  });
});

describe("an agent's tool list and the default server tools", () => {
  const sendWith = async (agent: Record<string, unknown>) => {
    const seen = recorder(ANTHROPIC_BODY);
    await new AnthropicMessagesProvider({ id: "p", model: "claude-test", authMode: "apiKey", token: () => "k", fetch: seen.fetchImpl } as never).generate(request(agent));
    return toolNames(seen.sent[0]);
  };
  it("sends both with no list, with a list of other tools, or with toolAccess all", async () => {
    expect(await sendWith({})).toEqual(["web_search", "web_fetch"]);
    expect(await sendWith({ tools: ["read_file"] })).toEqual(["web_search", "web_fetch"]);
    expect(await sendWith({ toolAccess: "all", tools: [] })).toEqual(["web_search", "web_fetch"]);
  });
  it("sends neither for an empty list", async () => {
    expect(await sendWith({ tools: [] })).toEqual([]);
  });
  it("does not narrow a serverTools object the caller sets", async () => {
    const seen = recorder(ANTHROPIC_BODY);
    await new AnthropicMessagesProvider({ id: "p", model: "claude-test", authMode: "apiKey", token: () => "k", serverTools: { webFetch: {} }, fetch: seen.fetchImpl } as never).generate(request({ tools: [] }));
    expect(toolNames(seen.sent[0])).toEqual(["web_fetch"]);
  });
});
