import { describe, expect, it } from "vitest";
import { ChatCompletionsCompatibleProvider } from "./models.js";

function sseStream(chunks: readonly string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(`data: ${chunk}\n\n`));
      }
      controller.enqueue(encoder.encode("data: [DONE]\n\n"));
      controller.close();
    }
  });
}

describe("ChatCompletionsCompatibleProvider streamed tool-call names", () => {
  it("preserves the first delta's name and id when subsequent argument deltas send empty strings", async () => {
    const body = sseStream([
      JSON.stringify({
        id: "chatcmpl_1",
        model: "test-model",
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [{ index: 0, id: "call_abc", type: "function", function: { name: "read_file", arguments: "{\"path\":" } }]
            }
          }
        ]
      }),
      JSON.stringify({
        id: "chatcmpl_1",
        model: "test-model",
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [{ index: 0, id: "", type: "function", function: { name: "", arguments: "\"src/retry.mjs\"}" } }]
            },
            finish_reason: "tool_calls"
          }
        ]
      })
    ]);

    const provider = new ChatCompletionsCompatibleProvider({
      id: "relay-test",
      model: "test-model",
      baseUrl: "http://127.0.0.1:9/v1",
      apiKey: "test-key",
      fetch: async () => new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } })
    });

    const events = [];
    for await (const ev of provider.stream({
      model: "test-model",
      messages: [{ role: "user", content: "read the file" }],
      tools: [{ name: "read_file", description: "read", inputSchema: { type: "object", properties: { path: { type: "string" } } } }]
    })) {
      events.push(ev);
    }

    const toolCallEvent = events.find((ev) => ev.kind === "model.stream.tool_call");
    expect(toolCallEvent?.toolCall).toMatchObject({
      id: "call_abc",
      name: "read_file",
      arguments: { path: "src/retry.mjs" }
    });
  });

  it("throws a masked error naming only the numeric index when a streamed tool call never receives a name", async () => {
    const body = sseStream([
      JSON.stringify({
        id: "chatcmpl_2",
        model: "test-model",
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [{ index: 0, id: "secret-provider-call-id-xyz", type: "function", function: { name: "", arguments: "{}" } }]
            },
            finish_reason: "tool_calls"
          }
        ]
      })
    ]);

    const provider = new ChatCompletionsCompatibleProvider({
      id: "relay-test",
      model: "test-model",
      baseUrl: "http://127.0.0.1:9/v1",
      apiKey: "test-key",
      fetch: async () => new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } })
    });

    const run = async () => {
      for await (const _ev of provider.stream({
        model: "test-model",
        messages: [{ role: "user", content: "hi" }]
      })) {
        // consume
      }
    };

    await expect(run()).rejects.toThrow(/no function name, at index 0/);
    await expect(run()).rejects.not.toThrow(/secret-provider-call-id-xyz/);
  });
});
