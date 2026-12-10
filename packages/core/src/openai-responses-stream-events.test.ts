import { describe, expect, it } from "vitest";
import {
  ModelProviderHttpError,
  StructuredResponsesProvider,
  type AgentSpec,
  type ModelStreamEvent
} from "./index.js";

const agent: AgentSpec = { id: "a", name: "a", instructions: "x", model: "responses" };

function sse(chunks: readonly object[]): string {
  return `${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`;
}

function provider(chunks: readonly object[]): StructuredResponsesProvider {
  return new StructuredResponsesProvider({
    id: "responses",
    model: "structured-response-test",
    baseUrl: "https://example.test/v1",
    fetch: async () => new Response(sse(chunks), { status: 200, headers: { "content-type": "text/event-stream" } })
  });
}

async function run(chunks: readonly object[]): Promise<{ events: ModelStreamEvent[]; error?: unknown }> {
  const events: ModelStreamEvent[] = [];
  try {
    for await (const event of provider(chunks).stream({ agent, messages: [{ role: "user", content: "hi" }], tools: [], modalities: ["text"] })) {
      events.push(event);
    }
    return { events };
  } catch (error) {
    return { events, error };
  }
}

const done = { type: "response.completed", response: { id: "r", status: "completed" } };
const text = (delta: string) => ({ type: "response.output_text.delta", output_index: 0, content_index: 0, delta });

function completedContent(events: readonly ModelStreamEvent[]): string | undefined {
  const last = events.find((event) => event.kind === "model.stream.completed");
  return last?.kind === "model.stream.completed" ? last.response.content : undefined;
}

function completedRaw(events: readonly ModelStreamEvent[]): Record<string, unknown> {
  const last = events.find((event) => event.kind === "model.stream.completed");
  return (last?.kind === "model.stream.completed" ? last.response.raw : undefined) as Record<string, unknown>;
}

describe("Responses stream `error` event", () => {
  for (const [code, status] of [
    ["rate_limit_exceeded", 429],
    ["server_error", 500],
    ["invalid_api_key", 401],
    ["context_length_exceeded", 400],
    ["a_code_nobody_documented", 500]
  ] as const) {
    it(`fails the stream with a typed ${status} error for code ${code}`, async () => {
      const out = await run([text("partial"), { type: "error", code, message: "provider said no", param: "secret-param-value", sequence_number: 3 }, done]);
      expect(out.error).toBeInstanceOf(ModelProviderHttpError);
      expect((out.error as ModelProviderHttpError).status).toBe(status);
      expect((out.error as Error).message).toContain(code);
      expect((out.error as Error).message).not.toContain("secret-param-value");
      expect(out.events.at(-1)).toMatchObject({ kind: "model.stream.failed", metadata: { source: "error", code } });
    });
  }

  it("keeps a message-only error event a failure with the provider's text", async () => {
    const out = await run([{ type: "error", message: "upstream stream error" }, done]);
    expect((out.error as Error).message).toContain("upstream stream error");
    expect(out.events.some((event) => event.kind === "model.stream.completed")).toBe(false);
  });

  it("does not treat a code with unsafe characters as a name", async () => {
    const out = await run([{ type: "error", code: "bad code\nwith newline sk-live-123", message: "m" }, done]);
    expect((out.error as ModelProviderHttpError).status).toBe(500);
    expect((out.error as Error).message).not.toContain("sk-live-123");
  });
});

