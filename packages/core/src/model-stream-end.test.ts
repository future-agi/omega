import { spawn } from "node:child_process";
import { once } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AnthropicMessagesProvider,
  ChatCompletionsCompatibleProvider,
  StructuredResponsesProvider,
} from "./models.js";
import { createSapAiCoreChatProvider } from "./sap-ai-core-chat.js";
import type { ModelProvider, ModelRequest, ModelResponse } from "./types.js";
import { createVertexGeminiStreamingProvider } from "./vertex-gemini-stream.js";

// A finished answer ends at the vendor's own end event, once nothing more has come for five seconds, not when the server closes.

const sse = (data: unknown): string => `data: ${JSON.stringify(data)}\n\n`;
const DONE = "data: [DONE]\n\n";
const HOLD = "hold";
const STUCK = "stuck";
const CHATTER = "chatter";
const BREAK = "break";
/**
 * What the server does, in order: send text, wait so many milliseconds, keep the connection open for good (`STUCK`:
 * and never confirm that it was closed; `CHATTER`: and send comments without a pause), break it. Then it closes.
 */
type Step = string | number;

function server(steps: readonly Step[]) {
  const encoder = new TextEncoder();
  const seen = { cancelled: false };
  const fetchStub = (async (_input: unknown, init?: RequestInit) => {
    let at = 0;
    const body = new ReadableStream<Uint8Array>(
      {
        async pull(controller) {
          while (at < steps.length) {
            const step = steps[at++]!;
            if (step === CHATTER) {
              at -= 1;
              await new Promise((resolve) => setImmediate(resolve));
              return controller.enqueue(encoder.encode(": still here\n\n"));
            }
            if (step === HOLD || step === STUCK)
              return new Promise<void>((_resolve, reject) =>
                init?.signal?.addEventListener("abort", () => reject(init.signal!.reason)),
              );
            if (step === BREAK)
              throw Object.assign(new TypeError("terminated"), {
                cause: Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" }),
              });
            if (typeof step === "number") await new Promise((resolve) => setTimeout(resolve, step));
            else return controller.enqueue(encoder.encode(step));
          }
          controller.close();
        },
        cancel() {
          seen.cancelled = true;
          return steps.includes(STUCK) ? new Promise<void>(() => undefined) : undefined;
        },
      },
      { highWaterMark: 0 },
    );
    return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
  }) as typeof fetch;
  return { fetch: fetchStub, seen };
}

interface Wire {
  readonly name: string;
  readonly build: (fetchImpl: typeof fetch) => ModelProvider;
  /** The answer up to its end event. */
  readonly text: string;
  /** The end event, with the usage and without it. */
  readonly end: string;
  readonly endNoUsage: string;
  /** The usage in an event of its own, as some servers send it. */
  readonly lateUsage: string;
  readonly failure: string;
}

const chatUsage = {
  prompt_tokens: 100,
  completion_tokens: 20,
  total_tokens: 120,
  prompt_tokens_details: { cached_tokens: 40 },
  completion_tokens_details: { reasoning_tokens: 5 },
};
const chat = (fields: object): object => ({
  id: "chat-1",
  object: "chat.completion.chunk",
  model: "m",
  ...fields,
});
const chatText = chat({
  choices: [
    { index: 0, delta: { role: "assistant", content: "Whole answer." }, finish_reason: null },
  ],
});
const chatCall = chat({
  choices: [
    {
      index: 0,
      delta: {
        tool_calls: [
          { index: 0, id: "call_1", function: { name: "lookup", arguments: '{"q":1}' } },
        ],
      },
      finish_reason: null,
    },
  ],
});
const chatEnd = chat({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] });
const sap = (chunk: object): string => sse({ request_id: "sap-1", final_result: chunk });
const responsesUsage = {
  input_tokens: 100,
  output_tokens: 20,
  total_tokens: 120,
  input_tokens_details: { cached_tokens: 40 },
  output_tokens_details: { reasoning_tokens: 5 },
};
const responsesEnd = (usage?: object): string =>
  sse({
    type: "response.completed",
    response: {
      id: "resp-1",
      model: "m",
      status: "completed",
      output: [],
      ...(usage !== undefined ? { usage } : {}),
    },
  });
const anthropicUsage = { input_tokens: 60, cache_read_input_tokens: 40, output_tokens: 20 };
const geminiUsage = {
  usageMetadata: {
    promptTokenCount: 100,
    candidatesTokenCount: 15,
    thoughtsTokenCount: 5,
    totalTokenCount: 120,
    cachedContentTokenCount: 40,
  },
};
const gemini = (parts: readonly object[], fields: object = {}, rest: object = {}): string =>
  sse({
    responseId: "g-1",
    candidates: [{ content: { role: "model", parts }, ...fields }],
    ...rest,
  });

