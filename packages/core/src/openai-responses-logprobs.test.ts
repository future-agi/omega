import { describe, expect, it } from "vitest";
import { ChatCompletionsCompatibleProvider, StructuredResponsesProvider, type AgentSpec, type ModelRequest, type ModelResponse } from "./index.js";

// Responses include[] results: output_text logprobs into ModelResponse.logprobs, and typed, capped file_search results,
// web_search sources and code_interpreter outputs in metadata. Deterministic wire fixtures, no network.

const agent: AgentSpec = { id: "a", name: "a", instructions: "x", model: "responses", sandbox: { mode: "none" } };
const request: ModelRequest = { agent, messages: [{ role: "user", content: "hi" }], tools: [], modalities: ["text"] } as never;

const wireTokens = [
  { token: "Hel", logprob: -0.01, bytes: [72, 101, 108], top_logprobs: [{ token: "Hel", logprob: -0.01, bytes: [72, 101, 108] }, { token: "Hi", logprob: -4.6, bytes: [72, 105] }] },
  { token: "lo", logprob: -0.2, bytes: [108, 111], top_logprobs: [{ token: "lo", logprob: -0.2, bytes: [108, 111] }] }
];
const expectedLogprobs = [
  { token: "Hel", logprob: -0.01, topLogprobs: [{ token: "Hel", logprob: -0.01 }, { token: "Hi", logprob: -4.6 }] },
  { token: "lo", logprob: -0.2, topLogprobs: [{ token: "lo", logprob: -0.2 }] }
];

const longText = "t".repeat(800);
const longLogs = "é".repeat(3000); // 2 bytes each in UTF-8: 6000 bytes
const fileSearchCall = {
  type: "file_search_call", id: "fs_1", status: "completed", queries: ["fixture-query-text"],
  results: [
    { file_id: "file-a", filename: "guide.md", score: 0.91, text: longText, attributes: { secret: "fixture-attribute" } },
    { file_id: "file-b", filename: "faq.md", score: 0.5, text: "short" }
  ]
};
const webSearchCall = {
  type: "web_search_call", id: "ws_1", status: "completed",
  action: { type: "search", query: "fixture-search-query", sources: [{ type: "url", url: "https://example.com/a", title: "Example A" }, { type: "url", url: "https://example.com/b" }] }
};
const codeCall = {
  type: "code_interpreter_call", id: "ci_1", status: "completed", code: "print(1)", container_id: "cntr_1",
  outputs: [{ type: "logs", logs: longLogs }, { type: "image", url: "https://files.example.com/img.png", file_id: "cfile_1" }]
};
const message = (logprobs?: unknown) => ({
  type: "message", id: "msg_1", role: "assistant", status: "completed",
  content: [{ type: "output_text", text: "Hello", annotations: [], ...(logprobs !== undefined ? { logprobs } : {}) }]
});
const completed = (output: unknown[]) => ({ id: "resp_1", object: "response", status: "completed", model: "gpt-5-mini", output });

function provider(include: readonly string[] | undefined, body: unknown, extra: Record<string, unknown> = {}) {
  const sent: Record<string, unknown>[] = [];
  const built = new StructuredResponsesProvider({
    id: "openai:gpt-5-mini", model: "gpt-5-mini", baseUrl: "https://api.openai.com/v1", apiKey: "k",
    ...(include !== undefined ? { include } : {}), ...extra,
    fetch: async (_url: unknown, init?: RequestInit) => {
      sent.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return typeof body === "string" ? new Response(body, { headers: { "content-type": "text/event-stream" } }) : Response.json(body);
    }
  } as never);
  return { built, sent };
}

const sse = (events: unknown[]) => events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("") + "data: [DONE]\n\n";

async function streamed(built: StructuredResponsesProvider): Promise<ModelResponse> {
  let response: ModelResponse | undefined;
  for await (const event of built.stream(request)) if (event.kind === "model.stream.completed") response = event.response;
  if (response === undefined) throw new Error("no completed event");
  return response;
}

const ALL = ["message.output_text.logprobs", "file_search_call.results", "web_search_call.action.sources", "code_interpreter_call.outputs"];

