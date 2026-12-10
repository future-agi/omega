import { describe, expect, it } from "vitest";

import { createBedrockConverseFake, type FakeEvent, type FakeReply } from "../test/bedrock-converse-fake.js";
import { createBedrockProvider } from "./bedrock-provider.js";
import { CohereChatProvider } from "./cohere-chat.js";
import {
  AnthropicMessagesProvider,
  ChatCompletionsCompatibleProvider,
  ProviderRegistry,
  StructuredResponsesProvider
} from "./models.js";
import { OllamaChatProvider } from "./ollama-chat.js";
import { OmegaRuntime } from "./runtime.js";
import { defineTool, ToolRegistry } from "./tools.js";
import { InMemoryTraceSink } from "./tracing.js";
import type { ModelDecline, ModelProvider, RunOutput } from "./types.js";
import { createVertexGeminiStreamingProvider } from "./vertex-gemini-stream.js";

/**
 * Each built-in adapter that maps a provider's stop to a decline, or can hand the runtime a tool call at an
 * output-limit stop, driven through a real `OmegaRuntime` on the adapter's own wire format. Every reply is a
 * scripted fixture served by a `fetch` double: nothing leaves the process and no model is called.
 *
 * Before this change the tool in every first reply below RAN: on a declined turn because the runtime read
 * `decline` only on a turn with no tool calls, and on a cut turn because nothing read the stop at all (a
 * call whose arguments were cut before any argument text arrived reaches the runtime as `{}`).
 */

const DECLINED = "not run: the provider declined this turn";
const cutAt = (reason: string) =>
  `not run: the provider stopped this turn at its output limit (${reason}), so its tool calls may be cut short; ` +
  "send them again, fewer or smaller";

/** A `fetch` double that answers each request with the next scripted body. */
function scriptedFetch(replies: readonly (() => Response)[]): { fetch: typeof fetch; urls: string[] } {
  const queue = [...replies];
  const urls: string[] = [];
  const fake = (async (input: string | URL | Request) => {
    urls.push(String(input instanceof Request ? input.url : input));
    const reply = queue.shift();
    if (reply === undefined) throw new Error("scripted fetch: no reply left");
    return reply();
  }) as typeof fetch;
  return { fetch: fake, urls };
}

const json = (body: unknown) => () => Response.json(body);
const sse = (events: readonly unknown[], done = false) => () =>
  new Response(
    events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("") + (done ? "data: [DONE]\n\n" : ""),
    { status: 200, headers: { "content-type": "text/event-stream" } }
  );
const ndjson = (lines: readonly unknown[]) => () =>
  new Response(lines.map((line) => `${JSON.stringify(line)}\n`).join(""), {
    status: 200,
    headers: { "content-type": "application/x-ndjson" }
  });

interface Ran {
  readonly result: RunOutput;
  readonly executed: string[];
  readonly calls: number;
  readonly trace: InMemoryTraceSink;
}

/** Runs one agent with a `write_note` tool through the provider, streamed or not. */
async function runThrough(
  build: (fetch: typeof fetch) => ModelProvider,
  replies: readonly (() => Response)[],
  streaming: "auto" | "off"
): Promise<Ran> {
  const wire = scriptedFetch(replies);
  const provider = build(wire.fetch);
  const executed: string[] = [];
  const trace = new InMemoryTraceSink();
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(provider),
    tools: new ToolRegistry().register(defineTool({
      name: "write_note",
      description: "Write a note.",
      inputSchema: { type: "object", properties: { text: { type: "string" } } },
      execute: (input) => {
        executed.push(String(input.text));
        return { written: true };
      }
    })),
    trace,
    streaming,
    maxTurns: 4
  });
  const result = await runtime.run(
    {
      id: "adapter-agent",
      name: "Adapter agent",
      instructions: "Write the note.",
      model: provider.id,
      tools: ["write_note"],
      sandbox: { mode: "none" }
    },
    { input: "Write a note that says hi.", sessionId: `adapter-${provider.id}-${streaming}` }
  );
  return { result, executed, calls: wire.urls.length, trace };
}

