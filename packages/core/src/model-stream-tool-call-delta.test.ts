import { describe, expect, it } from "vitest";
import {
  AnthropicMessagesProvider,
  ChatCompletionsCompatibleProvider,
  StructuredResponsesProvider,
  collectModelStream,
  modelStreamEventToJson,
  type ModelProvider,
  type ModelRequest,
  type ModelStreamEvent
} from "./index.js";

const TOOLS = [{ name: "files.read", description: "Read a file.", inputSchema: { type: "object", properties: { path: { type: "string" } } } }];

function request(): ModelRequest {
  return {
    agent: { id: "a", name: "A", instructions: "Help.", model: "m" },
    messages: [{ role: "user", content: "read a.txt" }],
    tools: TOOLS,
    modalities: ["text"]
  } as unknown as ModelRequest;
}

function sseBody(chunks: readonly unknown[], done = true): Response {
  const lines = chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("") + (done ? "data: [DONE]\n\n" : "");
  return new Response(lines, { status: 200, headers: { "content-type": "text/event-stream" } });
}

async function events(provider: ModelProvider): Promise<ModelStreamEvent[]> {
  const out: ModelStreamEvent[] = [];
  for await (const event of provider.stream!(request())) out.push(event);
  return out;
}

/** The argument fragments in order, and that the whole call still arrives after them. */
function expectDeltasThenCall(all: readonly ModelStreamEvent[], name: string): void {
  const deltas = all.filter((event) => event.kind === "model.stream.tool_call_delta");
  expect(deltas.length).toBeGreaterThanOrEqual(2);
  expect(deltas.map((event) => event.toolCallDelta?.argumentsDelta).join("")).toBe('{"path":"a.txt"}');
  expect(deltas.every((event) => event.toolCallDelta?.index === deltas[0]!.toolCallDelta?.index)).toBe(true);
  expect(deltas.some((event) => event.toolCallDelta?.name === name)).toBe(true);
  const lastDelta = all.lastIndexOf(deltas.at(-1)!);
  const call = all.findIndex((event) => event.kind === "model.stream.tool_call");
  expect(call).toBeGreaterThan(lastDelta);
  expect(all[call]!.toolCall).toMatchObject({ name, arguments: { path: "a.txt" } });
}

