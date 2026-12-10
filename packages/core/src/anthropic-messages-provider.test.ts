import { describe, expect, it } from "vitest";
import {
  AnthropicMessagesProvider,
  type ModelRequest,
  type ModelStreamEvent
} from "./index.js";

const AGENT = { id: "tester", instructions: "test" } as unknown as ModelRequest["agent"];

function request(text: string): ModelRequest {
  return {
    agent: AGENT,
    messages: [
      { role: "system", content: "House rules." },
      { role: "user", content: text }
    ],
    tools: [],
    modalities: ["text"]
  };
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
}

function sseResponse(events: readonly unknown[]): Response {
  const text = events.map((event) => `event: ${(event as { type?: string }).type ?? "message"}\ndata: ${JSON.stringify(event)}\n\n`).join("");
  return new Response(text, { status: 200, headers: { "content-type": "text/event-stream" } });
}

const MESSAGE_BODY = {
  id: "msg_1",
  model: "claude-test",
  content: [{ type: "text", text: "hello world" }],
  usage: { input_tokens: 5, output_tokens: 2 }
};

describe("AnthropicMessagesProvider — auth branches (guardrail e)", () => {
  it("oauth mode sends the token as Bearer and adds no other auth or identity header and no system text", async () => {
    let captured: { url: string; init: RequestInit } | undefined;
    const provider = new AnthropicMessagesProvider({
      id: "anthropic",
      model: "claude-test",
      authMode: "oauth", promptCacheTtl: false, contextManagement: false, serverTools: {},
      token: () => "sk-ant-oat01-SECRETVALUE",
      clientVersion: "9.9.9",
      fetch: (async (url: string, init: RequestInit) => {
        captured = { url: String(url), init };
        return jsonResponse(MESSAGE_BODY);
      }) as unknown as typeof fetch
    });

    const res = await provider.generate(request("hi"));
    expect(res.content).toBe("hello world");

    const headers = captured!.init.headers as Record<string, string>;
    expect(headers.authorization).toBe("Bearer sk-ant-oat01-SECRETVALUE");
    expect(headers["x-api-key"]).toBeUndefined();
    expect(headers["anthropic-beta"]).toBeUndefined();
    expect(headers["user-agent"]).toBeUndefined();
    expect(headers["anthropic-version"]).toBe("2023-06-01");

    const body = JSON.parse(String(captured!.init.body)) as { system: { text: string }[] };
    // The agent's own house rules are the only system text.
    expect(body.system).toEqual([{ type: "text", text: "House rules." }]);
    expect(provider.usesImpersonationSystemBlock).toBe(false);
  });

  it("api-key mode sends x-api-key and no bearer, beta or user-agent header", async () => {
    let captured: { init: RequestInit } | undefined;
    const provider = new AnthropicMessagesProvider({
      id: "anthropic",
      model: "claude-test",
      authMode: "apiKey", promptCacheTtl: false, contextManagement: false, serverTools: {},
      token: () => "sk-ant-api03-SECRETKEY",
      fetch: (async (_url: string, init: RequestInit) => {
        captured = { init };
        return jsonResponse(MESSAGE_BODY);
      }) as unknown as typeof fetch
    });

    await provider.generate(request("hi"));

    const headers = captured!.init.headers as Record<string, string>;
    expect(headers["x-api-key"]).toBe("sk-ant-api03-SECRETKEY");
    expect(headers.authorization).toBeUndefined();
    expect(headers["anthropic-beta"]).toBeUndefined();
    expect(headers["user-agent"]).toBeUndefined();

    const body = JSON.parse(String(captured!.init.body)) as { system?: { text: string }[] };
    expect(body.system).toEqual([{ type: "text", text: "House rules." }]);
    expect(provider.usesImpersonationSystemBlock).toBe(false);
  });

  it("serializes per-request reasoning effort as adaptive thinking effort", async () => {
    let sentBody: any;
    const provider = new AnthropicMessagesProvider({
      id: "anthropic",
      model: "claude-opus-4-8",
      authMode: "apiKey", promptCacheTtl: false, contextManagement: false, serverTools: {},
      token: () => "sk-ant-api03-SECRETKEY",
      fetch: (async (_url: string, init: RequestInit) => {
        sentBody = JSON.parse(String(init.body));
        return jsonResponse(MESSAGE_BODY);
      }) as unknown as typeof fetch
    });

    await provider.generate({ ...request("hard problem"), reasoningEffort: "xhigh", temperature: 0.2 });

    expect(sentBody.thinking).toEqual({ type: "adaptive" });
    expect(sentBody.output_config).toEqual({ effort: "xhigh" });
    expect(sentBody.temperature).toBeUndefined();
  });
});