describe("Responses logprobs", () => {
  it("fills ModelResponse.logprobs from output_text logprobs, in the Chat Completions shape", async () => {
    const { built } = provider(["message.output_text.logprobs"], completed([message(wireTokens)]));
    const response = await built.generate(request);
    expect(response.logprobs).toEqual(expectedLogprobs);
    const chat = new ChatCompletionsCompatibleProvider({
      id: "openai:gpt-4o-mini", model: "gpt-4o-mini", baseUrl: "https://api.openai.com/v1", apiKey: "k",
      fetch: async () => Response.json({ choices: [{ message: { content: "Hello" }, finish_reason: "stop", logprobs: { content: wireTokens } }] })
    });
    expect((await chat.generate({ ...request, logprobs: true } as ModelRequest)).logprobs).toEqual(response.logprobs);
  });

  it("joins the logprobs of several output_text parts in order", async () => {
    const two = { ...message(), content: [{ type: "output_text", text: "Hel", logprobs: [wireTokens[0]] }, { type: "output_text", text: "lo", logprobs: [wireTokens[1]] }] };
    const { built } = provider(["message.output_text.logprobs"], completed([two]));
    expect((await built.generate(request)).logprobs).toEqual(expectedLogprobs);
  });

  it("puts the logprobs on the stream's completed response when only the deltas carry them", async () => {
    const body = sse([
      { type: "response.created", response: { id: "resp_1", status: "in_progress", model: "gpt-5-mini" } },
      { type: "response.output_text.delta", item_id: "msg_1", output_index: 0, content_index: 0, delta: "Hel", logprobs: [wireTokens[0]] },
      { type: "response.output_text.delta", item_id: "msg_1", output_index: 0, content_index: 0, delta: "lo", logprobs: [wireTokens[1]] },
      { type: "response.output_item.done", output_index: 0, item: message() },
      { type: "response.completed", response: completed([message()]) }
    ]);
    const { built } = provider(["message.output_text.logprobs"], body);
    const response = await streamed(built);
    expect(response.content).toBe("Hello");
    expect(response.logprobs).toEqual(expectedLogprobs);
  });

  it("uses the delta logprobs when the completed output carries an empty list", async () => {
    const body = sse([
      { type: "response.output_text.delta", item_id: "msg_1", output_index: 0, content_index: 0, delta: "Hel", logprobs: [wireTokens[0]] },
      { type: "response.output_text.delta", item_id: "msg_1", output_index: 0, content_index: 0, delta: "lo", logprobs: [wireTokens[1]] },
      { type: "response.completed", response: completed([message([])]) }
    ]);
    const { built } = provider(["message.output_text.logprobs"], body);
    expect((await streamed(built)).logprobs).toEqual(expectedLogprobs);
  });

  it("carries logprobs and include metadata through generate with requireStream", async () => {
    const output = [fileSearchCall, webSearchCall, codeCall, message(wireTokens)];
    const { built } = provider(ALL, sse([{ type: "response.completed", response: completed(output) }]), { requireStream: true });
    const response = await built.generate(request);
    const direct = await provider(ALL, completed(output)).built.generate(request);
    expect(response.logprobs).toEqual(expectedLogprobs);
    for (const key of ["fileSearchResults", "webSearchSources", "codeInterpreterOutputs"]) expect(response.metadata?.[key]).toEqual(direct.metadata?.[key]);
  });

  it("reads the logprobs of the completed response in a stream", async () => {
    const body = sse([
      { type: "response.output_text.delta", item_id: "msg_1", output_index: 0, content_index: 0, delta: "Hello" },
      { type: "response.completed", response: completed([message(wireTokens)]) }
    ]);
    const { built } = provider(["message.output_text.logprobs"], body);
    expect((await streamed(built)).logprobs).toEqual(expectedLogprobs);
  });

  it("returns no logprobs and no include metadata when include asks for none", async () => {
    const output = [fileSearchCall, webSearchCall, codeCall, message(wireTokens)];
    for (const include of [undefined, ["reasoning.encrypted_content"]]) {
      const { built } = provider(include, completed(output));
      const response = await built.generate(request);
      expect(Object.hasOwn(response, "logprobs")).toBe(false);
      for (const key of ["fileSearchResults", "webSearchSources", "codeInterpreterOutputs"]) expect(Object.hasOwn(response.metadata ?? {}, key)).toBe(false);
      const stream = provider(include, sse([{ type: "response.completed", response: completed(output) }]));
      const fromStream = await streamed(stream.built);
      expect(Object.hasOwn(fromStream, "logprobs")).toBe(false);
      for (const key of ["fileSearchResults", "webSearchSources", "codeInterpreterOutputs"]) expect(Object.hasOwn(fromStream.metadata ?? {}, key)).toBe(false);
    }
  });

  it("ignores logprob entries that are not own, finite token entries", async () => {
    const polluted = [{ token: "ok", logprob: -1 }, { token: "bad", logprob: Number.NaN }, null, { token: 3, logprob: -1 }];
    const { built } = provider(["message.output_text.logprobs"], completed([message(polluted)]));
    expect((await built.generate(request)).logprobs).toEqual([{ token: "ok", logprob: -1 }]);
  });
});