const responses: Wire = {
  name: "Responses",
  build: (fetchImpl) =>
    new StructuredResponsesProvider({
      id: "r",
      model: "m",
      baseUrl: "http://127.0.0.1:1/v1",
      apiKey: "k",
      fetch: fetchImpl,
    }),
  text:
    sse({
      type: "response.output_text.delta",
      item_id: "i",
      output_index: 0,
      content_index: 0,
      delta: "Whole answer.",
    }) +
    sse({
      type: "response.output_item.done",
      output_index: 1,
      item: {
        type: "function_call",
        id: "fc",
        call_id: "call_1",
        name: "lookup",
        arguments: '{"q":1}',
      },
    }),
  end: responsesEnd(responsesUsage),
  endNoUsage: responsesEnd(),
  lateUsage: sse({ type: "response.usage", response: { id: "resp-1", usage: responsesUsage } }),
  failure: sse({
    type: "response.failed",
    response: {
      id: "resp-1",
      status: "failed",
      error: { code: "server_error", message: "The upstream model failed." },
    },
  }),
};
const completions: Wire = {
  name: "Chat Completions",
  build: (fetchImpl) =>
    new ChatCompletionsCompatibleProvider({
      id: "c",
      model: "m",
      baseUrl: "http://127.0.0.1:1/v1",
      apiKey: "k",
      fetch: fetchImpl,
    }),
  text: sse(chatText) + sse(chatCall),
  end: sse(chatEnd) + sse(chat({ choices: [], usage: chatUsage })),
  endNoUsage: sse(chatEnd),
  lateUsage: sse(
    chat({
      choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }],
      usage: chatUsage,
    }),
  ),
  failure: sse({ error: { code: 502, message: "The upstream model failed." } }),
};
const anthropic: Wire = {
  name: "Anthropic",
  build: (fetchImpl) =>
    new AnthropicMessagesProvider({
      id: "a",
      model: "m",
      baseUrl: "http://127.0.0.1:1",
      authMode: "apiKey",
      token: () => "k",
      fetch: fetchImpl,
    }),
  text: [
    {
      type: "message_start",
      message: { id: "msg-1", model: "m", usage: { input_tokens: 0, output_tokens: 0 } },
    },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Whole answer." } },
    { type: "content_block_stop", index: 0 },
    {
      type: "content_block_start",
      index: 1,
      content_block: { type: "tool_use", id: "call_1", name: "lookup", input: {} },
    },
    {
      type: "content_block_delta",
      index: 1,
      delta: { type: "input_json_delta", partial_json: '{"q":1}' },
    },
    { type: "content_block_stop", index: 1 },
  ]
    .map(sse)
    .join(""),
  end:
    sse({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: anthropicUsage }) +
    sse({ type: "message_stop" }),
  endNoUsage:
    sse({ type: "message_delta", delta: { stop_reason: "tool_use" } }) +
    sse({ type: "message_stop" }),
  lateUsage: sse({ type: "message_delta", delta: {}, usage: anthropicUsage }),
  failure: sse({
    type: "error",
    error: { type: "overloaded_error", message: "The upstream model failed." },
  }),
};
const vertex: Wire = {
  name: "native Gemini",
  build: (fetchImpl) =>
    createVertexGeminiStreamingProvider({
      project: "p",
      location: "global",
      model: "gemini-3.5-flash",
      tokenSource: async () => "t",
      fetch: fetchImpl,
    }),
  text:
    gemini([{ text: "Whole answer." }]) +
    gemini([{ functionCall: { name: "lookup", args: { q: 1 } }, id: "call_1" }]),
  end: gemini([{ text: "" }], { finishReason: "STOP" }, geminiUsage),
  endNoUsage: gemini([{ text: "" }], { finishReason: "STOP" }),
  lateUsage: sse(geminiUsage),
  failure: sse({
    error: { code: 503, message: "The upstream model failed.", status: "UNAVAILABLE" },
  }),
};
/** SAP AI Core unwraps its envelope in a stream of its own and hands the chunks to the Chat Completions provider. */
const sapCore: Wire = {
  name: "SAP AI Core",
  build: (fetchImpl) =>
    createSapAiCoreChatProvider({
      id: "s",
      model: "m",
      apiUrl: "http://127.0.0.1:1",
      deploymentId: "d",
      token: async () => "t",
      fetch: fetchImpl,
    }),
  text: sap(chatText) + sap(chatCall),
  end: sap(chatEnd) + sap(chat({ choices: [], usage: chatUsage })),
  endNoUsage: sap(chatEnd),
  lateUsage: sap(chat({ choices: [], usage: chatUsage })),
  failure: sse({ error: { code: 502, message: "The upstream model failed." } }),
};
const wires = [responses, completions, anthropic, vertex, sapCore].map(
  (wire) => [wire.name, wire] as const,
);

const request = (signal?: AbortSignal): ModelRequest =>
  ({
    agent: { id: "a", name: "a", instructions: "x", model: "m" },
    messages: [{ role: "user", content: "question" }],
    tools: [
      {
        name: "lookup",
        description: "Looks up.",
        inputSchema: { type: "object", properties: { q: { type: "number" } } },
      },
    ],
    ...(signal !== undefined ? { signal } : {}),
  }) as unknown as ModelRequest;

async function read(
  wire: Wire,
  steps: readonly Step[],
  signal?: AbortSignal,
): Promise<{ response: ModelResponse; ms: number; cancelled: boolean }> {
  const { fetch: fetchStub, seen } = server(steps);
  const started = performance.now();
  let response: ModelResponse | undefined;
  for await (const event of wire.build(fetchStub).stream!(request(signal))) {
    if (event.kind === "model.stream.completed") response = event.response;
  }
  return { response: response!, ms: performance.now() - started, cancelled: seen.cancelled };
}

/** Everything a caller gets, the vendor's summary with its ids, finish reason and usage included. */
const all = (response: ModelResponse) => ({
  ...response,
  raw: { ...(response.raw as object), eventTypes: undefined },
});