function expectDeclined(ran: Ran, decline: ModelDecline, callId: string): void {
  expect(ran.executed).toEqual([]);
  expect(ran.calls).toBe(1);
  expect(ran.result.decline).toEqual(decline);
  expect(ran.result.toolResults).toEqual([
    {
      id: callId,
      name: "write_note",
      ok: false,
      content: null,
      error: DECLINED,
      metadata: { runtimeNotRun: "provider_declined", providerReason: decline.providerReason }
    }
  ]);
  expect(ran.trace.events.some((event) => event.kind === "tool.started")).toBe(false);
  expect(ran.trace.events.find((event) => event.kind === "model.responded")?.data.decline).toMatchObject({
    kind: decline.kind,
    providerReason: decline.providerReason
  });
}

function expectCut(ran: Ran, reason: string, callId: string): void {
  expect(ran.executed).toEqual([]);
  expect(ran.calls).toBe(2);
  expect(ran.result.decline).toBeUndefined();
  expect(ran.result.content).toBe("Done.");
  expect(ran.result.toolResults).toHaveLength(1);
  expect(ran.result.toolResults[0]).toMatchObject({
    id: callId,
    name: "write_note",
    ok: false,
    content: null,
    error: cutAt(reason),
    metadata: { runtimeNotRun: "output_limit_stop", providerStopReason: reason }
  });
}

// ── Chat Completions (OpenAI-compatible: also Azure, watsonx, SAP AI Core, OpenRouter, Groq, ...) ──

const chat = (fetch: typeof fetch) =>
  new ChatCompletionsCompatibleProvider({ id: "chat", model: "m", baseUrl: "http://chat.test/v1", apiKey: "k", fetch });
const chatAnswer = { choices: [{ index: 0, message: { role: "assistant", content: "Done." }, finish_reason: "stop" }] };
const chatAnswerStream = sse([{ choices: [{ index: 0, delta: { content: "Done." }, finish_reason: "stop" }] }], true);
const chatToolCall = (args: string) => ({ index: 0, id: "call_1", type: "function", function: { name: "write_note", arguments: args } });
const chatBody = (finish: string) => ({
  choices: [{ index: 0, message: { role: "assistant", content: null, tool_calls: [chatToolCall('{"text":"hi"}')] }, finish_reason: finish }]
});
const chatStream = (args: string, finish: string) =>
  sse([
    { choices: [{ index: 0, delta: { tool_calls: [chatToolCall(args)] } }] },
    { choices: [{ index: 0, delta: {}, finish_reason: finish }] }
  ], true);

describe("Chat Completions: finish_reason content_filter beside a tool call, and length", () => {
  const filtered = { kind: "content_blocked", providerReason: "content_filter" } as const;

  it("stream: content_filter is a decline; the tool does not run", async () => {
    expectDeclined(await runThrough(chat, [chatStream('{"text":"hi"}', "content_filter")], "auto"), filtered, "call_1");
  });

  it("generate: content_filter is a decline; the tool does not run", async () => {
    expectDeclined(await runThrough(chat, [json(chatBody("content_filter"))], "off"), filtered, "call_1");
  });

  it("stream: a call cut at length before any argument text does not run", async () => {
    expectCut(await runThrough(chat, [chatStream("", "length"), chatAnswerStream], "auto"), "length", "call_1");
  });

  it("generate: a call at finish_reason length does not run (read from choices[].finish_reason)", async () => {
    expectCut(await runThrough(chat, [json(chatBody("length")), json(chatAnswer)], "off"), "length", "call_1");
  });

  it("control: finish_reason tool_calls runs the tool", async () => {
    const ran = await runThrough(chat, [json(chatBody("tool_calls")), json(chatAnswer)], "off");
    expect(ran.executed).toEqual(["hi"]);
    expect(ran.result.toolResults[0]).toMatchObject({ ok: true });
  });
});