describe("AnthropicMessagesProvider — refresh-on-401 (guardrail f)", () => {
  it("retries once after a 401 then succeeds with the rotated token", async () => {
    let token = "stale";
    let calls = 0;
    const provider = new AnthropicMessagesProvider({
      id: "anthropic",
      model: "claude-test",
      authMode: "oauth", promptCacheTtl: false, contextManagement: false, serverTools: {},
      token: () => token,
      onUnauthorized: () => {
        token = "fresh";
      },
      fetch: (async (_url: string, init: RequestInit) => {
        calls += 1;
        const headers = init.headers as Record<string, string>;
        if (headers.authorization === "Bearer stale") {
          return new Response("unauthorized", { status: 401 });
        }
        return jsonResponse(MESSAGE_BODY);
      }) as unknown as typeof fetch
    });

    const res = await provider.generate(request("hi"));
    expect(res.content).toBe("hello world");
    expect(calls).toBe(2);
  });

  it("coalesces concurrent 401s behind one refresh and retries every call with the rotated token", async () => {
    let token = "stale";
    let refreshCalls = 0;
    let initialCalls = 0;
    let markInitialCallsComplete: (() => void) | undefined;
    const initialCallsComplete = new Promise<void>((resolve) => {
      markInitialCallsComplete = resolve;
    });
    let releaseRefresh: (() => void) | undefined;
    const refreshReleased = new Promise<void>((resolve) => {
      releaseRefresh = resolve;
    });
    let markRefreshStarted: (() => void) | undefined;
    const refreshStarted = new Promise<void>((resolve) => {
      markRefreshStarted = resolve;
    });
    const staleResponses: ((response: Response) => void)[] = [];
    const authorizationValues: string[] = [];
    const provider = new AnthropicMessagesProvider({
      id: "anthropic",
      model: "claude-test",
      authMode: "oauth", promptCacheTtl: false, contextManagement: false, serverTools: {},
      token: () => token,
      onUnauthorized: async () => {
        refreshCalls += 1;
        markRefreshStarted!();
        await refreshReleased;
        token = "fresh";
      },
      fetch: ((_: string, init: RequestInit) => {
        const authorization = (init.headers as Record<string, string>).authorization;
        authorizationValues.push(authorization);
        if (authorization === "Bearer stale") {
          initialCalls += 1;
          if (initialCalls === 4) markInitialCallsComplete!();
          return new Promise<Response>((resolve) => staleResponses.push(resolve));
        }
        return Promise.resolve(jsonResponse(MESSAGE_BODY));
      }) as unknown as typeof fetch
    });

    const calls = Array.from({ length: 4 }, (_, index) => provider.generate(request(`call ${index}`)));
    await initialCallsComplete;
    for (const resolve of staleResponses) resolve(new Response("unauthorized", { status: 401 }));
    await refreshStarted;
    await Promise.resolve();
    expect(refreshCalls).toBe(1);

    releaseRefresh!();
    await expect(Promise.all(calls)).resolves.toHaveLength(4);
    expect(authorizationValues.filter((value) => value === "Bearer stale")).toHaveLength(4);
    expect(authorizationValues.filter((value) => value === "Bearer fresh")).toHaveLength(4);
  });

  it("fails closed (throws) on a second 401 — never silent stale retry", async () => {
    let refreshCount = 0;
    const provider = new AnthropicMessagesProvider({
      id: "anthropic",
      model: "claude-test",
      authMode: "oauth", promptCacheTtl: false, contextManagement: false, serverTools: {},
      token: () => "always-bad",
      onUnauthorized: () => {
        refreshCount += 1;
      },
      fetch: (async () => new Response("invalid_grant", { status: 401 })) as unknown as typeof fetch
    });

    await expect(provider.generate(request("hi"))).rejects.toThrow(/401/);
    // Refresh attempted exactly once; the loop does not spin.
    expect(refreshCount).toBe(1);
  });
});