describe.concurrent("a finished answer does not wait for the server to close", {
  timeout: 20_000,
}, () => {
  it.concurrent.each(wires)(
    "%s: a connection that stays open ends after five quiet seconds, is closed, and loses nothing",
    async (_name, wire) => {
      const [closed, held] = await Promise.all([
        read(wire, [wire.text, wire.end]),
        read(wire, [wire.text, wire.end, HOLD]),
      ]);
      expect(closed.response).toMatchObject({
        content: "Whole answer.",
        toolCalls: [{ id: "call_1", name: "lookup", arguments: { q: 1 } }],
      });
      expect(closed.response.usage).toMatchObject({ inputTokens: 100, cacheReadInputTokens: 40 });
      expect(all(held.response)).toEqual(all(closed.response));
      expect(held.ms).toBeGreaterThan(4_900);
      expect(held.ms).toBeLessThan(9_000);
      expect(held.cancelled).toBe(true);
      // A server that closes at once is not waited for.
      expect(closed.ms).toBeLessThan(900);
    },
  );

  it.concurrent.each(wires)(
    "%s: usage that comes in a later event is recorded",
    async (_name, wire) => {
      const [together, late] = await Promise.all([
        read(wire, [wire.text, wire.end]),
        read(wire, [wire.text, wire.endNoUsage, 300, wire.lateUsage, HOLD]),
      ]);
      expect(late.response.usage).toEqual(together.response.usage);
      expect(late.response.usage).toBeDefined();
      expect(late.ms).toBeLessThan(9_000);
    },
  );

  it.concurrent.each(wires)(
    "%s: a connection that breaks after the end event leaves the answer whole",
    async (_name, wire) => {
      const [closed, broken] = await Promise.all([
        read(wire, [wire.text, wire.end]),
        read(wire, [wire.text, wire.end, 100, BREAK]),
      ]);
      expect(all(broken.response)).toEqual(all(closed.response));
    },
  );

  it.concurrent.each(wires)(
    "%s: an event that has only half arrived is left out",
    async (_name, wire) => {
      const { response } = await read(wire, [
        wire.text,
        wire.end,
        wire.lateUsage.slice(0, -12),
        HOLD,
      ]);
      expect(response.content).toBe("Whole answer.");
      expect(response.usage).toBeDefined();
    },
  );

  it.concurrent.each(wires)(
    "%s: without its end event the answer is waited for, and a stream that then closes was cut",
    async (_name, wire) => {
      const { response } = await read(wire, [wire.text, 1_400, wire.end]);
      expect(response.usage).toBeDefined();
      await expect(read(wire, [wire.text, 1_400])).rejects.toMatchObject({
        code: "MODEL_STREAM_INTERRUPTED",
      });
    },
  );

  it.concurrent.each(wires)(
    "%s: an end event after a failure does not hide the failure",
    async (_name, wire) => {
      await expect(
        read(wire, [
          wire.text + wire.failure + wire.end + (wire === anthropic || wire === vertex ? "" : DONE),
          HOLD,
        ]),
      ).rejects.toThrow(/The upstream model failed/);
    },
  );

  it.concurrent.each(wires)(
    "%s: a caller that stops during the wait still gets its own stop",
    async (_name, wire) => {
      const stop = new AbortController();
      setTimeout(() => stop.abort(new Error("stopped by the caller")), 400);
      await expect(read(wire, [wire.text, wire.end, HOLD], stop.signal)).rejects.toThrow(
        "stopped by the caller",
      );
    },
  );

  it.concurrent.each(
    [responses, completions, anthropic, sapCore].map((wire) => [wire.name, wire] as const),
  )("%s: [DONE] after the end event ends the wait at once", async (_name, wire) => {
    const { response, ms, cancelled } = await read(wire, [wire.text, wire.end, 100, DONE, HOLD]);
    expect(response.usage).toBeDefined();
    expect(ms).toBeLessThan(900);
    expect(cancelled).toBe(true);
  });

  it.concurrent.each(wires)("%s: the end event sent twice is one answer", async (_name, wire) => {
    const [single, double] = await Promise.all([
      read(wire, [wire.text, wire.end]),
      read(wire, [wire.text, wire.end, wire.end, HOLD]),
    ]);
    expect(all(double.response)).toEqual(all(single.response));
  });

  it.concurrent("Responses: a gateway that ends an ended stream once more, with its own [DONE], does not fail the answer", async () => {
    const { response } = await read(responses, [
      responses.text,
      responses.end + DONE + responses.end + DONE,
    ]);
    expect(response).toMatchObject({ content: "Whole answer.", usage: { inputTokens: 100 } });
  });

  it.concurrent("Responses: an answer cut at the output limit is whole at its response.incomplete", async () => {
    const incomplete = sse({
      type: "response.incomplete",
      response: {
        id: "resp-1",
        status: "incomplete",
        incomplete_details: { reason: "max_output_tokens" },
        usage: responsesUsage,
      },
    });
    const { response, ms } = await read(responses, [responses.text, incomplete, HOLD]);
    expect(response).toMatchObject({
      content: "Whole answer.",
      usage: { inputTokens: 100 },
      raw: { finishReason: "max_output_tokens" },
    });
    expect(ms).toBeLessThan(9_000);
  });
});