// ── OpenAI Responses ─────────────────────────────────────────────────────────

const responses = (fetch: typeof fetch) =>
  new StructuredResponsesProvider({ id: "responses", model: "m", baseUrl: "http://responses.test/v1", apiKey: "k", fetch });
const functionCall = (args: string) => ({ type: "function_call", id: "fc_1", call_id: "call_r", name: "write_note", arguments: args });
const refusalMessage = { type: "message", id: "msg_1", role: "assistant", content: [{ type: "refusal", refusal: "I can't help with that." }] };
const responsesAnswer = { id: "r2", status: "completed", output_text: "Done.", output: [] };
const responsesAnswerStream = sse([
  { type: "response.output_text.delta", delta: "Done." },
  { type: "response.completed", response: { id: "r2", status: "completed" } }
]);

describe("Responses: a refusal part or a content_filter stop beside a function call, and max_output_tokens", () => {
  const refused = { kind: "classifier_refusal", providerReason: "refusal", explanation: "I can't help with that." } as const;

  it("generate: a refusal part is a decline; the function call does not run", async () => {
    const body = { id: "r1", status: "completed", output: [refusalMessage, functionCall('{"text":"hi"}')] };
    expectDeclined(await runThrough(responses, [json(body)], "off"), refused, "call_r");
  });

  it("stream: a refusal part is a decline; the function call does not run", async () => {
    const stream = sse([
      { type: "response.output_item.done", item: refusalMessage },
      { type: "response.output_item.done", item: functionCall('{"text":"hi"}') },
      { type: "response.completed", response: { id: "r1", status: "completed" } }
    ]);
    expectDeclined(await runThrough(responses, [stream], "auto"), refused, "call_r");
  });

  it("generate: status incomplete for content_filter is a decline; the function call does not run", async () => {
    const body = {
      id: "r1",
      status: "incomplete",
      incomplete_details: { reason: "content_filter" },
      output: [functionCall('{"text":"hi"}')]
    };
    expectDeclined(
      await runThrough(responses, [json(body)], "off"),
      { kind: "content_blocked", providerReason: "content_filter" },
      "call_r"
    );
  });

  it("generate: a function call at incomplete max_output_tokens does not run", async () => {
    const body = {
      id: "r1",
      status: "incomplete",
      incomplete_details: { reason: "max_output_tokens" },
      output: [functionCall('{"text":"hi"}')]
    };
    expectCut(await runThrough(responses, [json(body), json(responsesAnswer)], "off"), "max_output_tokens", "call_r");
  });

  it("stream: a function call cut by response.incomplete max_output_tokens does not run", async () => {
    const stream = sse([
      { type: "response.output_item.added", item: functionCall("") },
      {
        type: "response.incomplete",
        response: { id: "r1", status: "incomplete", incomplete_details: { reason: "max_output_tokens" } }
      }
    ]);
    expectCut(await runThrough(responses, [stream, responsesAnswerStream], "auto"), "max_output_tokens", "call_r");
  });
});

// ── Anthropic Messages (also Claude on Vertex AI) ────────────────────────────

const anthropic = (fetch: typeof fetch) =>
  new AnthropicMessagesProvider({ id: "anthropic", model: "claude-test", authMode: "apiKey", token: () => "k", baseUrl: "http://anthropic.test", fetch });
const toolUse = (input: Record<string, unknown>) => ({ type: "tool_use", id: "toolu_1", name: "write_note", input });
const anthropicBody = (stop: string, extra: Record<string, unknown> = {}) => ({
  id: "msg_1",
  type: "message",
  role: "assistant",
  content: [{ type: "text", text: "Writing." }, toolUse({ text: "hi" })],
  stop_reason: stop,
  usage: { input_tokens: 10, output_tokens: 5 },
  ...extra
});
const anthropicAnswer = {
  id: "msg_2",
  type: "message",
  role: "assistant",
  content: [{ type: "text", text: "Done." }],
  stop_reason: "end_turn",
  usage: { input_tokens: 10, output_tokens: 1 }
};
const anthropicStream = (inputDeltas: readonly string[], stop: string) =>
  sse([
    { type: "message_start", message: { id: "msg_1", model: "claude-test", usage: { input_tokens: 10 } } },
    { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_1", name: "write_note", input: {} } },
    ...inputDeltas.map((partial) => ({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: partial } })),
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: stop }, usage: { output_tokens: 5 } },
    { type: "message_stop" }
  ]);
