import { describe, expect, it, vi } from "vitest";
import { AnthropicMessagesProvider, type AnthropicMessagesOptions, type ModelRequest, type ModelResponse, type ModelStreamEvent } from "./index.js";

// Server-side context editing on Anthropic Messages (docs: "Context editing"): the `context_management` request
// field with `edits`, behind the `context-management-2025-06-27` beta header. The answer reports what it cleared in
// `context_management.applied_edits`; on a stream that arrives on the final `message_delta`, beside `delta` and `usage`.

const BETA = "context-management-2025-06-27";
const request: ModelRequest = {
  agent: { id: "cm", name: "Context management", instructions: "Answer.", model: "test" },
  messages: [{ role: "user", content: "Hello." }],
  modalities: ["text"]
};

const APPLIED = [
  { type: "clear_thinking_20251015", cleared_thinking_turns: 3, cleared_input_tokens: 15000 },
  { type: "clear_tool_uses_20250919", cleared_tool_uses: 8, cleared_input_tokens: 50000 }
];

const EDITS = [
  { type: "clear_thinking_20251015", keep: { type: "thinking_turns", value: 2 } },
  {
    type: "clear_tool_uses_20250919",
    trigger: { type: "input_tokens", value: 50000 },
    keep: { type: "tool_uses", value: 5 },
    clear_at_least: { type: "input_tokens", value: 5000 },
    exclude_tools: ["web_search"],
    clear_tool_inputs: true
  }
];

function sse(applied: unknown): Response {
  const events: Record<string, unknown>[] = [
    { type: "message_start", message: { id: "msg_1", model: "test", usage: { input_tokens: 1, output_tokens: 0 } } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "done" } },
    {
      type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 },
      ...(applied !== undefined ? { context_management: { applied_edits: applied } } : {})
    },
    { type: "message_stop" }
  ];
  return new Response(events.map((event) => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" }
  });
}

function anthropic(options: Record<string, unknown> = {}, applied?: unknown) {
  const headers: Record<string, string>[] = [];
  const bodies: Record<string, unknown>[] = [];
  const fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
    headers.push({ ...(init?.headers as Record<string, string>) });
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    bodies.push(body);
    if (body.stream) return sse(applied);
    return Response.json({
      id: "msg_1", model: "test", role: "assistant", content: [{ type: "text", text: "done" }],
      stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 },
      ...(applied !== undefined ? { context_management: { applied_edits: applied } } : {})
    });
  });
  const build = () => new AnthropicMessagesProvider({
    id: "test", model: "test", authMode: "apiKey", token: () => "unused", fetch, promptCacheTtl: false, contextManagement: false, serverTools: {}, ...options
  } as AnthropicMessagesOptions);
  return { build, headers, bodies };
}

async function completed(stream: AsyncIterable<ModelStreamEvent>): Promise<ModelResponse | undefined> {
  let response: ModelResponse | undefined;
  for await (const event of stream) if (event.kind === "model.stream.completed") response = event.response;
  return response;
}

const betaNames = (header: Record<string, string> | undefined) => Object.keys(header ?? {}).filter((name) => name.toLowerCase() === "anthropic-beta");