describe.concurrent("an answer that goes on after its end event is read to its next one", {
  timeout: 20_000,
}, () => {
  const mcpCall = { type: "mcp_call", id: "mcp_1", server_label: "demo", name: "echo" };
  const created = sse({ type: "response.created", response: { id: "resp-2", model: "m" } });
  const secondResponse =
    sse({
      type: "response.output_text.delta",
      item_id: "i2",
      output_index: 0,
      content_index: 0,
      delta: " And more.",
    }) +
    sse({
      type: "response.output_item.done",
      output_index: 1,
      item: {
        type: "function_call",
        id: "fc2",
        call_id: "call_2",
        name: "lookup",
        arguments: '{"q":2}',
      },
    }) +
    responsesEnd({ ...responsesUsage, input_tokens: 300 });
  const secondMessage = [
    { type: "content_block_start", index: 2, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 2, delta: { type: "text_delta", text: " And more." } },
    {
      type: "content_block_start",
      index: 3,
      content_block: { type: "tool_use", id: "call_2", name: "lookup", input: {} },
    },
    {
      type: "content_block_delta",
      index: 3,
      delta: { type: "input_json_delta", partial_json: '{"q":2}' },
    },
    {
      type: "message_delta",
      delta: { stop_reason: "tool_use" },
      usage: { ...anthropicUsage, input_tokens: 260 },
    },
    { type: "message_stop" },
  ]
    .map(sse)
    .join("");
  const chatPiece = (delta: object): string =>
    sse(chat({ choices: [{ index: 0, delta, finish_reason: null }] }));
  const secondCall = chatPiece({
    tool_calls: [{ index: 1, id: "call_2", function: { name: "lookup", arguments: '{"q":2}' } }],
  });
  const secondChatEnd =
    sse(chatEnd) + sse(chat({ choices: [], usage: { ...chatUsage, prompt_tokens: 300 } }));

  /** The first event after the end event, and the rest of the answer. */
  const rounds: readonly (readonly [string, Wire, string, string])[] = [
    ["Responses: a new response", responses, created, secondResponse],
    [
      "Responses: a new output item",
      responses,
      sse({ type: "response.output_item.added", output_index: 2, item: mcpCall }),
      created + secondResponse,
    ],
    [
      "Responses: news of an output item",
      responses,
      sse({ type: "response.mcp_call.in_progress", output_index: 2, item_id: "mcp_1" }),
      created + secondResponse,
    ],
    [
      "Anthropic: a new message",
      anthropic,
      sse({ type: "message_start", message: { id: "msg-2", model: "m" } }),
      secondMessage,
    ],
    [
      "Chat Completions: more text",
      completions,
      chatPiece({ content: " And more." }),
      secondCall + secondChatEnd,
    ],
    [
      "Chat Completions: a further tool call",
      completions,
      secondCall,
      chatPiece({ content: " And more." }) + secondChatEnd,
    ],
  ];

  it.concurrent.each(rounds)(
    "%s, and the rest more than a second later",
    async (_name, wire, first, rest) => {
      const [atOnce, paused] = await Promise.all([
        read(wire, [wire.text, wire.end, first, rest]),
        read(wire, [wire.text, wire.end, 300, first, 1_300, rest, HOLD]),
      ]);
      expect(paused.response).toMatchObject({
        content: "Whole answer. And more.",
        toolCalls: [
          { id: "call_1", name: "lookup", arguments: { q: 1 } },
          { id: "call_2", name: "lookup", arguments: { q: 2 } },
        ],
        usage: { inputTokens: 300 },
      });
      expect(all(paused.response)).toEqual(all(atOnce.response));
      // The end event of the second round ends the wait like the first one would have.
      expect(paused.ms).toBeLessThan(12_000);
      expect(paused.cancelled).toBe(true);
    },
  );

  it.concurrent.each([rounds[0]!, rounds[3]!])(
    "%s that breaks off is a cut answer",
    async (_name, wire, first) => {
      await expect(read(wire, [wire.text, wire.end, first, 100, BREAK])).rejects.toMatchObject({
        code: "MODEL_STREAM_INTERRUPTED",
      });
    },
  );

  it.concurrent("Responses: a second round that arrives in one piece has a wait of its own", async () => {
    const { response } = await read(responses, [
      responses.text,
      responses.end,
      800,
      created + secondResponse,
      600,
      sse({
        type: "response.usage",
        response: { usage: { ...responsesUsage, input_tokens: 700 } },
      }),
      HOLD,
    ]);
    expect(response.usage).toMatchObject({ inputTokens: 700 });
  });
});

describe.concurrent("a finish reason that is not the end is not taken for it", {
  timeout: 20_000,
}, () => {
  const piece = (content: string, finishReason: string | null, index = 0): string =>
    sse(chat({ choices: [{ index, delta: { content }, finish_reason: finishReason }] }));

  it.concurrent.each([[""], ["null"]])(
    "Chat Completions: finish_reason %j on every chunk",
    async (none) => {
      const { response } = await read(completions, [
        piece("One, ", none),
        1_300,
        piece("two.", none),
        piece("", "stop"),
        completions.lateUsage,
        HOLD,
      ]);
      expect(response.content).toBe("One, two.");
    },
  );

  it.concurrent("Chat Completions: text after a finish_reason keeps the stream open until it ends", async () => {
    const { response } = await read(completions, [
      piece("One, ", "stop"),
      piece("two, ", "stop"),
      1_300,
      piece("three.", "stop"),
    ]);
    expect(response.content).toBe("One, two, three.");
  });

  it.concurrent("Chat Completions: one choice of two has finished", async () => {
    const { response } = await read(completions, [
      piece("One", null) + piece("", null, 1),
      piece("", "stop"),
      1_300,
      piece(" and two.", null, 1),
      piece("", "stop", 1),
      completions.lateUsage,
      HOLD,
    ]);
    expect(response.content).toBe("One and two.");
  });

  it.concurrent("native Gemini: a finishReason on every chunk", async () => {
    const { response } = await read(vertex, [
      gemini([{ text: "One, " }], { finishReason: "STOP" }),
      gemini([{ text: "two, " }], { finishReason: "STOP" }),
      1_300,
      gemini([{ text: "three." }], { finishReason: "STOP" }),
    ]);
    expect(response.content).toBe("One, two, three.");
  });
});