const anthropicAnswerStream = sse([
  { type: "message_start", message: { id: "msg_2", model: "claude-test", usage: { input_tokens: 10 } } },
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Done." } },
  { type: "content_block_stop", index: 0 },
  { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
  { type: "message_stop" }
]);

describe("Anthropic: stop_reason refusal beside tool_use, and max_tokens", () => {
  it("generate: refusal is a decline; the tool_use does not run", async () => {
    const body = anthropicBody("refusal", { stop_details: { type: "refusal", category: "cyber", explanation: "Declined." } });
    expectDeclined(
      await runThrough(anthropic, [json(body)], "off"),
      { kind: "classifier_refusal", providerReason: "refusal", category: "cyber", explanation: "Declined." },
      "toolu_1"
    );
  });

  it("stream: refusal is a decline; the tool_use does not run", async () => {
    expectDeclined(
      await runThrough(anthropic, [anthropicStream(['{"text":"hi"}'], "refusal")], "auto"),
      { kind: "classifier_refusal", providerReason: "refusal" },
      "toolu_1"
    );
  });

  it("generate: a tool_use at max_tokens does not run (read from stop_reason)", async () => {
    expectCut(await runThrough(anthropic, [json(anthropicBody("max_tokens")), json(anthropicAnswer)], "off"), "max_tokens", "toolu_1");
  });

  it("stream: a tool_use cut at max_tokens before any input does not run", async () => {
    expectCut(await runThrough(anthropic, [anthropicStream([], "max_tokens"), anthropicAnswerStream], "auto"), "max_tokens", "toolu_1");
  });
});

// ── Gemini on Vertex AI (native) ─────────────────────────────────────────────

const gemini = (fetch: typeof fetch) =>
  createVertexGeminiStreamingProvider({
    // No key: `tokenSource` supplies the bearer, so the service account's key field is never read.
    serviceAccount: { client_email: "svc@proj.iam.gserviceaccount.com", private_key: ["unused", "with", "tokenSource"].join("-"), token_uri: "https://oauth2.test/token" },
    project: "p",
    location: "global",
    model: "gemini-test",
    tokenSource: async () => "tok",
    fetch
  });
const geminiChunk = (finishReason: string) => ({
  candidates: [{ content: { role: "model", parts: [{ functionCall: { name: "write_note", args: { text: "hi" } } }] }, finishReason }],
  usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 3, totalTokenCount: 8 }
});
const geminiAnswer = {
  candidates: [{ content: { role: "model", parts: [{ text: "Done." }] }, finishReason: "STOP" }],
  usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 1, totalTokenCount: 6 }
};

describe("Gemini on Vertex AI: SAFETY beside a functionCall, and MAX_TOKENS", () => {
  it("stream: SAFETY is a decline; the functionCall does not run", async () => {
    const ran = await runThrough(gemini, [sse([geminiChunk("SAFETY")])], "auto");
    expectDeclined(ran, { kind: "content_blocked", providerReason: "SAFETY" }, ran.result.toolResults[0]!.id);
  });

  it("generate: SAFETY is a decline; the functionCall does not run", async () => {
    const ran = await runThrough(gemini, [json(geminiChunk("SAFETY"))], "off");
    expectDeclined(ran, { kind: "content_blocked", providerReason: "SAFETY" }, ran.result.toolResults[0]!.id);
  });

  it("stream: a functionCall at MAX_TOKENS does not run", async () => {
    const ran = await runThrough(gemini, [sse([geminiChunk("MAX_TOKENS")]), sse([geminiAnswer])], "auto");
    expectCut(ran, "MAX_TOKENS", ran.result.toolResults[0]!.id);
  });

  it("generate: a functionCall at MAX_TOKENS does not run (read from candidates[].finishReason)", async () => {
    const ran = await runThrough(gemini, [json(geminiChunk("MAX_TOKENS")), json(geminiAnswer)], "off");
    expectCut(ran, "MAX_TOKENS", ran.result.toolResults[0]!.id);
  });
});