describe("Responses include[] results in metadata", () => {
  it("reports file_search results as { fileId, filename, score, textPreview } with a 500-character preview", async () => {
    const { built } = provider(["file_search_call.results"], completed([fileSearchCall, message()]));
    const response = await built.generate(request);
    expect(response.metadata?.fileSearchResults).toEqual([
      { fileId: "file-a", filename: "guide.md", score: 0.91, textPreview: "t".repeat(500) },
      { fileId: "file-b", filename: "faq.md", score: 0.5, textPreview: "short" }
    ]);
    expect(JSON.stringify(response.metadata?.fileSearchResults)).not.toContain("fixture-attribute");
    expect(JSON.stringify(response.metadata?.fileSearchResults)).not.toContain("fixture-query-text");
  });

  it("reports web_search sources as { url, title }", async () => {
    const { built } = provider(["web_search_call.action.sources"], completed([webSearchCall, message()]));
    const response = await built.generate(request);
    expect(response.metadata?.webSearchSources).toEqual([{ url: "https://example.com/a", title: "Example A" }, { url: "https://example.com/b", title: "" }]);
    expect(JSON.stringify(response.metadata?.webSearchSources)).not.toContain("fixture-search-query");
  });

  it("reports code_interpreter outputs as logs previews of at most 2 KiB and image file ids", async () => {
    const { built } = provider(["code_interpreter_call.outputs"], completed([codeCall, message()]));
    const outputs = (await built.generate(request)).metadata?.codeInterpreterOutputs as { type: string; logsPreview?: string; fileId?: string }[];
    expect(outputs).toHaveLength(2);
    expect(outputs[0]?.type).toBe("logs");
    expect(new TextEncoder().encode(outputs[0]!.logsPreview!).length).toBeLessThanOrEqual(2048);
    expect(outputs[0]!.logsPreview!.length).toBe(1024);
    expect(longLogs.startsWith(outputs[0]!.logsPreview!)).toBe(true);
    expect(outputs[1]).toEqual({ type: "image", fileId: "cfile_1" });
    expect(JSON.stringify(outputs)).not.toContain("print(1)");
  });

  it("reports each result only when its include value was requested and the response carries it", async () => {
    const output = [fileSearchCall, webSearchCall, codeCall, message(wireTokens)];
    const only = provider(["web_search_call.action.sources"], completed(output));
    const response = await only.built.generate(request);
    expect(response.metadata?.webSearchSources).toBeDefined();
    expect(Object.hasOwn(response.metadata ?? {}, "fileSearchResults")).toBe(false);
    expect(Object.hasOwn(response.metadata ?? {}, "codeInterpreterOutputs")).toBe(false);
    expect(Object.hasOwn(response, "logprobs")).toBe(false);
    const absent = provider(ALL, completed([message()]));
    const bare = await absent.built.generate(request);
    expect(Object.hasOwn(bare, "logprobs")).toBe(false);
    for (const key of ["fileSearchResults", "webSearchSources", "codeInterpreterOutputs"]) expect(Object.hasOwn(bare.metadata ?? {}, key)).toBe(false);
  });

  it("reports the same results on the stream's completed response, and keeps the raw items", async () => {
    const output = [fileSearchCall, webSearchCall, codeCall, message(wireTokens)];
    const { built } = provider(ALL, sse([{ type: "response.completed", response: completed(output) }]));
    const response = await streamed(built);
    const generated = await provider(ALL, completed(output)).built.generate(request);
    expect(response.logprobs).toEqual(expectedLogprobs);
    for (const key of ["fileSearchResults", "webSearchSources", "codeInterpreterOutputs"]) expect(response.metadata?.[key]).toEqual(generated.metadata?.[key]);
    expect((generated.raw as { output: unknown }).output).toEqual(output);
  });

  it("keeps the built-in tool counts beside the new fields", async () => {
    const { built } = provider(ALL, completed([fileSearchCall, webSearchCall, codeCall, message()]));
    const response = await built.generate(request);
    expect(response.metadata?.openaiHostedTools).toMatchObject({ fileSearch: { calls: 1 }, codeInterpreter: { calls: 1 }, webSearch: { calls: 1 } });
  });
});

describe("pins", () => {
  it("keeps Chat Completions logprobs as they are", async () => {
    const chat = new ChatCompletionsCompatibleProvider({
      id: "openai:gpt-4o-mini", model: "gpt-4o-mini", baseUrl: "https://api.openai.com/v1", apiKey: "k",
      fetch: async () => Response.json({ choices: [{ message: { content: "Hello" }, finish_reason: "stop", logprobs: { content: wireTokens } }] })
    });
    expect((await chat.generate({ ...request, logprobs: true } as ModelRequest)).logprobs).toEqual(expectedLogprobs);
  });

  it("leaves encrypted reasoning replay byte-identical with include results requested", async () => {
    const reasoning = { type: "reasoning", id: "rs_1", summary: [], encrypted_content: "ENC-opaque-123" };
    const call = { type: "function_call", id: "fc_1", call_id: "call_1", name: "lookup", arguments: "{}" };
    const tools = [{ name: "lookup", description: "d", inputSchema: { type: "object" } }];
    const run = async (include: readonly string[] | undefined) => {
      const { built, sent } = provider(include, completed([reasoning, call]), { store: false, reasoningEffort: "low" });
      const first = await built.generate({ ...request, tools } as never);
      await built.generate({
        ...request, tools,
        messages: [...request.messages, { role: "assistant", content: "", toolCalls: first.toolCalls }, { role: "tool", toolCallId: "call_1", name: "lookup", content: "r" }]
      } as never);
      return { toolCalls: first.toolCalls, replay: JSON.stringify((sent[1] as { input: unknown }).input) };
    };
    const plain = await run(undefined), asked = await run(ALL);
    expect(asked.toolCalls).toEqual(plain.toolCalls);
    expect(asked.replay).toBe(plain.replay);
    expect(asked.replay).toContain("ENC-opaque-123");
  });
});
