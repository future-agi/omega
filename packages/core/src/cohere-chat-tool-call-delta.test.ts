import { describe, expect, it } from "vitest";
import { createCohereChatProvider } from "./cohere-chat.js";
import { collectModelStream, streamModelResponse } from "./streaming.js";
import type { JsonObject, ModelRequest, ModelStreamEvent } from "./types.js";

const TOOLS: ModelRequest["tools"] = [
  { name: "files.read", description: "Read a file.", inputSchema: { type: "object", properties: { path: { type: "string" } } } },
  { name: "files_read", description: "Read another file.", inputSchema: { type: "object", properties: { path: { type: "string" } } } }
];

function request(): ModelRequest {
  return {
    agent: { id: "delta-test", name: "Delta test", instructions: "Read the files.", model: "cohere:command-a-03-2025" },
    messages: [{ role: "user", content: "Read the files." }],
    tools: TOOLS,
    modalities: ["text"]
  };
}

function toolEvent(type: "tool-call-start" | "tool-call-delta", index: number, call: JsonObject): JsonObject {
  return { type, index, delta: { message: { tool_calls: call } } };
}

const END: JsonObject = {
  type: "message-end",
  delta: { finish_reason: "TOOL_CALL", usage: { tokens: { input_tokens: 7, output_tokens: 4 } } }
};

/** Real SSE framing, with CRLF and each event split across transport chunks. No network calls. */
function provider(events: readonly JsonObject[]) {
  return createCohereChatProvider({
    model: "command-a-03-2025",
    baseUrl: "https://cohere.test",
    fetch: async () => {
      const encoder = new TextEncoder();
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          for (const event of events) {
            const bytes = encoder.encode(`event: ${String(event.type)}\r\ndata: ${JSON.stringify(event)}\r\n\r\n`);
            const split = Math.floor(bytes.length / 2);
            controller.enqueue(bytes.slice(0, split));
            controller.enqueue(bytes.slice(split));
          }
          controller.close();
        }
      });
      return new Response(body, { headers: { "content-type": "text/event-stream" } });
    }
  });
}

async function collect(events: readonly JsonObject[]): Promise<ModelStreamEvent[]> {
  const all: ModelStreamEvent[] = [];
  for await (const event of provider(events).stream(request())) all.push(event);
  return all;
}

function deltas(events: readonly ModelStreamEvent[]): ModelStreamEvent[] {
  return events.filter((event) => event.kind === "model.stream.tool_call_delta");
}

function expectedDelta(index: number, id: string, name: string, argumentsDelta: string): ModelStreamEvent {
  return {
    kind: "model.stream.tool_call_delta",
    toolCallDelta: { index, id, name, argumentsDelta },
    metadata: { source: "cohere.tool_call_delta" }
  };
}