describe("Anthropic contextManagement option", () => {
  it("sends context_management exactly as given on generate", async () => {
    const t = anthropic({ contextManagement: { edits: EDITS } });
    await t.build().generate(request);
    expect(t.bodies[0]?.context_management).toEqual({ edits: EDITS });
  });

  it("sends context_management exactly as given on stream", async () => {
    const t = anthropic({ contextManagement: { edits: EDITS } });
    await completed(t.build().stream!(request));
    expect(t.bodies[0]?.context_management).toEqual({ edits: EDITS });
    expect(t.bodies[0]?.stream).toBe(true);
  });

  it("sends an edit with only its type", async () => {
    const t = anthropic({ contextManagement: { edits: [{ type: "clear_tool_uses_20250919" }] } });
    await t.build().generate(request);
    expect(t.bodies[0]?.context_management).toEqual({ edits: [{ type: "clear_tool_uses_20250919" }] });
  });

  it("accepts keep: \"all\" on a thinking edit", async () => {
    const edits = [{ type: "clear_thinking_20251015", keep: "all" }];
    const t = anthropic({ contextManagement: { edits } });
    await t.build().generate(request);
    expect(t.bodies[0]?.context_management).toEqual({ edits });
  });

  it("adds the beta header once, in generate and stream", async () => {
    const t = anthropic({ contextManagement: { edits: EDITS } });
    await t.build().generate(request);
    await completed(t.build().stream!(request));
    for (const header of t.headers) {
      expect(betaNames(header)).toHaveLength(1);
      expect(header["anthropic-beta"]).toBe(BETA);
    }
  });

  it("adds the beta after the betas option and a defaultHeaders value, without duplicates", async () => {
    const t = anthropic({
      contextManagement: { edits: EDITS },
      betas: ["a"],
      defaultHeaders: { "anthropic-beta": `${BETA},b` }
    });
    await t.build().generate(request);
    expect(betaNames(t.headers[0])).toHaveLength(1);
    expect(t.headers[0]?.["anthropic-beta"]).toBe(`a,${BETA},b`);
    expect(t.bodies[0]?.context_management).toEqual({ edits: EDITS });
  });

  it.each([
    ["a non-object", "edits"],
    ["no edits", {}],
    ["edits that is not an array", { edits: "clear_tool_uses_20250919" }],
    ["an empty edits list", { edits: [] }],
    ["an unknown edit type", { edits: [{ type: "clear_everything" }] }],
    ["a non-object edit", { edits: ["clear_tool_uses_20250919"] }],
    ["an unknown field on an edit", { edits: [{ type: "clear_tool_uses_20250919", keep_all: true }] }],
    ["an unknown field on the option", { edits: [{ type: "clear_tool_uses_20250919" }], extra: 1 }],
    ["a tool-uses trigger with a negative value", { edits: [{ type: "clear_tool_uses_20250919", trigger: { type: "tool_uses", value: -1 } }] }],
    ["a trigger of an unknown type", { edits: [{ type: "clear_tool_uses_20250919", trigger: { type: "words", value: 1 } }] }],
    ["a fractional keep", { edits: [{ type: "clear_tool_uses_20250919", keep: { type: "tool_uses", value: 1.5 } }] }],
    ["a keep of the wrong type", { edits: [{ type: "clear_tool_uses_20250919", keep: { type: "thinking_turns", value: 1 } }] }],
    ["a clear_at_least that is not input tokens", { edits: [{ type: "clear_tool_uses_20250919", clear_at_least: { type: "tool_uses", value: 1 } }] }],
    ["exclude_tools that is not a list of strings", { edits: [{ type: "clear_tool_uses_20250919", exclude_tools: ["a", 1] }] }],
    ["clear_tool_inputs that is not a boolean", { edits: [{ type: "clear_tool_uses_20250919", clear_tool_inputs: "yes" }] }],
    ["a thinking keep of zero turns", { edits: [{ type: "clear_thinking_20251015", keep: { type: "thinking_turns", value: 0 } }] }],
    ["a thinking keep that is another string", { edits: [{ type: "clear_thinking_20251015", keep: "some" }] }],
    ["the thinking edit listed after another edit", { edits: [{ type: "clear_tool_uses_20250919" }, { type: "clear_thinking_20251015" }] }],
    ["null", null]
  ])("refuses %s at construction with a TypeError that names contextManagement", (_name, contextManagement) => {
    const t = anthropic({ contextManagement });
    expect(() => t.build()).toThrow(TypeError);
    expect(() => t.build()).toThrow(/contextManagement/);
  });

  it("copies the edits at construction", async () => {
    const edits = [{ type: "clear_tool_uses_20250919", keep: { type: "tool_uses", value: 3 } }];
    const t = anthropic({ contextManagement: { edits } });
    const provider = t.build();
    edits[0]!.keep.value = 99;
    edits.push({ type: "clear_tool_uses_20250919", keep: { type: "tool_uses", value: 1 } });
    await provider.generate(request);
    expect(t.bodies[0]?.context_management).toEqual({ edits: [{ type: "clear_tool_uses_20250919", keep: { type: "tool_uses", value: 3 } }] });
  });

  it("reports the applied edits as counts in the response metadata on generate", async () => {
    const t = anthropic({ contextManagement: { edits: EDITS } }, APPLIED);
    const response = await t.build().generate(request);
    expect(response.metadata?.contextManagement).toEqual({
      appliedEdits: [
        { type: "clear_thinking_20251015", clearedThinkingTurns: 3, clearedInputTokens: 15000 },
        { type: "clear_tool_uses_20250919", clearedToolUses: 8, clearedInputTokens: 50000 }
      ],
      editCount: 2,
      clearedInputTokens: 65000
    });
  });

  it("reports the applied edits from the final message_delta on stream", async () => {
    const t = anthropic({ contextManagement: { edits: EDITS } }, APPLIED);
    const response = await completed(t.build().stream!(request));
    expect(response?.metadata?.contextManagement).toMatchObject({ editCount: 2, clearedInputTokens: 65000 });
  });

  it("reports an empty applied_edits list as zero edits", async () => {
    const t = anthropic({ contextManagement: { edits: EDITS } }, []);
    const response = await t.build().generate(request);
    expect(response.metadata?.contextManagement).toEqual({ appliedEdits: [], editCount: 0, clearedInputTokens: 0 });
  });

  it("ignores malformed applied_edits entries and keeps the well-formed ones", async () => {
    const t = anthropic({ contextManagement: { edits: EDITS } }, [null, "x", { type: 5 }, { type: "clear_tool_uses_20250919", cleared_tool_uses: -1, cleared_input_tokens: "many" }, APPLIED[1]]);
    const response = await t.build().generate(request);
    const report = response.metadata?.contextManagement as { editCount: number; clearedInputTokens: number } | undefined;
    expect(report?.editCount).toBe(2);
    expect(report?.clearedInputTokens).toBe(50000);
  });

  it("(control) no option: body and headers are unchanged and nothing is reported", async () => {
    const t = anthropic();
    const response = await t.build().generate(request);
    expect(Object.keys(t.bodies[0] ?? {})).not.toContain("context_management");
    expect(betaNames(t.headers[0])).toHaveLength(0);
    expect(response.metadata?.contextManagement).toBeUndefined();
    const streamed = await completed(t.build().stream!(request));
    expect(streamed?.metadata?.contextManagement).toBeUndefined();
  });

  it("(control) a response without applied edits reports nothing", async () => {
    const t = anthropic({ contextManagement: { edits: EDITS } });
    const response = await t.build().generate(request);
    expect(response.metadata?.contextManagement).toBeUndefined();
  });
});
