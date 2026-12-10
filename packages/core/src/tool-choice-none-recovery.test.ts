import { describe, expect, it } from "vitest";
import { createProviderFromModel } from "./models.js";
import type { ModelRequest } from "./types.js";

// Recorded from api.groq.com (openai/gpt-oss-20b, 2026-10-08): a tool_choice "none" turn after tool results.
const GROQ_400 = '{"error":{"message":"Tool choice is none, but model called a tool","type":"invalid_request_error","code":"tool_use_failed","failed_generation":"{\\"name\\": \\"quote_order\\", \\"arguments\\": {\\"sku\\":\\"widget\\"}}"}}';
const reply = (message: object) => new Response(JSON.stringify({ choices: [{ index: 0, message: { role: "assistant", ...message }, finish_reason: "stop" }] }), { status: 200 });

const request = {
  messages: [
    { role: "user", content: "Quote 3 widgets." },
    { role: "assistant", content: "", toolCalls: [{ id: "c1", name: "quote_order", arguments: { sku: "widget" } }] },
    { role: "tool", toolCallId: "c1", name: "quote_order", content: '{"total":24}' }
  ],
  tools: [{ name: "quote_order", description: "Quote.", inputSchema: { type: "object", properties: {} } }],
  toolChoice: "none"
} as unknown as ModelRequest;

function groq(replies: (() => Response)[]) {
  const bodies: Record<string, any>[] = [];
  const fetchImpl = (async (_u: string, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)));
    return replies[bodies.length - 1]!();
  }) as unknown as typeof fetch;
  return { bodies, provider: createProviderFromModel("groq:openai/gpt-oss-20b", { apiKey: "k", fetch: fetchImpl, retry: false }) };
}

describe("groq: tool_choice none answered with 400 because the model called a tool", () => {
  it("sends the turn again with tools allowed and takes the text, ignoring a tool call", async () => {
    const { bodies, provider } = groq([() => new Response(GROQ_400, { status: 400 }), () => reply({ content: "Total is 24.", tool_calls: [{ id: "x", type: "function", function: { name: "quote_order", arguments: "{}" } }] })]);
    const response = await provider.generate(request);
    expect(response.content).toBe("Total is 24.");
    expect(response.toolCalls ?? []).toEqual([]);
    expect(bodies[0]!.tool_choice).toBe("none");
    expect(bodies[1]!.tool_choice).toBe("auto");
    expect(bodies[1]!.tools).toHaveLength(1);
  });

  it("with no text in that reply, asks once more for the answer in words", async () => {
    const { bodies, provider } = groq([
      () => new Response(GROQ_400, { status: 400 }),
      () => reply({ content: "", tool_calls: [{ id: "x", type: "function", function: { name: "quote_order", arguments: "{}" } }] }),
      () => reply({ content: "Total is 24." })
    ]);
    const response = await provider.generate(request);
    expect(response.content).toBe("Total is 24.");
    expect(bodies[2]!.tools).toBeUndefined();
    expect(bodies[2]!.messages.some((m: any) => m.role === "tool" || m.tool_calls)).toBe(false);
    expect(bodies[2]!.messages.at(-1)).toEqual({ role: "user", content: expect.stringContaining("plain text") });
  });

  it("leaves other errors, other tool choices and other vendors alone", async () => {
    const other = groq([() => new Response('{"error":{"message":"bad key"}}', { status: 401 })]);
    await expect(other.provider.generate(request)).rejects.toThrow(/401/);
    const auto = groq([() => reply({ content: "hi" })]);
    await auto.provider.generate({ ...request, toolChoice: "auto" } as ModelRequest);
    expect(auto.bodies).toHaveLength(1);
    const xai = createProviderFromModel("xai:grok-4", { apiKey: "k", retry: false, fetch: (async () => new Response(GROQ_400, { status: 400 })) as unknown as typeof fetch });
    await expect(xai.generate(request)).rejects.toThrow(/Tool choice is none/);
  });

  it("a stream where the model calls a tool and says nothing is answered by the recovery, the call never shown", async () => {
    const sse = () => new Response('data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"x","type":"function","function":{"name":"quote_order","arguments":"{}"}}]},"finish_reason":null}]}\n\ndata: {"choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\ndata: [DONE]\n\n', { status: 200, headers: { "content-type": "text/event-stream" } });
    const { provider } = groq([sse, () => reply({ content: "Total is 24." })]);
    const kinds: string[] = [];
    for await (const event of provider.stream!(request)) kinds.push(event.kind);
    expect(kinds).not.toContain("model.stream.tool_call");
    expect(kinds.at(-1)).toBe("model.stream.completed");
  });

  it("a stream that reasons, then ends with an error event carrying the refusal, is recovered", async () => {
    const sse = () => new Response('data: {"choices":[{"index":0,"delta":{"reasoning":"thinking","channel":"analysis"},"finish_reason":null}]}\n\nevent: error\ndata: {"error":{"message":"Tool choice is none, but model called a tool","type":"invalid_request_error","code":"tool_use_failed","status_code":400}}\n\n', { status: 200, headers: { "content-type": "text/event-stream" } });
    const { provider } = groq([sse, () => reply({ content: "Total is 24." })]);
    let text = "";
    for await (const event of provider.stream!(request)) if (event.kind === "model.stream.delta") text += String(event.content);
    expect(text).toBe("Total is 24.");
  });

  it("a stream refused the same way answers from the recovered text", async () => {
    const { provider } = groq([() => new Response(GROQ_400, { status: 400 }), () => reply({ content: "Total is 24." })]);
    const kinds: string[] = [];
    let text = "";
    for await (const event of provider.stream!(request)) { kinds.push(event.kind); if (event.kind === "model.stream.delta") text += String(event.content); }
    expect(text).toBe("Total is 24.");
    expect(kinds.at(-1)).toBe("model.stream.completed");
  });
});