describe("model.stream.tool_call_delta", () => {
  it("Chat Completions streams each tool_calls arguments fragment, under the agent's own tool name", async () => {
    const provider = new ChatCompletionsCompatibleProvider({
      id: "chat", model: "m", baseUrl: "https://example.test/v1", apiKey: "k",
      fetch: (async () => sseBody([
        { id: "c1", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "files_read", arguments: "" } }] } }] },
        { id: "c1", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '{"path":' } }] } }] },
        { id: "c1", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '"a.txt"}' } }] }, finish_reason: "tool_calls" }] }
      ])) as unknown as typeof fetch
    });
    const all = await events(provider);
    expectDeltasThenCall(all, "files.read");
    expect(all.find((event) => event.kind === "model.stream.tool_call_delta")?.toolCallDelta?.id).toBe("call_1");
  });

  it("the Responses API streams response.function_call_arguments.delta", async () => {
    const provider = new StructuredResponsesProvider({
      id: "responses", model: "m", baseUrl: "https://example.test/v1",
      fetch: (async () => sseBody([
        { type: "response.output_item.added", output_index: 0, item: { type: "function_call", id: "fc_1", call_id: "call_1", name: "files_read", arguments: "" } },
        { type: "response.function_call_arguments.delta", output_index: 0, item_id: "fc_1", delta: '{"path":' },
        { type: "response.function_call_arguments.delta", output_index: 0, item_id: "fc_1", delta: '"a.txt"}' },
        { type: "response.function_call_arguments.done", output_index: 0, item_id: "fc_1", arguments: '{"path":"a.txt"}' },
        { type: "response.output_item.done", output_index: 0, item: { type: "function_call", id: "fc_1", call_id: "call_1", name: "files_read", arguments: '{"path":"a.txt"}' } },
        { type: "response.completed", response: { id: "r1", status: "completed", output: [] } }
      ])) as unknown as typeof fetch
    });
    expectDeltasThenCall(await events(provider), "files.read");
  });

  it("Anthropic streams each input_json_delta", async () => {
    const provider = new AnthropicMessagesProvider({
      id: "anthropic", model: "claude-test", authMode: "apiKey", token: () => "sk-ant-api03-x",
      fetch: (async () => sseBody([
        { type: "message_start", message: { id: "msg", model: "claude-test", usage: {} } },
        { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "tu_1", name: "files_read" } },
        { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"path":' } },
        { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '"a.txt"}' } },
        { type: "content_block_stop", index: 0 },
        { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 3 } },
        { type: "message_stop" }
      ], false)) as unknown as typeof fetch
    });
    const all = await events(provider);
    expectDeltasThenCall(all, "files.read");
    expect(all.find((event) => event.kind === "model.stream.tool_call_delta")?.toolCallDelta?.id).toBe("tu_1");
  });

  it("collecting a stream uses the whole call once, not the fragments", async () => {
    const response = await collectModelStream([
      { kind: "model.stream.tool_call_delta", toolCallDelta: { index: 0, id: "c", name: "files.read", argumentsDelta: '{"path":' } },
      { kind: "model.stream.tool_call_delta", toolCallDelta: { index: 0, argumentsDelta: '"a.txt"}' } },
      { kind: "model.stream.tool_call", toolCall: { id: "c", name: "files.read", arguments: { path: "a.txt" } } },
      { kind: "model.stream.completed", response: { content: "" } }
    ]);
    expect(response.toolCalls).toEqual([{ id: "c", name: "files.read", arguments: { path: "a.txt" } }]);
  });

  it("the trace form of a delta carries its length, never the argument text", () => {
    const json = modelStreamEventToJson({
      kind: "model.stream.tool_call_delta",
      toolCallDelta: { index: 1, id: "c", name: "files.read", argumentsDelta: '{"token":"secret"}' }
    });
    expect(json).toEqual({
      kind: "model.stream.tool_call_delta",
      toolCallDelta: { index: 1, id: "c", name: "files.read", argumentsLength: 18 }
    });
    expect(JSON.stringify(json)).not.toContain("secret");
  });

  it("a second parallel call whose arguments do not parse carries argumentsError, not a silent {}", async () => {
    // gpt-oss-120b on Together, 2026-10-16: file_write (index 0) parsed, and shell (index 1) streamed 347
    // characters that did not parse. The call used to arrive with `{}` and no sign anything was wrong.
    const provider = new ChatCompletionsCompatibleProvider({
      id: "chat", model: "m", baseUrl: "https://example.test/v1", apiKey: "k",
      fetch: (async () => sseBody([
        { id: "c1", choices: [{ index: 0, delta: { tool_calls: [
          { index: 0, id: "call_a", type: "function", function: { name: "files_read", arguments: '{"path":"a.txt"}' } },
          { index: 1, id: "call_b", type: "function", function: { name: "files_read", arguments: '{"path":"b.txt"' } }
        ] } }] },
        { id: "c1", choices: [{ index: 0, delta: { tool_calls: [{ index: 1, function: { arguments: ' trailing}' } }] }, finish_reason: "tool_calls" }] }
      ])) as unknown as typeof fetch
    });
    const calls = (await events(provider)).filter((event) => event.kind === "model.stream.tool_call").map((event) => event.toolCall!);
    expect(calls[0]).toMatchObject({ id: "call_a", arguments: { path: "a.txt" } });
    expect(calls[0]!.argumentsError).toBeUndefined();
    expect(calls[1]).toMatchObject({ id: "call_b", arguments: {} });
    expect(calls[1]!.argumentsError).toMatch(/not valid JSON/);
  });

  it("empty argument text means no arguments and is not an error", async () => {
    const provider = new ChatCompletionsCompatibleProvider({
      id: "chat", model: "m", baseUrl: "https://example.test/v1", apiKey: "k",
      fetch: (async () => sseBody([
        { id: "c1", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_e", type: "function", function: { name: "files_read", arguments: "" } }] }, finish_reason: "tool_calls" }] }
      ])) as unknown as typeof fetch
    });
    const call = (await events(provider)).find((event) => event.kind === "model.stream.tool_call")!.toolCall!;
    expect(call.arguments).toEqual({});
    expect(call.argumentsError).toBeUndefined();
  });
});
