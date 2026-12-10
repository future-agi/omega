import { describe, expect, it } from "vitest";
import type { ModelRequest } from "./types.js";
import { createVertexAnthropicProvider } from "./vertex-anthropic-chat.js";

// Beta features on Claude on Vertex AI. Anthropic's context-editing page marks Google Cloud (Google managed) as beta and
// enables the feature with the `anthropic-beta` header; its prompt-caching page says the 1-hour TTL is available on every
// platform that supports prompt caching. Omega keeps the header a header, as Anthropic's Vertex SDK does.
// Fake fetch only; no key and no network. The type pin is in scripts/check-consumer-declarations.test.mjs.

interface Seen {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

function recorder(reply: () => Response) {
  const seen: Seen[] = [];
  const fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, key) => (headers[key] = value));
    seen.push({ url: String(url), headers, body: JSON.parse(String(init?.body)) as Record<string, unknown> });
    return reply();
  }) as typeof globalThis.fetch;
  return { seen, fetch };
}

const MESSAGE = {
  id: "msg_01",
  type: "message",
  role: "assistant",
  model: "claude-haiku-4-5",
  content: [{ type: "text", text: "pong" }],
  stop_reason: "end_turn",
  usage: { input_tokens: 11, output_tokens: 2 }
};
const json = () => new Response(JSON.stringify(MESSAGE), { status: 200, headers: { "content-type": "application/json" } });
const stream = () =>
  new Response(
    [
      ["message_start", { type: "message_start", message: { ...MESSAGE, content: [], usage: { input_tokens: 11, output_tokens: 0 } } }],
      ["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }],
      ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "pong" } }],
      ["content_block_stop", { type: "content_block_stop", index: 0 }],
      ["message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } }],
      ["message_stop", { type: "message_stop" }]
    ]
      .map(([name, data]) => `event: ${String(name)}\ndata: ${JSON.stringify(data)}\n\n`)
      .join(""),
    { status: 200, headers: { "content-type": "text/event-stream" } }
  );

const request = (): ModelRequest => ({
  agent: { id: "a", name: "a", instructions: "Be brief.", model: "m" },
  messages: [
    { role: "system", content: "Be brief." },
    { role: "user", content: "one" },
    { role: "assistant", content: "two" },
    { role: "user", content: "three" }
  ],
  tools: [],
  modalities: ["text"]
});

const make = (fetchImpl: typeof fetch, extra: Record<string, unknown> = {}) =>
  createVertexAnthropicProvider({ project: "p", location: "global", model: "claude-haiku-4-5", tokenSource: async () => "t", fetch: fetchImpl, ...extra });

async function run(mode: "generate" | "stream", extra: Record<string, unknown>): Promise<Seen> {
  const { seen, fetch } = recorder(mode === "generate" ? json : stream);
  const provider = make(fetch, extra);
  if (mode === "generate") await provider.generate(request());
  else for await (const _event of provider.stream!(request())) void _event;
  expect(seen).toHaveLength(1);
  expect(seen[0]!.url).toMatch(mode === "generate" ? /:rawPredict$/ : /:streamRawPredict$/);
  return seen[0]!;
}

describe.each(["generate", "stream"] as const)("Claude on Vertex AI betas (%s)", (mode) => {
  it("(control) sends no beta header, no context_management and no ttl without the options", async () => {
    const call = await run(mode, { promptCacheTtl: false });
    expect(call.headers["anthropic-beta"]).toBeUndefined();
    expect(call.body["anthropic_beta"]).toBeUndefined();
    expect(call.body["context_management"]).toBeUndefined();
    expect(JSON.stringify(call.body)).not.toContain('"ttl"');
    expect(call.headers["x-api-key"]).toBeUndefined();
    expect(call.body["anthropic_version"]).toBe("vertex-2023-10-16");
  });

  it("sends betas as one de-duplicated anthropic-beta header, joined with a caller header", async () => {
    const call = await run(mode, { betas: ["example-beta-2025-01-01", "b-two", "example-beta-2025-01-01"], defaultHeaders: { "anthropic-beta": "caller-beta" } });
    const names = call.headers["anthropic-beta"]!.split(",").map((name) => name.trim());
    expect(new Set(names).size).toBe(names.length);
    expect(names).toEqual(expect.arrayContaining(["example-beta-2025-01-01", "b-two", "caller-beta"]));
    expect(call.body["anthropic_beta"]).toBeUndefined();
  });

  it("contextManagement adds its beta and the context_management field", async () => {
    const call = await run(mode, { contextManagement: { edits: [{ type: "clear_tool_uses_20250919" }] } });
    expect(call.headers["anthropic-beta"]!.split(",").map((name) => name.trim())).toContain("context-management-2025-06-27");
    expect(call.body["context_management"]).toEqual({ edits: [{ type: "clear_tool_uses_20250919" }] });
  });

  it("promptCacheTtl sets ttl on every cache marker", async () => {
    const call = await run(mode, { promptCacheTtl: "1h" });
    const markers = [...JSON.stringify(call.body).matchAll(/"cache_control":(\{[^}]*\})/g)].map((match) => JSON.parse(match[1]!) as Record<string, unknown>);
    expect(markers.length).toBeGreaterThan(0);
    for (const marker of markers) expect(marker).toEqual({ type: "ephemeral", ttl: "1h" });
  });

  it("a bad option throws a TypeError when the provider is built", () => {
    expect(() => make(recorder(json).fetch, { betas: "nope" })).toThrow(TypeError);
    expect(() => make(recorder(json).fetch, { promptCacheTtl: "2h" })).toThrow(TypeError);
  });
});