// ── Amazon Bedrock Converse ──────────────────────────────────────────────────

// A fixture bearer token built from parts, so no secret-shaped literal sits in the file.
const BEDROCK_TOKEN = ["bedrock", "fixture", "bearer"].join("-");

/** Runs the agent on Bedrock against the recording Converse fake, which checks the bearer token. */
async function runBedrock(replies: readonly FakeReply[], streaming: "auto" | "off"): Promise<Ran> {
  const fake = createBedrockConverseFake({ bearerToken: BEDROCK_TOKEN, replies });
  const build = () => createBedrockProvider({
    model: "anthropic.claude-test",
    apiKey: BEDROCK_TOKEN,
    region: "us-east-1",
    readFile: async () => undefined,
    fetch: fake.fetch
  });
  const ran = await runThrough(build, [], streaming);
  return { ...ran, calls: fake.requests.length };
}

const bedrockToolStream = (inputDeltas: readonly string[], stopReason: string): FakeReply => ({
  events: [
    { type: "messageStart", event: { role: "assistant" } },
    { type: "contentBlockStart", event: { contentBlockIndex: 0, start: { toolUse: { toolUseId: "tooluse_1", name: "write_note" } } } },
    ...inputDeltas.map((input): FakeEvent => ({ type: "contentBlockDelta", event: { contentBlockIndex: 0, delta: { toolUse: { input } } } })),
    { type: "contentBlockStop", event: { contentBlockIndex: 0 } },
    { type: "messageStop", event: { stopReason } },
    { type: "metadata", event: { usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } } }
  ]
});
const bedrockAnswerStream: FakeReply = {
  events: [
    { type: "messageStart", event: { role: "assistant" } },
    { type: "contentBlockDelta", event: { contentBlockIndex: 0, delta: { text: "Done." } } },
    { type: "messageStop", event: { stopReason: "end_turn" } },
    { type: "metadata", event: { usage: { inputTokens: 10, outputTokens: 1, totalTokens: 11 } } }
  ]
};

describe("Bedrock Converse: guardrail_intervened beside a toolUse, and max_tokens", () => {
  it("stream: guardrail_intervened is a decline; the toolUse does not run", async () => {
    expectDeclined(
      await runBedrock([bedrockToolStream(['{"text":"hi"}'], "guardrail_intervened")], "auto"),
      { kind: "content_blocked", providerReason: "guardrail_intervened" },
      "tooluse_1"
    );
  });

  it("generate: content_filtered is a decline; the toolUse does not run", async () => {
    const reply: FakeReply = {
      json: {
        output: { message: { role: "assistant", content: [{ toolUse: { toolUseId: "tooluse_1", name: "write_note", input: { text: "hi" } } }] } },
        stopReason: "content_filtered",
        usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 }
      }
    };
    expectDeclined(await runBedrock([reply], "off"), { kind: "content_blocked", providerReason: "content_filtered" }, "tooluse_1");
  });

  it("stream: a toolUse cut at max_tokens before any input does not run", async () => {
    expectCut(await runBedrock([bedrockToolStream([], "max_tokens"), bedrockAnswerStream], "auto"), "max_tokens", "tooluse_1");
  });

  it("generate: a toolUse at stopReason max_tokens does not run", async () => {
    const reply: FakeReply = {
      json: {
        output: { message: { role: "assistant", content: [{ toolUse: { toolUseId: "tooluse_1", name: "write_note", input: { text: "hi" } } }] } },
        stopReason: "max_tokens",
        usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 }
      }
    };
    const answer: FakeReply = {
      json: {
        output: { message: { role: "assistant", content: [{ text: "Done." }] } },
        stopReason: "end_turn",
        usage: { inputTokens: 10, outputTokens: 1, totalTokens: 11 }
      }
    };
    expectCut(await runBedrock([reply, answer], "off"), "max_tokens", "tooluse_1");
  });
});