// Recorded from api.groq.com (openai/gpt-oss-120b, 2026-10-09, launch/6 live check): after a tool result, a turn
// that wants a JSON answer makes the model call a pseudo-tool `json` it was never offered. Groq sends this as an
// `event: error` payload inside the stream (or as the body of an HTTP 400 on a non-streamed call).
const UNKNOWN_TOOL = {
  error: {
    message: "Tool call validation failed: tool call validation failed: attempted to call tool 'json' which was not in request.tools",
    type: "invalid_request_error",
    code: "tool_use_failed",
    failed_generation: '{"name": "json", "arguments": {"sum":42,"sentence":"The sum is 42."}}',
    status_code: 400
  }
};
const unknownTool400 = () => new Response(JSON.stringify(UNKNOWN_TOOL), { status: 400 });
const sseHeaders = { status: 200, headers: { "content-type": "text/event-stream" } };
const unknownToolMidStream = () => new Response(`data: {"choices":[{"index":0,"delta":{"reasoning":"The user wants JSON.","channel":"analysis"},"finish_reason":null}]}\n\nevent: error\ndata: ${JSON.stringify(UNKNOWN_TOOL)}\n\n`, sseHeaders);
const sseText = (text: string) => () => new Response(`data: {"choices":[{"index":0,"delta":{"content":${JSON.stringify(text)}},"finish_reason":null}]}\n\ndata: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n`, sseHeaders);
const answer = '{"sum":42,"sentence":"The sum is 42."}';
const afterTool = {
  messages: [
    { role: "system", content: "Return only valid JSON matching this JSON Schema." },
    { role: "user", content: "What is 27 + 15? Use the add tool." },
    { role: "assistant", content: "", toolCalls: [{ id: "c1", name: "add", arguments: { a: 27, b: 15 } }] },
    { role: "tool", toolCallId: "c1", name: "add", content: '{"sum":42}' }
  ],
  tools: [{ name: "add", description: "Add two numbers.", inputSchema: { type: "object", properties: {} } }]
} as unknown as ModelRequest;
async function streamText(provider: ReturnType<typeof groq>["provider"], req: ModelRequest) {
  let text = "";
  const kinds: string[] = [];
  for await (const event of provider.stream!(req)) { kinds.push(event.kind); if (event.kind === "model.stream.delta") text += String(event.content); }
  return { text, kinds };
}