describe("AnthropicMessagesProvider — SSE state machine", () => {
  it("emits .delta chunks then a terminal .completed with the full response + tool call", async () => {
    const provider = new AnthropicMessagesProvider({
      id: "anthropic",
      model: "claude-test",
      authMode: "apiKey", promptCacheTtl: false, contextManagement: false, serverTools: {},
      token: () => "sk-ant-api03-x",
      fetch: (async () =>
        sseResponse([
          { type: "message_start", message: { id: "msg_2", model: "claude-test", usage: { input_tokens: 3 } } },
          { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
          { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hel" } },
          { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "lo" } },
          { type: "content_block_stop", index: 0 },
          { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "tu_1", name: "file_read" } },
          { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"path":' } },
          { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '"a.txt"}' } },
          { type: "content_block_stop", index: 1 },
          { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 7 } },
          { type: "message_stop" }
        ])) as unknown as typeof fetch
    });

    const events: ModelStreamEvent[] = [];
    for await (const event of provider.stream!(request("hi"))) {
      events.push(event);
    }

    const deltas = events.filter((event) => event.kind === "model.stream.delta").map((event) => event.content);
    expect(deltas.join("")).toBe("Hello");

    const toolCallEvents = events.filter((event) => event.kind === "model.stream.tool_call");
    expect(toolCallEvents).toHaveLength(1);
    expect(toolCallEvents[0].toolCall?.name).toBe("file_read");
    expect(toolCallEvents[0].toolCall?.arguments).toEqual({ path: "a.txt" });

    const completed = events.at(-1);
    expect(completed?.kind).toBe("model.stream.completed");
    expect(completed?.response?.content).toBe("Hello");
    expect(completed?.response?.toolCalls?.[0]?.name).toBe("file_read");
    expect(completed?.response?.usage?.outputTokens).toBe(7);
  });

  // BLOCKER 3 (TUI release readiness): `stop_reason: "refusal"` is Anthropic's OWN structured
  // signal that a streaming classifier intervened — never inferred from `content`. `stop_details`
  // is documented to arrive on `message_delta` alongside `stop_reason`.
  it("parses a classifier refusal's stop_reason and stop_details from message_delta", async () => {
    const provider = new AnthropicMessagesProvider({
      id: "anthropic",
      model: "claude-test",
      authMode: "apiKey", promptCacheTtl: false, contextManagement: false, serverTools: {},
      token: () => "sk-ant-api03-x",
      fetch: (async () =>
        sseResponse([
          { type: "message_start", message: { id: "msg_refusal", model: "claude-test", usage: {} } },
          { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
          { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hello.." } },
          { type: "content_block_stop", index: 0 },
          {
            type: "message_delta",
            delta: {
              stop_reason: "refusal",
              stop_details: { type: "refusal", category: "cyber", explanation: "This request was declined because it could enable cyber harm." }
            },
            usage: { output_tokens: 2 }
          },
          { type: "message_stop" }
        ])) as unknown as typeof fetch
    });

    const events: ModelStreamEvent[] = [];
    for await (const event of provider.stream!(request("Do the risky thing."))) {
      events.push(event);
    }

    const completed = events.at(-1);
    expect(completed?.kind).toBe("model.stream.completed");
    expect(completed?.response?.content).toBe("Hello..");
    expect(completed?.response?.decline).toEqual({
      kind: "classifier_refusal",
      providerReason: "refusal",
      category: "cyber",
      explanation: "This request was declined because it could enable cyber harm."
    });
  });
});

describe("AnthropicMessagesProvider — prompt caching (first-request behavior)", () => {
  const TOOLS = [
    { name: "read_file", description: "Read a file.", inputSchema: { type: "object", properties: {} } },
    { name: "write_file", description: "Write a file.", inputSchema: { type: "object", properties: {} } }
  ];

  function requestWithTools(): ModelRequest {
    return {
      agent: AGENT,
      messages: [
        { role: "system", content: "Be helpful." },
        { role: "user", content: "go" }
      ],
      tools: TOOLS as unknown as ModelRequest["tools"],
      modalities: ["text"]
    };
  }

  it("(1) with promptCaching:true — system LAST block and LAST tool have cache_control:{type:'ephemeral'}", async () => {
    let sentBody: any;
    const provider = new AnthropicMessagesProvider({
      id: "anthropic-cache-on",
      model: "claude-test",
      authMode: "apiKey", promptCacheTtl: false, contextManagement: false, serverTools: {},
      token: () => "sk-ant-api03-x",
      promptCaching: true,
      fetch: (async (_url: string, init: RequestInit) => {
        sentBody = JSON.parse(String(init.body));
        return jsonResponse(MESSAGE_BODY);
      }) as unknown as typeof fetch
    });

    const res = await provider.generate(requestWithTools());
    expect(res.content).toBe("hello world");

    // System: the last block gets cache_control
    const system: any[] = sentBody.system;
    expect(system).toBeDefined();
    const lastSystem = system[system.length - 1];
    expect(lastSystem.cache_control).toEqual({ type: "ephemeral" });

    // Tools: the last tool gets cache_control
    const tools: any[] = sentBody.tools;
    expect(tools).toBeDefined();
    const lastTool = tools[tools.length - 1];
    expect(lastTool.cache_control).toEqual({ type: "ephemeral" });

    // Earlier tools do NOT get cache_control
    if (tools.length > 1) {
      expect(tools[0].cache_control).toBeUndefined();
    }
  });

  it("(2) the first request has no cache_control when promptCaching is false, or omitted on a tool-less request", async () => {
    let sentBody: any;
    const makeProvider = (opts?: { promptCaching?: boolean }) =>
      new AnthropicMessagesProvider({
        id: "anthropic-cache-off",
        model: "claude-test",
        authMode: "apiKey", promptCacheTtl: false, contextManagement: false, serverTools: {},
        token: () => "sk-ant-api03-x",
        ...opts,
        fetch: (async (_url: string, init: RequestInit) => {
          sentBody = JSON.parse(String(init.body));
          return jsonResponse(MESSAGE_BODY);
        }) as unknown as typeof fetch
      });

    // Default (option absent): a first request without tools is not marked; one that offers tools is (agent loop).
    await makeProvider().generate({ ...requestWithTools(), tools: [] });
    expect(JSON.stringify(sentBody)).not.toContain("cache_control");

    // Explicit false
    await makeProvider({ promptCaching: false }).generate(requestWithTools());
    expect(JSON.stringify(sentBody)).not.toContain("cache_control");
  });

  it("(3) promptCaching does not change response parsing — same content returned regardless of caching flag", async () => {
    const makeProvider = (promptCaching: boolean) =>
      new AnthropicMessagesProvider({
        id: `anthropic-cache-parity-${promptCaching}`,
        model: "claude-test",
        authMode: "apiKey", promptCacheTtl: false, contextManagement: false, serverTools: {},
        token: () => "sk-ant-api03-x",
        promptCaching,
        fetch: (async () => jsonResponse({
          id: "msg_parity",
          model: "claude-test",
          content: [
            { type: "text", text: "parsed ok" },
            { type: "tool_use", id: "tu_1", name: "read_file", input: { path: "a.txt" } }
          ],
          usage: { input_tokens: 10, output_tokens: 5 }
        })) as unknown as typeof fetch
      });

    const req = requestWithTools();
    const withCache = await makeProvider(true).generate(req);
    const withoutCache = await makeProvider(false).generate(req);

    expect(withCache.content).toBe("parsed ok");
    expect(withoutCache.content).toBe("parsed ok");
    expect(withCache.toolCalls?.[0]?.name).toBe("read_file");
    expect(withoutCache.toolCalls?.[0]?.name).toBe("read_file");
    expect(withCache.usage?.outputTokens).toBe(5);
    expect(withoutCache.usage?.outputTokens).toBe(5);
  });
});

describe("AnthropicMessagesProvider — tool name sanitization (Anthropic requires ^[a-zA-Z0-9_-]{1,128}$)", () => {
  // Regression: Omega tools use dotted namespaces (e.g. terminal.exec). Sent raw, Anthropic rejects
  // them with `tools.0.custom.name: String should match pattern ...` — the exact 400 that broke the
  // first real Anthropic Terminal-Bench run. The provider must forward-sanitize on send/replay and
  // reverse-map on the response so the agent still sees its real tool names.
  it("sanitizes a dotted tool name on send and reverse-maps it on the response", async () => {
    let sentBody: any;
    const provider = new AnthropicMessagesProvider({
      id: "anthropic-tools",
      model: "claude-test",
      authMode: "apiKey", promptCacheTtl: false, contextManagement: false, serverTools: {},
      token: () => "sk-ant-api03-x",
      fetch: (async (_url: string, init: RequestInit) => {
        sentBody = JSON.parse(String(init.body));
        return jsonResponse({
          id: "msg_2",
          model: "claude-test",
          content: [{ type: "tool_use", id: "tu_1", name: "terminal_exec", input: { cmd: "ls" } }],
          usage: { input_tokens: 3, output_tokens: 1 }
        });
      }) as unknown as typeof fetch
    });

    const req = {
      agent: AGENT,
      messages: [{ role: "user", content: "go" }],
      tools: [{ name: "terminal.exec", description: "Run a command.", inputSchema: { type: "object", properties: {} } }],
      modalities: ["text"]
    } as unknown as ModelRequest;
    const res = await provider.generate(req);

    expect(sentBody.tools[0].name).toBe("terminal_exec");
    expect(sentBody.tools[0].name).toMatch(/^[a-zA-Z0-9_-]{1,128}$/);
    // the agent still sees its real (dotted) tool name, not the wire-sanitized one
    expect(res.toolCalls?.[0]?.name).toBe("terminal.exec");
  });

  it("forward-sanitizes replayed assistant tool_use names so a multi-turn transcript stays valid", async () => {
    let sentBody: any;
    const provider = new AnthropicMessagesProvider({
      id: "anthropic-replay",
      model: "claude-test",
      authMode: "apiKey", promptCacheTtl: false, contextManagement: false, serverTools: {},
      token: () => "sk-ant-api03-x",
      fetch: (async (_url: string, init: RequestInit) => {
        sentBody = JSON.parse(String(init.body));
        return jsonResponse(MESSAGE_BODY);
      }) as unknown as typeof fetch
    });
    const req = {
      agent: AGENT,
      messages: [
        { role: "user", content: "go" },
        { role: "assistant", content: "running", toolCalls: [{ id: "tu_1", name: "terminal.exec", arguments: { cmd: "ls" } }] },
        { role: "tool", name: "terminal.exec", toolCallId: "tu_1", content: "ok" }
      ],
      tools: [{ name: "terminal.exec", description: "Run a command.", inputSchema: { type: "object", properties: {} } }],
      modalities: ["text"]
    } as unknown as ModelRequest;
    await provider.generate(req);

    const assistantTurn = sentBody.messages.find((message: any) => message.role === "assistant");
    const toolUse = assistantTurn.content.find((block: any) => block.type === "tool_use");
    expect(toolUse.name).toBe("terminal_exec"); // replayed name matches the sanitized name sent in tools
    expect(toolUse.name).toMatch(/^[a-zA-Z0-9_-]{1,128}$/);
  });
});