/** The tests of this group run on a clock of their own, so that a long pause takes no time. */
describe("a finish reason alone does not cut an answer that goes on", { timeout: 20_000 }, () => {
  beforeEach(() => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "setImmediate", "clearImmediate", "performance"],
    });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  async function readOnClock(wire: Wire, steps: readonly Step[]) {
    let settled = false;
    const result = read(wire, steps).finally(() => {
      settled = true;
    });
    result.catch(() => undefined);
    while (!settled) await vi.advanceTimersByTimeAsync(50);
    return result;
  }

  const delta = (fields: object, finishReason: string | null = null, index = 0): object =>
    chat({ choices: [{ index, delta: fields, finish_reason: finishReason }] });
  const call = (index: number, args: string): object => ({
    tool_calls: [{ index, id: `call_${index}`, function: { name: "lookup", arguments: args } }],
  });
  const usageAlone = chat({ choices: [], usage: chatUsage });
  const functionCall = (q: number): object => ({
    functionCall: { name: "lookup", args: { q } },
    id: `call_${q}`,
  });
  const stop = { finishReason: "STOP" };
  const lookup = (id: number, args: object): object => ({
    id: `call_${id}`,
    name: "lookup",
    arguments: args,
  });

  // Each server is silent directly after its first finish reason. `late` is what an early end of the stream would lose.
  const chatServers: readonly (readonly [string, readonly object[], readonly object[], object])[] =
    [
      [
        "on a piece of text",
        [delta({ content: "One, " }, "stop")],
        [delta({ content: "two." }, "stop"), usageAlone],
        { content: "One, two." },
      ],
      [
        "on the first of two tool calls",
        [delta(call(0, '{"q":1}'), "tool_calls")],
        [delta(call(1, '{"q":2}'), "tool_calls"), usageAlone],
        { toolCalls: [lookup(0, { q: 1 }), lookup(1, { q: 2 })] },
      ],
      [
        "on a tool call whose arguments come later",
        [delta(call(0, ""), "tool_calls")],
        [
          delta({ tool_calls: [{ index: 0, function: { arguments: '{"q":7}' } }] }, "tool_calls"),
          usageAlone,
        ],
        { toolCalls: [lookup(0, { q: 7 })] },
      ],
      [
        "in an empty chunk ahead of a tool call",
        [delta({ content: "One." }), delta({}, "stop")],
        [delta(call(0, '{"q":1}')), delta({}, "tool_calls"), usageAlone],
        { content: "One.", toolCalls: [lookup(0, { q: 1 })] },
      ],
      [
        "in an empty chunk with usage, ahead of the text",
        [chat({ ...delta({ role: "assistant", content: "" }, "stop"), usage: chatUsage })],
        [delta({ content: "One." }), delta({}, "stop"), usageAlone],
        { content: "One." },
      ],
      [
        "in an empty chunk ahead of a tool call, with usage on every chunk",
        [
          { ...delta({ content: "One." }), usage: chatUsage },
          { ...delta({}, "stop"), usage: chatUsage },
        ],
        [
          { ...delta(call(0, '{"q":1}')), usage: chatUsage },
          { ...delta({}, "tool_calls"), usage: chatUsage },
        ],
        { content: "One.", toolCalls: [lookup(0, { q: 1 })] },
      ],
      [
        "of the first choice, and then a second one",
        [delta({ content: "One" }), delta({}, "stop")],
        [delta({ content: " and two." }, null, 1), delta({}, "stop", 1), usageAlone],
        { content: "One and two." },
      ],
      [
        "that is replaced by a content filter",
        [delta({ content: "One." }), delta({}, "stop")],
        [delta({}, "content_filter"), usageAlone],
        { decline: { kind: "content_blocked", providerReason: "content_filter" } },
      ],
    ];
  const geminiServers: readonly (readonly [
    string,
    readonly string[],
    readonly string[],
    object,
  ])[] = [
    [
      "on a piece of text",
      [gemini([{ text: "One, " }], stop, geminiUsage)],
      [gemini([{ text: "two." }], stop, geminiUsage)],
      { content: "One, two." },
    ],
    [
      "on the first of two function calls",
      [gemini([functionCall(1)], stop, geminiUsage)],
      [gemini([functionCall(2)], stop, geminiUsage)],
      { toolCalls: [lookup(1, { q: 1 }), lookup(2, { q: 2 })] },
    ],
    [
      "in an empty chunk ahead of the text",
      [gemini([], stop, geminiUsage)],
      [gemini([{ text: "One." }]), gemini([], stop, geminiUsage)],
      { content: "One." },
    ],
    [
      "in an empty chunk ahead of a function call, with usage on every chunk",
      [gemini([{ text: "One." }], {}, geminiUsage), gemini([], stop, geminiUsage)],
      [gemini([functionCall(1)], {}, geminiUsage), gemini([], stop, geminiUsage)],
      { content: "One.", toolCalls: [lookup(1, { q: 1 })] },
    ],
    [
      "in an empty chunk ahead of a function call",
      [gemini([{ text: "One." }]), gemini([], stop)],
      [gemini([functionCall(1)]), gemini([], stop, geminiUsage)],
      { content: "One.", toolCalls: [lookup(1, { q: 1 })] },
    ],
  ];
  const servers = [
    ...chatServers.map(
      ([name, first, late, expected]) =>
        [
          `Chat Completions, ${name}`,
          completions,
          first.map(sse),
          late.map(sse),
          expected,
        ] as const,
    ),
    ...chatServers.map(
      ([name, first, late, expected]) =>
        [`SAP AI Core, ${name}`, sapCore, first.map(sap), late.map(sap), expected] as const,
    ),
    ...geminiServers.map(
      ([name, first, late, expected]) =>
        [`native Gemini, ${name}`, vertex, first, late, expected] as const,
    ),
  ];

  it.each(servers.flatMap((row) => [1_300, 20_000].map((pause) => [row[0], pause, row] as const)))(
    "%s: %i ms of silence lose nothing",
    async (_name, pause, [, wire, first, late, expected]) => {
      const { response } = await readOnClock(wire, [...first, pause, ...late]);
      expect(response).toMatchObject({ ...expected, usage: { inputTokens: 100 } });
    },
  );

  // Nothing of the answer has come before the pause. `first` is what the server sends ahead of it.
  const chatUnanswered: readonly (readonly [string, readonly object[]])[] = [
    ["alone", [delta({ role: "assistant", content: "" }, "stop")]],
    ["with usage", [{ ...delta({ role: "assistant", content: "" }, "stop"), usage: chatUsage }]],
    ["and the usage after it", [delta({ role: "assistant", content: "" }, "stop"), usageAlone]],
    [
      "after some reasoning",
      [delta({ reasoning_content: "Hm." }), { ...delta({}, "stop"), usage: chatUsage }],
    ],
  ];
  const geminiUnanswered: readonly (readonly [string, readonly string[]])[] = [
    ["alone, two times", [gemini([], stop), gemini([], stop)]],
    ["with usage", [gemini([], stop, geminiUsage)]],
    [
      "after some thoughts",
      [gemini([{ text: "Hm.", thought: true }]), gemini([], stop, geminiUsage)],
    ],
  ];
  const chatAnswer = [
    delta({ content: "One." }),
    delta(call(0, '{"q":1}')),
    delta({}, "tool_calls"),
    usageAlone,
  ];
  const geminiAnswer = [
    gemini([{ text: "One." }]),
    gemini([functionCall(1)]),
    gemini([], stop, geminiUsage),
  ];
  const unanswered = [
    ...chatUnanswered.flatMap(([name, first]) => [
      [`Chat Completions, ${name}`, completions, first.map(sse), chatAnswer.map(sse), 0] as const,
      [`SAP AI Core, ${name}`, sapCore, first.map(sap), chatAnswer.map(sap), 0] as const,
    ]),
    ...geminiUnanswered.map(
      ([name, first]) => [`native Gemini, ${name}`, vertex, first, geminiAnswer, 1] as const,
    ),
  ];

  it.each(unanswered)(
    "%s: a finish reason ahead of the whole answer waits for the answer as long as it takes",
    async (_name, wire, first, late, callId) => {
      const { response } = await readOnClock(wire, [
        ...first,
        1_300,
        ": waiting\n\n",
        90_000,
        ...late,
      ]);
      expect(response).toMatchObject({
        content: "One.",
        toolCalls: [lookup(callId, { q: 1 })],
        usage: { inputTokens: 100 },
      });
    },
  );

  it.each([
    [
      "Chat Completions",
      completions,
      [sse(delta({}, "content_filter")), sse(usageAlone)],
      { kind: "content_blocked", providerReason: "content_filter" },
    ] as const,
    [
      "native Gemini",
      vertex,
      [gemini([], { finishReason: "SAFETY" }, geminiUsage)],
      { kind: "content_blocked", providerReason: "SAFETY" },
    ] as const,
  ])(
    "%s: an answer that stays empty ends when the server closes",
    async (_name, wire, steps, decline) => {
      const { response, ms } = await readOnClock(wire, [...steps, 40_000]);
      expect(response).toMatchObject({ content: "", decline, usage: { inputTokens: 100 } });
      expect(ms).toBeGreaterThanOrEqual(40_000);
    },
  );

  it.each([
    [
      "Chat Completions, no usage",
      completions,
      [completions.text, completions.endNoUsage],
    ] as const,
    ["SAP AI Core, no usage", sapCore, [sapCore.text, sapCore.endNoUsage]] as const,
    ["native Gemini, no usage", vertex, [vertex.text, vertex.endNoUsage]] as const,
    [
      "native Gemini, the end on the last piece of the answer",
      vertex,
      [
        gemini([{ text: "Whole answer." }]),
        gemini([{ ...functionCall(1) }], { finishReason: "STOP" }, geminiUsage),
      ],
    ] as const,
  ])(
    "%s: a connection that stays open ends after 30 seconds without an event",
    async (_name, wire, steps) => {
      const { response, ms, cancelled } = await readOnClock(wire, [...steps, HOLD]);
      expect(response).toMatchObject({
        content: "Whole answer.",
        toolCalls: [{ id: "call_1", name: "lookup", arguments: { q: 1 } }],
      });
      expect(ms).toBeGreaterThanOrEqual(30_000);
      expect(ms).toBeLessThan(31_000);
      expect(cancelled).toBe(true);
    },
  );

  it.each([completions, sapCore, vertex].map((wire) => [wire.name, wire] as const))(
    "%s: usage that comes 20 seconds after the finish reason is recorded, and ends the wait",
    async (_name, wire) => {
      const { response, ms } = await readOnClock(wire, [
        wire.text,
        wire.endNoUsage,
        20_000,
        wire.lateUsage,
        HOLD,
      ]);
      expect(response.usage).toMatchObject({ inputTokens: 100, cacheReadInputTokens: 40 });
      expect(ms).toBeLessThan(25_200);
    },
  );

  it.each([completions, sapCore, vertex].map((wire) => [wire.name, wire] as const))(
    "%s: a connection that breaks between the finish reason and the usage is still a cut answer",
    async (_name, wire) => {
      await expect(
        readOnClock(wire, [wire.text, wire.endNoUsage, 100, BREAK]),
      ).rejects.toMatchObject({ code: "MODEL_STREAM_INTERRUPTED" });
    },
  );

  it("Chat Completions: a finish reason on every piece, and then the usage alone, ends after five quiet seconds", async () => {
    const { response, ms } = await readOnClock(completions, [
      sse(delta({ content: "One, " }, "stop")),
      sse(delta({ content: "two." }, "stop")),
      sse(usageAlone),
      HOLD,
    ]);
    expect(response).toMatchObject({ content: "One, two.", usage: { inputTokens: 100 } });
    expect(ms).toBeLessThan(5_200);
  });

  it.each([
    [
      "Chat Completions",
      completions,
      sse(
        chat({
          ...delta({}, "stop"),
          usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
        }),
      ),
    ] as const,
    [
      "native Gemini",
      vertex,
      gemini([], stop, { usageMetadata: { promptTokenCount: 0, totalTokenCount: 0 } }),
    ] as const,
  ])(
    "%s: usage of zeros with the finish reason does not end the wait for the real usage",
    async (_name, wire, end) => {
      const { response, ms } = await readOnClock(wire, [
        wire.text,
        end,
        20_000,
        wire.lateUsage,
        HOLD,
      ]);
      expect(response.usage).toMatchObject({ inputTokens: 100, cacheReadInputTokens: 40 });
      expect(ms).toBeLessThan(25_200);
    },
  );

  it.each([completions, sapCore, vertex].map((wire) => [wire.name, wire] as const))(
    "%s: without a finish reason, silence of any length is waited for",
    async (_name, wire) => {
      const { response } = await readOnClock(wire, [wire.text, 90_000, wire.end]);
      expect(response.usage).toMatchObject({ inputTokens: 100, cacheReadInputTokens: 40 });
    },
  );

  it.each([
    [
      "a refused prompt",
      [sse({ promptFeedback: { blockReason: "SAFETY" }, ...geminiUsage })],
      { content: "", decline: { kind: "content_blocked", providerReason: "SAFETY" } },
    ] as const,
    [
      "an answer of only a function call",
      [gemini([functionCall(1)]), gemini([], stop, geminiUsage)],
      { content: "", toolCalls: [lookup(1, { q: 1 })] },
    ] as const,
    [
      "an empty chunk after the end",
      [vertex.text, gemini([], stop, geminiUsage), gemini([])],
      { content: "Whole answer." },
    ] as const,
  ])("native Gemini: %s ends after five quiet seconds", async (_name, steps, expected) => {
    const { response, ms } = await readOnClock(vertex, [...steps, HOLD]);
    expect(response).toMatchObject({ ...expected, usage: { inputTokens: 100 } });
    expect(ms).toBeLessThan(5_200);
  });

  it("native Gemini: usage from before the answer is not the usage of the answer", async () => {
    const { response } = await readOnClock(vertex, [
      gemini([], {}, { usageMetadata: { promptTokenCount: 7, totalTokenCount: 7 } }),
      vertex.text,
      vertex.endNoUsage,
      20_000,
      vertex.lateUsage,
      HOLD,
    ]);
    expect(response.usage).toMatchObject({ inputTokens: 100, cacheReadInputTokens: 40 });
  });

  it("native Gemini: usage without a count on the chunks before the last one changes nothing", async () => {
    const { ms } = await readOnClock(vertex, [
      gemini([{ text: "Whole answer." }], {}, { usageMetadata: { trafficType: "ON_DEMAND" } }),
      vertex.end,
      HOLD,
    ]);
    expect(ms).toBeLessThan(5_200);
  });

  it("native Gemini: a last chunk with only the signature of the thoughts ends after five quiet seconds", async () => {
    const { response, ms } = await readOnClock(vertex, [
      vertex.text,
      gemini([{ thoughtSignature: "c2lnbmF0dXJl" }], stop, geminiUsage),
      HOLD,
    ]);
    expect(response).toMatchObject({ content: "Whole answer.", usage: { inputTokens: 100 } });
    expect(ms).toBeLessThan(5_200);
  });

  it.each([completions, sapCore, vertex].map((wire) => [wire.name, wire] as const))(
    "%s: the 30 seconds count from the last event, not from the start of the answer",
    async (_name, wire) => {
      const { response } = await readOnClock(wire, [
        wire.text,
        25_000,
        wire.endNoUsage,
        20_000,
        wire.lateUsage,
        HOLD,
      ]);
      expect(response.usage).toMatchObject({ inputTokens: 100, cacheReadInputTokens: 40 });
    },
  );

  it.each([
    [
      "Chat Completions, a finish reason on every piece",
      completions,
      sse(delta({ content: "One, " }, "stop")),
      sse(delta({ content: "two." }, "stop")),
    ] as const,
    [
      "Chat Completions, a piece after the usage",
      completions,
      sse(delta({ content: "One, " })) + sse(delta({}, "stop")) + sse(usageAlone),
      sse(delta({ content: "two." })),
    ] as const,
    [
      "Chat Completions, a piece after the finish reason",
      completions,
      sse(delta({}, "stop")) + sse(delta({ content: "One, " })),
      sse(delta({ content: "two." })),
    ] as const,
    [
      "Chat Completions, one choice of two has finished",
      completions,
      sse(delta({ content: "One, " }, null, 1)) + sse(delta({}, "stop", 1)),
      sse(delta({ content: "two." })),
    ] as const,
    [
      "native Gemini, a finish reason on every piece",
      vertex,
      gemini([{ text: "One, " }], stop) + gemini([{ text: "" }, { text: "" }], stop),
      gemini([{ text: "two." }], stop),
    ] as const,
  ])("%s: silence of any length is waited for", async (_name, wire, first, late) => {
    const more =
      wire === vertex ? gemini([{ text: "and " }], stop) : sse(delta({ content: "and " }));
    const { response } = await readOnClock(wire, [first, more, 90_000, late]);
    expect(response.content).toBe("One, and two.");
  });

  it("Chat Completions: empty fields after the end are not more of the answer", async () => {
    const { ms } = await readOnClock(completions, [
      completions.text,
      completions.end,
      sse(delta({ content: "", tool_calls: [], provider_specific_fields: {} })),
      HOLD,
    ]);
    expect(ms).toBeLessThan(5_200);
  });

  it.each([responses, completions, anthropic, vertex].map((wire) => [wire.name, wire] as const))(
    "%s: a last event without its closing blank line is recorded",
    async (_name, wire) => {
      const { response } = await readOnClock(wire, [
        wire.text,
        wire.endNoUsage,
        wire.lateUsage.trimEnd(),
        HOLD,
      ]);
      expect(response.usage).toMatchObject({ inputTokens: 100, cacheReadInputTokens: 40 });
    },
  );

  it.each(wires)(
    "%s: a server that never confirms that the connection is closed is not waited for",
    async (_name, wire) => {
      const { response, ms } = await readOnClock(wire, [wire.text, wire.end, STUCK]);
      expect(response.content).toBe("Whole answer.");
      expect(ms).toBeLessThan(5_200);
    },
  );

  /** What a gateway sends of a tool that it runs itself: the call, for which the request has no tool. */
  const gatewayCall: Readonly<Record<string, string>> = {
    Responses: sse({
      type: "response.output_item.done",
      output_index: 2,
      item: {
        type: "function_call",
        id: "fc9",
        call_id: "call_9",
        name: "wiki-search",
        arguments: "{}",
      },
    }),
    "Chat Completions": sse(
      chat(
        delta({
          tool_calls: [
            { index: 1, id: "call_9", function: { name: "wiki-search", arguments: "{}" } },
          ],
        }),
      ),
    ),
    Anthropic: [
      {
        type: "content_block_start",
        index: 2,
        content_block: { type: "tool_use", id: "call_9", name: "wiki-search", input: {} },
      },
      { type: "content_block_stop", index: 2 },
    ]
      .map(sse)
      .join(""),
    "SAP AI Core": sap(
      chat(
        delta({
          tool_calls: [
            { index: 1, id: "call_9", function: { name: "wiki-search", arguments: "{}" } },
          ],
        }),
      ),
    ),
  };
  /** The text of a round behind the first end event. */
  const more: Readonly<Record<string, string>> = {
    Responses: sse({
      type: "response.output_text.delta",
      item_id: "i2",
      output_index: 0,
      content_index: 0,
      delta: " And more.",
    }),
    "Chat Completions": sse(chat(delta({ content: " And more." }))),
    Anthropic: [
      { type: "message_start", message: { id: "msg-2", model: "m" } },
      { type: "content_block_start", index: 3, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 3, delta: { type: "text_delta", text: " And more." } },
      { type: "content_block_stop", index: 3 },
    ]
      .map(sse)
      .join(""),
    "SAP AI Core": sap(chat(delta({ content: " And more." }))),
  };
  it("native Gemini: behind a call of a tool that the request does not have, the next round may take half a minute", async () => {
    const first =
      vertex.text +
      gemini([{ functionCall: { name: "wiki-search", args: {} }, id: "call_9" }]) +
      vertex.end;
    const { response } = await readOnClock(vertex, [
      first,
      28_000,
      gemini([{ text: " And more." }]),
      vertex.end,
    ]);
    expect(response.content).toBe("Whole answer. And more.");
    const { ms } = await readOnClock(vertex, [first, HOLD]);
    expect(ms).toBeGreaterThanOrEqual(30_000);
    expect(ms).toBeLessThan(30_300);
  });

  /** An event without anything of the answer, as a server sends it to keep the connection open. */
  const pings: Readonly<Record<string, string>> = {
    Responses: sse({ type: "keepalive" }),
    "Chat Completions": sse(chat({ choices: [] })),
    Anthropic: sse({ type: "ping" }),
    "native Gemini": sse({ responseId: "g-1" }),
    "SAP AI Core": sap(chat({ choices: [] })),
  };
  it.each(wires)(
    "%s: events without anything of the answer hold it for 30 seconds at most",
    async (name, wire) => {
      const ping = (times: number) =>
        Array.from({ length: times }, (): Step[] => [3_000, pings[name]!]).flat();
      const { response, ms } = await readOnClock(wire, [wire.text, wire.end, ...ping(20), HOLD]);
      expect(response).toMatchObject({ content: "Whole answer.", usage: { inputTokens: 100 } });
      expect(ms).toBeGreaterThanOrEqual(30_000);
      expect(ms).toBeLessThan(30_500);
    },
  );

  const gateways = [responses, completions, anthropic, sapCore].map(
    (wire) => [wire.name, wire] as const,
  );

  it.each(wires)(
    "%s: as long as something still comes after the end event, the answer is read on",
    async (_name, wire) => {
      const { response, ms } = await readOnClock(wire, [
        wire.text,
        wire.endNoUsage,
        ...Array.from({ length: 5 }, (): Step[] => [4_000, wire.lateUsage]).flat(),
        HOLD,
      ]);
      expect(response).toMatchObject({ content: "Whole answer.", usage: { inputTokens: 100 } });
      expect(ms).toBeGreaterThanOrEqual(25_000);
      expect(ms).toBeLessThan(25_300);
    },
  );

  it.each(gateways)(
    "%s: a second round four seconds after the end event belongs to the answer",
    async (name, wire) => {
      const { response } = await readOnClock(wire, [
        wire.text,
        wire.end,
        4_000,
        more[name]!,
        wire.end,
        HOLD,
      ]);
      expect(response.content).toBe("Whole answer. And more.");
      // Events without anything of the answer in between make the pause longer.
      const pinged = Array.from({ length: 8 }, (): Step[] => [3_000, pings[name]!]).flat();
      const later = [wire.text, wire.end, ...pinged, more[name]!, wire.end, HOLD];
      expect((await readOnClock(wire, later)).response.content).toBe("Whole answer. And more.");
    },
  );

  it.each(gateways)(
    "%s: behind a call of a tool that the request does not have, the next round may take half a minute",
    async (name, wire) => {
      const first = wire.text + gatewayCall[name]! + wire.end;
      const { response } = await readOnClock(wire, [first, 28_000, more[name]!, wire.end, HOLD]);
      expect(response.content).toBe("Whole answer. And more.");
      const alone = await readOnClock(wire, [first, HOLD]);
      expect(alone.response.content).toBe("Whole answer.");
      expect(alone.ms).toBeGreaterThanOrEqual(30_000);
      expect(alone.ms).toBeLessThan(30_300);
      // Behind a call of the request's own tool there is nothing to wait for.
      expect((await readOnClock(wire, [wire.text, wire.end, HOLD])).ms).toBeLessThan(5_300);
    },
  );
});