describe("Responses stream hosted tool call events", () => {
  const hosted = [
    { type: "response.output_item.added", output_index: 0, item: { type: "web_search_call", id: "ws_1", status: "in_progress" } },
    { type: "response.web_search_call.in_progress", output_index: 0, item_id: "ws_1" },
    { type: "response.web_search_call.searching", output_index: 0, item_id: "ws_1" },
    { type: "response.web_search_call.completed", output_index: 0, item_id: "ws_1" },
    { type: "response.file_search_call.in_progress", output_index: 1, item_id: "fs_1" },
    { type: "response.file_search_call.searching", output_index: 1, item_id: "fs_1" },
    { type: "response.file_search_call.completed", output_index: 1, item_id: "fs_1" },
    { type: "response.code_interpreter_call.in_progress", output_index: 2, item_id: "ci_1" },
    { type: "response.code_interpreter_call_code.delta", output_index: 2, item_id: "ci_1", delta: "print('LEAK-CODE')" },
    { type: "response.code_interpreter_call_code.done", output_index: 2, item_id: "ci_1", code: "print('LEAK-CODE')" },
    { type: "response.code_interpreter_call.interpreting", output_index: 2, item_id: "ci_1" },
    { type: "response.code_interpreter_call.completed", output_index: 2, item_id: "ci_1" }
  ];

  it("keeps the answer text clean and reports each call's last status in the raw summary", async () => {
    const out = await run([...hosted, text("The "), text("answer."), done]);
    expect(out.error).toBeUndefined();
    expect(completedContent(out.events)).toBe("The answer.");
    expect(completedRaw(out.events).providerToolCalls).toEqual([
      { type: "web_search_call", id: "ws_1", status: "completed" },
      { type: "file_search_call", id: "fs_1", status: "completed" },
      { type: "code_interpreter_call", id: "ci_1", status: "completed" }
    ]);
    expect(JSON.stringify(completedRaw(out.events).providerToolCalls)).not.toContain("LEAK-CODE");
  });

  it("omits the field when no hosted tool ran", async () => {
    const out = await run([text("plain"), done]);
    expect(completedRaw(out.events)).not.toHaveProperty("providerToolCalls");
  });

  it("ignores an image generation partial image and never puts it in the answer", async () => {
    const out = await run([
      { type: "response.image_generation_call.in_progress", output_index: 0, item_id: "ig_1" },
      { type: "response.image_generation_call.generating", output_index: 0, item_id: "ig_1" },
      { type: "response.image_generation_call.partial_image", output_index: 0, item_id: "ig_1", partial_image_index: 0, partial_image_b64: "BASE64LEAK" },
      text("done"),
      done
    ]);
    expect(out.error).toBeUndefined();
    expect(completedContent(out.events)).toBe("done");
    expect(JSON.stringify(completedRaw(out.events))).not.toContain("BASE64LEAK");
  });
});

describe("Responses stream events the parser does not read", () => {
  it("never puts custom tool input, reasoning summary text or an unknown event in the answer or the tool calls", async () => {
    const out = await run([
      { type: "response.reasoning_summary_part.added", output_index: 0, item_id: "rs_1", summary_index: 0 },
      { type: "response.reasoning_summary_text.delta", output_index: 0, item_id: "rs_1", summary_index: 0, delta: "THINK-LEAK" },
      { type: "response.reasoning_summary_text.done", output_index: 0, item_id: "rs_1", summary_index: 0, text: "THINK-LEAK" },
      { type: "response.custom_tool_call_input.delta", output_index: 1, item_id: "ct_1", delta: "CUSTOM-LEAK" },
      { type: "response.custom_tool_call_input.done", output_index: 1, item_id: "ct_1", input: "CUSTOM-LEAK" },
      { type: "response.some_future_event.delta", delta: "FUTURE-LEAK" },
      { type: "response.output_text.annotation.added", annotation: { type: "url_citation" } },
      text("visible"),
      done
    ]);
    expect(out.error).toBeUndefined();
    expect(completedContent(out.events)).toBe("visible");
    const completed = out.events.find((event) => event.kind === "model.stream.completed");
    expect(completed?.kind === "model.stream.completed" ? completed.response.toolCalls : undefined).toBeUndefined();
    expect(out.events.filter((event) => event.kind === "model.stream.delta").map((event) => (event as { content?: string }).content)).toEqual(["visible"]);
  });
});
