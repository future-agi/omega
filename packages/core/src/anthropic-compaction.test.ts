import { describe, expect, it, vi } from "vitest";
import { AnthropicMessagesProvider, type AnthropicMessagesOptions, type ModelRequest, type ModelResponse, type ModelStreamEvent } from "./index.js";

// Server-side compaction on Anthropic Messages (docs: "Compaction at a token threshold"): the `compact_20260112` edit
// inside `context_management.edits`, behind the `compact-2026-01-12` beta. The answer starts with a `compaction` block
// that must go back unchanged; on a stream it is one block start, one `compaction_delta`, one block stop.

const BETA = "compact-2026-01-12";
const CLEAR_BETA = "context-management-2025-06-27";
const SUMMARY = "Summary of the conversation: the user is building a website.";
const COMPACT = { type: "compact_20260112" };
const ITERATIONS = [
  { type: "compaction", input_tokens: 180000, output_tokens: 3500 },
  { type: "message", input_tokens: 23000, output_tokens: 1000 }
];

const request: ModelRequest = {
  agent: { id: "cp", name: "Compaction", instructions: "Answer.", model: "test" },
  messages: [{ role: "user", content: "Hello." }],
  modalities: ["text"]
};

function sse(compaction: Record<string, unknown> | undefined): Response {
  const events: Record<string, unknown>[] = [
    { type: "message_start", message: { id: "msg_1", model: "test", usage: { input_tokens: 1, output_tokens: 0 } } },
    ...(compaction !== undefined ? [
      { type: "content_block_start", index: 0, content_block: { type: "compaction", content: null } },
      { type: "content_block_delta", index: 0, delta: { type: "compaction_delta", content: compaction.content } },
      { type: "content_block_stop", index: 0 }
    ] : []),
    { type: "content_block_start", index: compaction !== undefined ? 1 : 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: compaction !== undefined ? 1 : 0, delta: { type: "text_delta", text: "done" } },
    { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1, ...(compaction !== undefined ? { iterations: ITERATIONS } : {}) } },
    { type: "message_stop" }
  ];
  return new Response(events.map((event) => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" }
  });
}

function anthropic(options: Record<string, unknown> = {}, compaction?: Record<string, unknown>) {
  const headers: Record<string, string>[] = [];
  const bodies: Record<string, unknown>[] = [];
  const fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
    headers.push({ ...(init?.headers as Record<string, string>) });
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    bodies.push(body);
    if (body.stream) return sse(compaction);
    return Response.json({
      id: "msg_1", model: "test", role: "assistant",
      content: [...(compaction !== undefined ? [{ type: "compaction", content: compaction.content }] : []), { type: "text", text: "done" }],
      stop_reason: "end_turn",
      usage: { input_tokens: 1, output_tokens: 1, ...(compaction !== undefined ? { iterations: ITERATIONS } : {}) }
    });
  });
  const build = () => new AnthropicMessagesProvider({
    id: "test", model: "test", authMode: "apiKey", token: () => "unused", fetch, ...options
  } as AnthropicMessagesOptions);
  return { build, headers, bodies };
}

async function completed(stream: AsyncIterable<ModelStreamEvent>): Promise<ModelResponse> {
  let response: ModelResponse | undefined;
  for await (const event of stream) if (event.kind === "model.stream.completed") response = event.response;
  return response!;
}

const compacting = { contextManagement: { edits: [COMPACT] } };

