import { describe, expect, it } from "vitest";
import { AnthropicMessagesProvider, type ModelRequest } from "./index.js";

// `promptCacheTtl` on the Anthropic Messages route sets the lifetime of every prompt-cache marker the provider sends:
// "5m" (Anthropic's default) or "1h". One lifetime per request, so the longer-before-shorter ordering rule holds.

const TOOLS = [
  { name: "read_file", description: "Read a file.", inputSchema: { type: "object", properties: {} } },
  { name: "write_file", description: "Write a file.", inputSchema: { type: "object", properties: {} } }
] as unknown as ModelRequest["tools"];

const BODY = {
  id: "msg_ttl",
  model: "claude-test",
  content: [{ type: "text", text: "ok" }],
  usage: { input_tokens: 10, output_tokens: 2 }
};

function request(): ModelRequest {
  return {
    agent: { id: "tester", instructions: "test" },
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

function sse(): string {
  const events = [
    { type: "message_start", message: { id: "m", model: "claude-test", usage: { input_tokens: 1, output_tokens: 0 } } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } },
    { type: "message_stop" }
  ];
  return events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
}

function build(options: Record<string, unknown> = {}) {
  const sent: any[] = [];
  const instance = new AnthropicMessagesProvider({
    id: "anthropic-cache-ttl",
    model: "claude-test",
    authMode: "apiKey",
    token: () => "sk-ant-api03-x",
    promptCacheTtl: false, contextManagement: false, serverTools: {},
    ...options,
    fetch: (async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      sent.push(body);
      return body.stream === true
        ? new Response(sse(), { status: 200, headers: { "content-type": "text/event-stream" } })
        : new Response(JSON.stringify(BODY), { status: 200, headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch
  } as never);
  return { instance, sent };
}

function markers(body: any): any[] {
  const found: any[] = [];
  const walk = (value: unknown): void => {
    if (Array.isArray(value)) value.forEach(walk);
    else if (value !== null && typeof value === "object") {
      for (const [key, inner] of Object.entries(value)) {
        if (key === "cache_control") found.push(inner);
        else walk(inner);
      }
    }
  };
  walk(body);
  return found;
}

async function run(instance: AnthropicMessagesProvider, mode: "generate" | "stream"): Promise<void> {
  if (mode === "generate") await instance.generate(request());
  else for await (const _ of instance.stream(request())) { /* drain */ }
}

describe("Anthropic prompt-cache ttl", () => {
  for (const mode of ["generate", "stream"] as const) {
    it(`promptCacheTtl "1h" marks system, tools and the last message with ttl 1h (${mode})`, async () => {
      const { instance, sent } = build({ promptCacheTtl: "1h" });
      await run(instance, mode);
      const found = markers(sent[0]);
      expect(found).toHaveLength(3);
      for (const marker of found) expect(marker).toEqual({ type: "ephemeral", ttl: "1h" });
    });

    it(`promptCacheTtl "5m" sends the documented default form (${mode})`, async () => {
      const { instance, sent } = build({ promptCacheTtl: "5m" });
      await run(instance, mode);
      const found = markers(sent[0]);
      expect(found).toHaveLength(3);
      for (const marker of found) expect(marker).toEqual({ type: "ephemeral", ttl: "5m" });
    });

    it(`without promptCacheTtl the markers are the plain ephemeral form (control, ${mode})`, async () => {
      const { instance, sent } = build();
      await run(instance, mode);
      const found = markers(sent[0]);
      expect(found).toHaveLength(3);
      for (const marker of found) expect(JSON.stringify(marker)).toBe('{"type":"ephemeral"}');
    });
  }

  it("a request breakpoint list keeps the ttl on each marker it asks for", async () => {
    const { instance, sent } = build({ promptCacheTtl: "1h" });
    await instance.generate({ ...request(), promptCache: { breakpoints: ["system"] } } as ModelRequest);
    expect(markers(sent[0])).toEqual([{ type: "ephemeral", ttl: "1h" }]);
  });

  it("promptCaching false sends no marker, whatever the ttl (control)", async () => {
    const { instance, sent } = build({ promptCacheTtl: "1h", promptCaching: false });
    await instance.generate(request());
    expect(markers(sent[0])).toEqual([]);
  });

  it("an invalid ttl is a TypeError", () => {
    for (const bad of ["2h", "1H", 3600, true, null, ""]) {
      expect(() => build({ promptCacheTtl: bad })).toThrow(TypeError);
    }
  });

  it("a deferred tool never carries cache_control, with a ttl set", async () => {
    const { instance, sent } = build({ promptCacheTtl: "1h", toolSearch: "regex" });
    const tools = [
      { name: "read_file", description: "r", inputSchema: { type: "object", properties: {} } },
      { name: "late", description: "l", inputSchema: { type: "object", properties: {} }, deferLoading: true }
    ] as unknown as ModelRequest["tools"];
    await instance.generate({ ...request(), tools });
    const wireTools = sent[0].tools as any[];
    expect(wireTools.find((tool) => tool.name === "late").cache_control).toBeUndefined();
    expect(wireTools.find((tool) => tool.name === "read_file").cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
  });
});

it.each([undefined, "high"])("honors a high request ceiling without treating the fallback as a cap (effort %s)", async (thinkingEffort) => {
  const input = { ...request(), maxOutputTokens: 96_000 };
  const plain = build({ thinkingEffort });
  await plain.instance.generate(input);
  expect(plain.sent[0].max_tokens).toBe(96_000);
  const limited = build({ thinkingEffort, maxTokens: 48_000 });
  await limited.instance.generate(input);
  expect(limited.sent[0].max_tokens).toBe(48_000);
  await limited.instance.generate({ ...input, maxOutputTokens: 2048 });
  expect(limited.sent[1].max_tokens).toBe(2048);
});