describe("groq: a turn answered with tool_use_failed because the model called a tool it was not offered", () => {
  it("generate, toolChoice unset, HTTP 400: sends the turn once more with tool_choice none (tools still declared) and takes the text", async () => {
    const { bodies, provider } = groq([unknownTool400, () => reply({ content: answer })]);
    const response = await provider.generate(afterTool);
    expect(response.content).toBe(answer);
    expect(response.toolCalls ?? []).toEqual([]);
    expect(bodies).toHaveLength(2);
    expect(bodies[0]!.tool_choice).toBeUndefined();
    expect(bodies[1]!.tool_choice).toBe("none");
    expect(bodies[1]!.tools).toHaveLength(1);
  });

  it("stream, toolChoice unset, the error arrives mid-stream after reasoning: recovered with the none turn's text", async () => {
    const { bodies, provider } = groq([unknownToolMidStream, () => reply({ content: answer })]);
    const { text, kinds } = await streamText(provider, afterTool);
    expect(text).toBe(answer);
    expect(kinds.at(-1)).toBe("model.stream.completed");
    expect(bodies[1]!.tool_choice).toBe("none");
  });

  it("stream, toolChoice auto, HTTP 400: recovered the same way", async () => {
    const { bodies, provider } = groq([unknownTool400, () => reply({ content: answer })]);
    const { text } = await streamText(provider, { ...afterTool, toolChoice: "auto" } as ModelRequest);
    expect(text).toBe(answer);
    expect(bodies[0]!.tool_choice).toBe("auto");
    expect(bodies[1]!.tool_choice).toBe("none");
  });

  it("when the none turn is itself refused or empty, asks once with the tool history as text and no tools, then stops", async () => {
    const refusedNone = groq([unknownTool400, () => new Response(GROQ_400, { status: 400 }), () => reply({ content: answer })]);
    expect((await refusedNone.provider.generate(afterTool)).content).toBe(answer);
    expect(refusedNone.bodies.map((b) => b.tool_choice)).toEqual([undefined, "none", undefined]);
    expect(refusedNone.bodies[2]!.tools).toBeUndefined();
    expect(refusedNone.bodies[2]!.messages.some((m: any) => m.role === "tool" || m.tool_calls)).toBe(false);
    const emptyNone = groq([unknownTool400, () => reply({ content: "" }), () => reply({ content: answer })]);
    expect((await emptyNone.provider.generate(afterTool)).content).toBe(answer);
    expect(emptyNone.bodies).toHaveLength(3);
    // The text re-ask failing the same way is the end: the error reaches the caller, nothing loops.
    const stuck = groq([unknownTool400, unknownTool400, unknownTool400, () => reply({ content: "never sent" })]);
    await expect(stuck.provider.generate(afterTool)).rejects.toThrow(/was not in request\.tools/);
    expect(stuck.bodies).toHaveLength(3);
  });

  it("a tool_choice none turn that calls an undeclared tool goes straight to the text re-ask", async () => {
    const { bodies, provider } = groq([unknownTool400, () => reply({ content: answer })]);
    expect((await provider.generate({ ...afterTool, toolChoice: "none" } as ModelRequest)).content).toBe(answer);
    expect(bodies.map((b) => b.tool_choice)).toEqual(["none", undefined]);
    expect(bodies[1]!.tools).toBeUndefined();
  });

  it("the none refusal's tools-allowed re-send hitting an undeclared tool falls to the text re-ask instead of failing", async () => {
    const { bodies, provider } = groq([() => new Response(GROQ_400, { status: 400 }), unknownTool400, () => reply({ content: "Total is 24." })]);
    expect((await provider.generate(request)).content).toBe("Total is 24.");
    expect(bodies.map((b) => b.tool_choice)).toEqual(["none", "auto", undefined]);
  });

  it("leaves alone: a tool_use_failed about a declared tool, toolChoice required, an error after text was shown, and other vendors", async () => {
    const declared = { error: { ...UNKNOWN_TOOL.error, message: "Tool call validation failed: parameters for tool add did not match schema", failed_generation: '{"name": "add", "arguments": {}}' } };
    const bad = groq([() => new Response(JSON.stringify(declared), { status: 400 })]);
    await expect(bad.provider.generate(afterTool)).rejects.toThrow(/did not match schema/);
    expect(bad.bodies).toHaveLength(1);
    const named = { error: { ...UNKNOWN_TOOL.error, message: "Tool call validation failed: attempted to call tool 'add' which was not in request.tools" } };
    const misnamed = groq([() => new Response(JSON.stringify(named), { status: 400 })]);
    await expect(misnamed.provider.generate(afterTool)).rejects.toThrow(/tool_use_failed/);
    const required = groq([unknownTool400]);
    await expect(required.provider.generate({ ...afterTool, toolChoice: "required" } as ModelRequest)).rejects.toThrow(/was not in request\.tools/);
    expect(required.bodies).toHaveLength(1);
    const late = groq([() => new Response(`data: {"choices":[{"index":0,"delta":{"content":"The sum"},"finish_reason":null}]}\n\nevent: error\ndata: ${JSON.stringify(UNKNOWN_TOOL)}\n\n`, sseHeaders)]);
    await expect(streamText(late.provider, afterTool)).rejects.toThrow(/was not in request\.tools/);
    expect(late.bodies).toHaveLength(1);
    const xai = createProviderFromModel("xai:grok-4", { apiKey: "k", retry: false, fetch: (async () => unknownTool400()) as unknown as typeof fetch });
    await expect(xai.generate(afterTool)).rejects.toThrow(/was not in request\.tools/);
  });

  it("a stream that answers normally is passed through untouched", async () => {
    const { bodies, provider } = groq([sseText(answer)]);
    const { text } = await streamText(provider, afterTool);
    expect(text).toBe(answer);
    expect(bodies).toHaveLength(1);
  });
});
