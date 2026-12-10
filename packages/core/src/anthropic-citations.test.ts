import { describe, expect, it, vi } from "vitest";
import { AnthropicMessagesProvider, defineTool, OmegaRuntime, ProviderRegistry, ToolRegistry, type Message, type ModelRequest, type ModelResponse } from "./index.js";
import { projectModelRequestForProviderToolResultMedia } from "./model-provider-media.js";

function provider(options: { citations?: boolean; baseUrl?: string } = {}, reply: unknown = { content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } }) {
  const fetch = vi.fn(async (_url: unknown, _init?: RequestInit) => new Response(JSON.stringify(reply), { status: 200, headers: { "content-type": "application/json" } }));
  const p = new AnthropicMessagesProvider({ id: "test", model: "test", authMode: "apiKey", token: () => "unused", fetch: fetch as unknown as typeof globalThis.fetch, promptCacheTtl: false, contextManagement: false, serverTools: {}, ...options });
  return { p, fetch, body: () => JSON.parse(String(fetch.mock.calls[0]![1]!.body)) as { messages: { content: unknown }[] } };
}
const req = (messages: Message[]): ModelRequest => ({ agent: { id: "a", name: "A", instructions: "x", model: "test" }, messages, modalities: ["text", "file"], tools: [] });
const pdf = (extra: object = {}) => ({ type: "file" as const, mimeType: "application/pdf", data: "JVBERg==", filename: "a.pdf", ...extra });

describe("anthropic citations", () => {
  it("sends citations on a document and context", async () => {
    const t = provider({ citations: false });
    await t.p.generate(req([{ role: "user", content: [pdf({ citations: { enabled: true }, context: "ctx" })] }]));
    expect(t.body().messages[0]!.content).toEqual([{ type: "document", source: { type: "base64", media_type: "application/pdf", data: "JVBERg==" }, title: "a.pdf", context: "ctx", citations: { enabled: true } }]);
  });
  it("serialises a search_result in user content", async () => {
    const t = provider();
    const part = { type: "search_result" as const, source: "https://x.test", title: "T", content: [{ type: "text" as const, text: "body" }] };
    await t.p.generate(req([{ role: "user", content: [part] }]));
    const wire = { type: "search_result", source: "https://x.test", title: "T", content: [{ type: "text", text: "body" }], citations: { enabled: true } };
    expect(t.body().messages[0]!.content).toEqual([wire]);
  });
  it("sends a search_result in a tool result as a search_result block, not a media placeholder", async () => {
    const t = provider();
    const part = { type: "search_result" as const, source: "https://x.test", title: "T", content: [{ type: "text" as const, text: "body" }] };
    await t.p.generate(req([
      { role: "user", content: "look it up" },
      { role: "assistant", content: "", toolCalls: [{ id: "c1", name: "kb", arguments: {} }] },
      { role: "tool", name: "kb", toolCallId: "c1", content: [part] }
    ]));
    const wire = { type: "search_result", source: "https://x.test", title: "T", content: [{ type: "text", text: "body" }], citations: { enabled: true } };
    expect(t.body().messages[2]!.content).toEqual([{ type: "tool_result", tool_use_id: "c1", content: [wire], cache_control: { type: "ephemeral" } }]);
    expect(JSON.stringify(t.body())).not.toContain("omitted");
  });
  it("still replaces real media in a tool result for a provider that cannot carry it", () => {
    const other = { supports: ["text"], toolResultMedia: [] } as never;
    const sr = { type: "search_result" as const, source: "s", title: "T", content: [{ type: "text" as const, text: "body" }] };
    const projected = projectModelRequestForProviderToolResultMedia(other, req([
      { role: "tool", name: "kb", toolCallId: "c1", content: [sr, { type: "image", mimeType: "image/png", data: "AA==" }] }
    ]));
    expect(projected.messages[0]!.content).toEqual("body\n[image:image/png omitted: unsupported transport]");
  });
  it("sends no citations field when citations is false", async () => {
    const t = provider({ citations: false });
    await t.p.generate(req([{ role: "user", content: [pdf()] }]));
    expect(JSON.stringify(t.body())).not.toContain("citations");
  });
  it("throws on a request that mixes citations on and off", async () => {
    const t = provider();
    await expect(t.p.generate(req([{ role: "user", content: [pdf({ citations: { enabled: true } }), pdf({ citations: { enabled: false } })] }]))).rejects.toThrow(TypeError);
  });
  it("reports located citations in response metadata", async () => {
    const t = provider({}, { content: [{ type: "text", text: "a", citations: [{ type: "page_location", cited_text: "q", document_index: 0, document_title: "a.pdf", start_page_number: 2, end_page_number: 3 }] }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } });
    const res = await t.p.generate(req([{ role: "user", content: "hi" }]));
    expect(res.metadata?.citations).toEqual([{ type: "page_location", citedText: "q", documentIndex: 0, documentTitle: "a.pdf", start: 2, end: 3 }]);
  });
});

const located = { type: "page_location", cited_text: "q", document_index: 0, document_title: "a.pdf", start_page_number: 2, end_page_number: 3 };
const CITED_TURN = [{ type: "text", text: "a", citations: [located] }, { type: "text", text: " b" }];