describe("Anthropic compact_20260112 edit", () => {
  it("sends the edit with its documented fields on generate and stream", async () => {
    const edit = { type: "compact_20260112", trigger: { type: "input_tokens", value: 60000 }, pause_after_compaction: false, instructions: "Keep file names." };
    const t = anthropic({ contextManagement: { edits: [edit] } });
    await t.build().generate(request);
    await completed(t.build().stream!(request));
    expect(t.bodies[0]?.context_management).toEqual({ edits: [edit] });
    expect(t.bodies[1]?.context_management).toEqual({ edits: [edit] });
  });

  it("sends only the compaction beta, once, for a compaction-only edit list", async () => {
    const t = anthropic({ ...compacting, betas: ["a"], defaultHeaders: { "anthropic-beta": `${BETA},b` } });
    await t.build().generate(request);
    expect(t.headers[0]?.["anthropic-beta"]).toBe(`a,${BETA},b`);
    const plain = anthropic(compacting);
    await completed(plain.build().stream!(request));
    expect(plain.headers[0]?.["anthropic-beta"]).toBe(BETA);
  });

  it("sends both betas when compaction is listed with a clear edit", async () => {
    const t = anthropic({ contextManagement: { edits: [{ type: "clear_tool_uses_20250919" }, COMPACT] } });
    await t.build().generate(request);
    expect(t.headers[0]?.["anthropic-beta"]).toBe(`${CLEAR_BETA},${BETA}`);
  });

  it.each([
    ["a trigger below 50,000 tokens", { type: "compact_20260112", trigger: { type: "input_tokens", value: 49999 } }, "trigger.value must be a whole number of at least 50000"],
    ["a trigger of another type", { type: "compact_20260112", trigger: { type: "tool_uses", value: 60000 } }, "trigger.type"],
    ["pause_after_compaction that is not a boolean", { type: "compact_20260112", pause_after_compaction: "no" }, "pause_after_compaction must be a boolean"],
    ["empty instructions", { type: "compact_20260112", instructions: "" }, "instructions must be a non-empty string"],
    ["instructions that are not a string", { type: "compact_20260112", instructions: 1 }, "instructions must be a non-empty string"],
    ["an unknown field", { type: "compact_20260112", keep: { type: "tool_uses", value: 1 } }, "unknown field \"keep\""]
  ])("rejects %s when the provider is built", (_name, edit, message) => {
    const build = () => anthropic({ contextManagement: { edits: [edit] } }).build();
    expect(build).toThrow(TypeError);
    expect(build).toThrow(message);
  });

  it("reports compaction counts, never the summary, on generate and stream", async () => {
    const t = anthropic(compacting, { content: SUMMARY });
    const generated = await t.build().generate(request);
    const streamed = await completed(t.build().stream!(request));
    for (const response of [generated, streamed]) {
      expect(response.metadata?.contextManagement).toEqual({
        appliedEdits: [], editCount: 0, clearedInputTokens: 0,
        compaction: { passes: 1, inputTokens: 180000, outputTokens: 3500 }
      });
      expect(JSON.stringify(response.metadata?.contextManagement)).not.toContain("Summary");
    }
  });

  it("keeps the compaction block and sends it back unchanged on generate", async () => {
    const t = anthropic(compacting, { content: SUMMARY });
    const provider = t.build();
    const first = await provider.generate(request);
    expect(first.content).toBe("done");
    await provider.generate({ ...request, messages: [...request.messages, { role: "assistant", content: first.content, ...(first.metadata ? { metadata: first.metadata } : {}) }, { role: "user", content: "Go on." }] });
    const messages = t.bodies[1]?.messages as { role: string; content: unknown }[];
    expect(messages[1]).toEqual({ role: "assistant", content: [{ type: "compaction", content: SUMMARY }, { type: "text", text: "done" }] });
  });

  it("keeps the compaction block and sends it back unchanged on stream", async () => {
    const t = anthropic(compacting, { content: SUMMARY });
    const provider = t.build();
    const first = await completed(provider.stream!(request));
    expect(first.content).toBe("done");
    await completed(provider.stream!({ ...request, messages: [...request.messages, { role: "assistant", content: first.content, ...(first.metadata ? { metadata: first.metadata } : {}) }, { role: "user", content: "Go on." }] }));
    const messages = t.bodies[1]?.messages as { role: string; content: unknown }[];
    expect(messages[1]).toEqual({ role: "assistant", content: [{ type: "compaction", content: SUMMARY }, { type: "text", text: "done" }] });
  });

  it("keeps a block whose summary is null, as the API sent it", async () => {
    const t = anthropic(compacting, { content: null });
    const provider = t.build();
    const first = await provider.generate(request);
    await provider.generate({ ...request, messages: [...request.messages, { role: "assistant", content: first.content, ...(first.metadata ? { metadata: first.metadata } : {}) }, { role: "user", content: "Go on." }] });
    const messages = t.bodies[1]?.messages as { content: unknown }[];
    expect(messages[1]?.content).toEqual([{ type: "compaction", content: null }, { type: "text", text: "done" }]);
  });

  it("(control) reports nothing extra and keeps no turn when the API did not compact", async () => {
    const t = anthropic(compacting);
    const provider = t.build();
    const first = await provider.generate(request);
    expect(first.metadata).toEqual({ stopReason: "end_turn" }); // the stop reason is the only metadata of a plain reply
    await provider.generate({ ...request, messages: [...request.messages, { role: "assistant", content: first.content }, { role: "user", content: "Go on." }] });
    const messages = t.bodies[1]?.messages as { content: unknown }[];
    // While caching, a plain-text message goes as one text block, so its shape never changes across turns.
    expect(messages[1]?.content).toEqual([{ type: "text", text: "done" }]);
  });

  it("(control) the clear edits still send exactly what they sent, with their beta alone", async () => {
    const edits = [{ type: "clear_thinking_20251015", keep: { type: "thinking_turns", value: 2 } }, { type: "clear_tool_uses_20250919" }];
    const t = anthropic({ contextManagement: { edits } });
    await t.build().generate(request);
    expect(t.bodies[0]?.context_management).toEqual({ edits });
    expect(t.headers[0]?.["anthropic-beta"]).toBe(CLEAR_BETA);
  });

  it("(control) a thinking edit must still come first", () => {
    const edits = [COMPACT, { type: "clear_thinking_20251015" }];
    expect(() => anthropic({ contextManagement: { edits } }).build()).toThrow(/must come before the other edits/);
  });
});
