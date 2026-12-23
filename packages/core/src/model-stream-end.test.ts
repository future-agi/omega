import { spawn } from "node:child_process";
import { once } from "node:events";
import { describe, expect, it } from "vitest";
import {
  AnthropicMessagesProvider,
  ChatCompletionsCompatibleProvider,
  StructuredResponsesProvider,
} from "./models.js";
import { createSapAiCoreChatProvider } from "./sap-ai-core-chat.js";
import type { ModelProvider, ModelRequest, ModelResponse } from "./types.js";
import { createVertexGeminiStreamingProvider } from "./vertex-gemini-stream.js";

// A finished answer ends at the vendor's own end event, at most a second later, not when the server closes.

const sse = (data: unknown): string => `data: ${JSON.stringify(data)}\n\n`;
const DONE = "data: [DONE]\n\n";
const HOLD = "hold";
const BREAK = "break";
/** What the server does, in order: send text, wait so many milliseconds, keep the connection open for good, break it. Then it closes. */
type Step = string | number | typeof HOLD | typeof BREAK;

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
            if (step === HOLD)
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
  text: gemini([{ text: "Whole answer." }]),
  end: gemini(
    [{ functionCall: { name: "lookup", args: { q: 1 } }, id: "call_1" }],
    { finishReason: "STOP" },
    geminiUsage,
  ),
  endNoUsage: gemini([{ functionCall: { name: "lookup", args: { q: 1 } }, id: "call_1" }], {
    finishReason: "STOP",
  }),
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
    "%s: a connection that stays open ends within the second, is closed, and loses nothing",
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
      expect(held.ms).toBeGreaterThan(900);
      expect(held.ms).toBeLessThan(5_000);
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
      expect(late.ms).toBeLessThan(5_000);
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
    "%s: a caller that stops during the second still gets its own stop",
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
    // Gemini's second end event repeats the finish reason, not the tool call.
    const again = wire === vertex ? gemini([], { finishReason: "STOP" }, geminiUsage) : wire.end;
    const [single, double] = await Promise.all([
      read(wire, [wire.text, wire.end]),
      read(wire, [wire.text, wire.end, again, HOLD]),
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
    expect(ms).toBeLessThan(5_000);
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

describe("a process that is busy past the second", { timeout: 20_000 }, () => {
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
        res.write(${JSON.stringify(completions.text + completions.endNoUsage)});
        setTimeout(() => res.write(${JSON.stringify(completions.lateUsage)}), 500);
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
      const provider = new ChatCompletionsCompatibleProvider({
        id: "c",
        model: "m",
        baseUrl: `http://127.0.0.1:${output[0]!.trim()}/v1`,
        apiKey: "k",
      });
      let response: ModelResponse | undefined;
      for await (const event of provider.stream(request())) {
        // The end event has been taken in, and the wait for more has begun, when the process stops for 1.5 seconds.
        if (
          event.kind === "model.stream.raw" &&
          JSON.stringify(event.raw).includes('"finish_reason":"tool_calls"')
        ) {
          setTimeout(
            () =>
              setImmediate(() =>
                Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1_500),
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