function sse(events: unknown[]): Response {
  return new Response(events.map((event) => `event: ${(event as { type: string }).type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
}
function turnProvider(stream: boolean) {
  const bodies: { messages: unknown[] }[] = [];
  const fetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)));
    if (!stream) return Response.json({ content: CITED_TURN, stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } });
    const events: unknown[] = [{ type: "message_start", message: { id: "m", model: "test", usage: { input_tokens: 1, output_tokens: 0 } } }];
    CITED_TURN.forEach((block, index) => {
      events.push({ type: "content_block_start", index, content_block: { type: "text", text: "", ...(block.citations ? { citations: [] } : {}) } });
      for (const citation of block.citations ?? []) events.push({ type: "content_block_delta", index, delta: { type: "citations_delta", citation } });
      events.push({ type: "content_block_delta", index, delta: { type: "text_delta", text: block.text } }, { type: "content_block_stop", index });
    });
    events.push({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } }, { type: "message_stop" });
    return sse(events);
  });
  const p = new AnthropicMessagesProvider({ id: "test", model: "test", authMode: "apiKey", token: () => "unused", fetch: fetch as unknown as typeof globalThis.fetch, promptCacheTtl: false, contextManagement: false, serverTools: {} });
  return { p, bodies };
}
async function call(p: AnthropicMessagesProvider, request: ModelRequest, stream: boolean): Promise<ModelResponse> {
  if (!stream) return p.generate(request);
  let response: ModelResponse | undefined;
  for await (const event of p.stream!(request)) if (event.kind === "model.stream.completed") response = event.response;
  return response!;
}

describe.each([false, true])("anthropic document citations, stream=%s", (stream) => {
  it("reports located citations from the turn", async () => {
    const t = turnProvider(stream);
    const res = await call(t.p, req([{ role: "user", content: "hi" }]), stream);
    expect(res.content).toBe("a b");
    expect(res.metadata?.citations).toEqual([{ type: "page_location", citedText: "q", documentIndex: 0, documentTitle: "a.pdf", start: 2, end: 3 }]);
  });
  it("sends a cited turn back as the API returned it", async () => {
    const first = turnProvider(stream);
    const res = await call(first.p, req([{ role: "user", content: "hi" }]), stream);
    const next = turnProvider(stream);
    await call(next.p, req([
      { role: "user", content: "hi" },
      { role: "assistant", content: res.content, ...(res.metadata !== undefined ? { metadata: res.metadata } : {}) },
      { role: "user", content: "more" }
    ]), stream);
    expect(next.bodies[0]!.messages[1]).toEqual({ role: "assistant", content: CITED_TURN });
  });
});

describe("a search_result a tool emits", () => {
  it("reaches the next Anthropic request as a search_result block inside the tool result", async () => {
    const bodies: { messages: { role: string; content: unknown }[] }[] = [];
    const fetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)));
      const first = bodies.length === 1;
      const start = first
        ? { type: "tool_use", id: "toolu_1", name: "lookup", input: {} }
        : { type: "text", text: "" };
      const delta = first ? { type: "input_json_delta", partial_json: "{}" } : { type: "text_delta", text: "14 days." };
      return sse([
        { type: "message_start", message: { id: "m", model: "test", usage: { input_tokens: 1, output_tokens: 0 } } },
        { type: "content_block_start", index: 0, content_block: start },
        { type: "content_block_delta", index: 0, delta },
        { type: "content_block_stop", index: 0 },
        { type: "message_delta", delta: { stop_reason: first ? "tool_use" : "end_turn" }, usage: { output_tokens: 1 } },
        { type: "message_stop" }
      ]);
    });
    const p = new AnthropicMessagesProvider({ id: "anthropic-citations-tool", model: "test", authMode: "apiKey", token: () => "unused", fetch: fetch as unknown as typeof globalThis.fetch, promptCacheTtl: false, contextManagement: false, serverTools: {} });
    const hit = { type: "search_result" as const, source: "https://x.test/refunds", title: "Refunds", content: [{ type: "text" as const, text: "Paid in 14 days." }] };
    const lookup = defineTool({
      name: "lookup", description: "Search the help center.", inputSchema: { type: "object", properties: {}, additionalProperties: false },
      annotations: { readOnly: true, resultMedia: ["search_result"] },
      async execute(_input, context) { return context.emitMedia?.([hit])?.accepted === true ? "found 1" : "refused"; }
    });
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(p), tools: new ToolRegistry().register(lookup) });
    const output = await runtime.run({ id: "support", name: "Support", instructions: "Answer from the results.", model: "anthropic-citations-tool", tools: ["lookup"], sandbox: { mode: "none" } }, { input: "How long do refunds take?" });
    expect(output.content).toBe("14 days.");
    const result = (bodies[1]!.messages[2]!.content as { type: string; content: unknown }[])[0]!;
    expect(result.type).toBe("tool_result");
    expect(JSON.stringify(result.content)).toContain('"type":"search_result"');
    expect(JSON.stringify(bodies[1])).not.toContain("omitted");
  });
});