describe("a server that never pauses", { timeout: 20_000 }, () => {
  it.each(wires)("%s: comments without end do not hold a finished answer", async (_name, wire) => {
    const { response, ms, cancelled } = await read(wire, [wire.text, wire.end, CHATTER]);
    expect(response.usage).toBeDefined();
    expect(ms).toBeLessThan(9_000);
    expect(cancelled).toBe(true);
  });
});

describe("a process that is busy past the wait", { timeout: 20_000 }, () => {
  it("still records the usage that reached the socket meanwhile, and the server sees the connection close", async () => {
    // The server is a process of its own: this one stands still while the usage arrives.
    const child = spawn(
      process.execPath,
      [
        "-e",
        `
      require("node:http").createServer((req, res) => {
        req.resume();
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(${JSON.stringify(responses.text + responses.endNoUsage)});
        setTimeout(() => res.write(${JSON.stringify(responses.lateUsage)}), 500);
        res.on("close", () => console.log("closed"));
      }).listen(0, "127.0.0.1", function () { console.log(this.address().port); });
      setTimeout(() => process.exit(), 30000);
    `,
      ],
      { stdio: ["ignore", "pipe", "inherit"] },
    );
    try {
      const output: string[] = [];
      child.stdout.setEncoding("utf8").on("data", (text: string) => output.push(text));
      await once(child.stdout, "data");
      const provider = new StructuredResponsesProvider({
        id: "r",
        model: "m",
        baseUrl: `http://127.0.0.1:${output[0]!.trim()}/v1`,
        apiKey: "k",
      });
      let response: ModelResponse | undefined;
      for await (const event of provider.stream(request())) {
        // The end event has been taken in, and the wait for more has begun, when the process stops for 5.5 seconds.
        if (
          event.kind === "model.stream.raw" &&
          JSON.stringify(event.raw).includes('"response.completed"')
        ) {
          setTimeout(
            () =>
              setImmediate(() =>
                Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5_500),
              ),
            50,
          );
        }
        if (event.kind === "model.stream.completed") response = event.response;
      }
      expect(response?.usage).toMatchObject({ inputTokens: 100, cacheReadInputTokens: 40 });
      if (!output.join("").includes("closed")) await once(child.stdout, "data");
      expect(output.join("")).toContain("closed");
    } finally {
      child.kill();
    }
  });
});