describe("Cohere streaming tool-call argument deltas", () => {
  it("never streams tool-call arguments inherited from Object.prototype", async () => {
    const proto = Object.prototype as Record<string, unknown>;
    try {
      proto.arguments = "{\"path\":\"inherited\"}";
      const events = await collect([
        toolEvent("tool-call-start", 0, { id: "call_a", type: "function", function: { name: "files.read" } }),
        END
      ]);
      expect(deltas(events)).toEqual([]);
      const completed = events.find((event) => event.kind === "model.stream.completed");
      expect(JSON.stringify(completed)).not.toContain("inherited");
    } finally {
      delete proto.arguments;
    }
  });

  it("emits ordered argument fragments before message-end with the registered name and unchanged final JSON", async () => {
    const fragments = ['{"path":', '"docs/café.txt",', '"nested":{"enabled":true}}'];
    const all = await collect([
      { type: "message-start", id: "message-1" },
      toolEvent("tool-call-start", 0, { id: "call-1", function: { name: "files_read", arguments: "" } }),
      ...fragments.map((argumentsDelta) => toolEvent("tool-call-delta", 0, { function: { arguments: argumentsDelta } })),
      { type: "tool-call-end", index: 0 },
      END
    ]);

    expect(deltas(all)).toEqual(fragments.map((fragment) => expectedDelta(0, "call-1", "files.read", fragment)));
    const terminalIndex = all.findIndex((event) => event.kind === "model.stream.raw"
      && (event.raw as JsonObject | undefined)?.type === "message-end");
    expect(terminalIndex).toBeGreaterThan(all.lastIndexOf(deltas(all).at(-1)!));
    const finalCall = { id: "call-1", name: "files.read", arguments: { path: "docs/café.txt", nested: { enabled: true } } };
    expect(all.filter((event) => event.kind === "model.stream.tool_call").map((event) => event.toolCall)).toEqual([finalCall]);
    expect(all.at(-1)?.response).toMatchObject({
      content: "",
      toolCalls: [finalCall],
      usage: { inputTokens: 7, outputTokens: 4, totalTokens: 11 },
      raw: { provider: "cohere", api: "v2/chat", id: "message-1", finishReason: "TOOL_CALL" }
    });
  });

  it("keeps sparse interleaved indexes and collision-safe names, including arguments on tool-call-start", async () => {
    const all = await collect([
      toolEvent("tool-call-start", 5, { id: "call-five", function: { name: "files_read", arguments: '{"path":' } }),
      toolEvent("tool-call-start", 2, { id: "call-two", function: { name: "files_read_2", arguments: '{"path":' } }),
      toolEvent("tool-call-delta", 5, { function: { arguments: '"five.txt"}' } }),
      toolEvent("tool-call-delta", 2, { function: { arguments: '"two.txt"}' } }),
      { type: "tool-call-end", index: 5 },
      { type: "tool-call-end", index: 2 },
      END
    ]);

    expect(deltas(all)).toEqual([
      expectedDelta(5, "call-five", "files.read", '{"path":'),
      expectedDelta(2, "call-two", "files_read", '{"path":'),
      expectedDelta(5, "call-five", "files.read", '"five.txt"}'),
      expectedDelta(2, "call-two", "files_read", '"two.txt"}')
    ]);
    expect(all.at(-1)?.response?.toolCalls).toEqual([
      { id: "call-two", name: "files_read", arguments: { path: "two.txt" } },
      { id: "call-five", name: "files.read", arguments: { path: "five.txt" } }
    ]);
  });

  it("omits unknown identity and suppresses empty or non-string fragments without losing late identity", async () => {
    const all = await collect([
      toolEvent("tool-call-delta", 0, { function: { arguments: "{" } }),
      toolEvent("tool-call-delta", 0, { function: { arguments: "" } }),
      toolEvent("tool-call-delta", 0, { function: { arguments: 17 } }),
      toolEvent("tool-call-delta", 0, {}),
      toolEvent("tool-call-start", 0, { id: "late-call", function: { name: "files_read" } }),
      toolEvent("tool-call-delta", 0, { function: { arguments: "}" } }),
      END
    ]);

    expect(deltas(all)).toEqual([
      { kind: "model.stream.tool_call_delta", toolCallDelta: { index: 0, argumentsDelta: "{" }, metadata: { source: "cohere.tool_call_delta" } },
      expectedDelta(0, "late-call", "files.read", "}")
    ]);
    expect(all.at(-1)?.response?.toolCalls).toEqual([{ id: "late-call", name: "files.read", arguments: {} }]);
  });

  it("delivers a partial argument before rejecting a stream cut short of message-end", async () => {
    const all: ModelStreamEvent[] = [];
    const stream = provider([
      toolEvent("tool-call-start", 0, { id: "cut-call", function: { name: "files_read", arguments: "" } }),
      toolEvent("tool-call-delta", 0, { function: { arguments: '{"path":' } })
    ]).stream(request());
    const consume = async () => { for await (const event of stream) all.push(event); };
    await expect(consume()).rejects.toThrow(/message-end/);

    expect(deltas(all)).toEqual([expectedDelta(0, "cut-call", "files.read", '{"path":')]);
    expect(all.some((event) => event.kind === "model.stream.tool_call" || event.kind === "model.stream.completed")).toBe(false);
  });

  it("forwards fragments through the stream collector callback without duplicating the assembled tool call", async () => {
    const model = provider([
      toolEvent("tool-call-start", 0, { id: "collected-call", function: { name: "files_read", arguments: "" } }),
      toolEvent("tool-call-delta", 0, { function: { arguments: '{"path":' } }),
      toolEvent("tool-call-delta", 0, { function: { arguments: '"readme.txt"}' } }),
      END
    ]);
    const seen: ModelStreamEvent[] = [];
    const response = await collectModelStream(streamModelResponse(model, request()), {
      onEvent: (event) => { seen.push(event); }
    });

    expect(deltas(seen)).toEqual([
      expectedDelta(0, "collected-call", "files.read", '{"path":'),
      expectedDelta(0, "collected-call", "files.read", '"readme.txt"}')
    ]);
    expect(response.toolCalls).toEqual([{ id: "collected-call", name: "files.read", arguments: { path: "readme.txt" } }]);
    expect(seen.filter((event) => event.kind === "model.stream.tool_call")).toHaveLength(1);
  });
});