// ── Cohere and Ollama: no decline mapping, but each can hand the runtime a call at its length stop ──

const cohere = (fetch: typeof fetch) => new CohereChatProvider({ model: "m", apiKey: "k", fetch });
const cohereSse = (events: readonly Record<string, unknown>[]) => () =>
  new Response(events.map((event) => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
    status: 200,
    headers: { "content-type": "text/event-stream" }
  });

describe("Cohere: a tool call at MAX_TOKENS", () => {
  it("stream: a call cut before any argument text does not run", async () => {
    const cut = cohereSse([
      { type: "message-start", id: "c-1", delta: { message: { role: "assistant" } } },
      {
        type: "tool-call-start",
        index: 0,
        delta: { message: { tool_calls: { id: "call_c", type: "function", function: { name: "write_note", arguments: "" } } } }
      },
      { type: "tool-call-end", index: 0 },
      { type: "message-end", id: "c-1", delta: { finish_reason: "MAX_TOKENS", usage: { billed_units: { input_tokens: 5, output_tokens: 64 } } } }
    ]);
    const answer = cohereSse([
      { type: "content-delta", index: 0, delta: { message: { content: { text: "Done." } } } },
      { type: "message-end", delta: { finish_reason: "COMPLETE" } }
    ]);
    expectCut(await runThrough(cohere, [cut, answer], "auto"), "MAX_TOKENS", "call_c");
  });

  it("generate: a call at finish_reason MAX_TOKENS does not run (read from the body's finish_reason)", async () => {
    const body = {
      id: "c-1",
      finish_reason: "MAX_TOKENS",
      message: { role: "assistant", tool_calls: [{ id: "call_c", type: "function", function: { name: "write_note", arguments: '{"text":"hi"}' } }] },
      usage: { billed_units: { input_tokens: 5, output_tokens: 64 } }
    };
    const answer = { id: "c-2", finish_reason: "COMPLETE", message: { role: "assistant", content: [{ type: "text", text: "Done." }] } };
    expectCut(await runThrough(cohere, [json(body), json(answer)], "off"), "MAX_TOKENS", "call_c");
  });
});

const ollama = (fetch: typeof fetch) => new OllamaChatProvider({ model: "m", baseUrl: "http://ollama.test", fetch });
const ollamaCall = { id: "call_o", function: { name: "write_note", arguments: { text: "hi" } } };

describe("Ollama: a tool call at done_reason length", () => {
  it("generate: a call at done_reason length does not run (read from the body's done_reason)", async () => {
    const body = { model: "m", message: { role: "assistant", content: "", tool_calls: [ollamaCall] }, done: true, done_reason: "length" };
    const answer = { model: "m", message: { role: "assistant", content: "Done." }, done: true, done_reason: "stop" };
    expectCut(await runThrough(ollama, [json(body), json(answer)], "off"), "length", "call_o");
  });

  it("stream: a call at done_reason length does not run (read from the stream's doneReason)", async () => {
    const cut = ndjson([
      { model: "m", message: { role: "assistant", content: "", tool_calls: [ollamaCall] }, done: false },
      { model: "m", message: { role: "assistant", content: "" }, done: true, done_reason: "length" }
    ]);
    const answer = ndjson([{ model: "m", message: { role: "assistant", content: "Done." }, done: true, done_reason: "stop" }]);
    expectCut(await runThrough(ollama, [cut, answer], "auto"), "length", "call_o");
  });
});
