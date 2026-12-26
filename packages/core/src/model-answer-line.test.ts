/** Which answers a limit of time ends: words keep one alive, signs of life do not, and a call that got only those is sent once. */
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { encodeAwsEventStreamMessage } from "./aws-event-stream.js";
import {
  answerLine,
  isHeldOpen,
  isWordOfAnswer,
  leftOfSilence,
  openAnswerLine,
  startAnswerClock,
  watchBlanks,
} from "./model-answer-line.js";
import { createRetryingModelProvider, isModelTransportFinal } from "./model-retry.js";
import {
  AnthropicMessagesProvider,
  ChatCompletionsCompatibleProvider,
  createProviderFromModel,
  withModelProviderOperationDeadline,
} from "./models.js";
import { streamModelResponse } from "./streaming.js";
import {
  OMEGA_MODEL_PROVIDER_PHYSICAL_MAP,
  type ModelProvider,
  type ModelRequest,
  type ModelStreamEvent,
} from "./types.js";

/** Core's own; the clients of Omega put their defaults in it. */
const nobodysLimits = (globalThis as Record<symbol, unknown>)[
  Symbol.for("omega.model-call.limits-nobody-set")
] as Set<number>;
const NOBODYS = 261;
const LIMITS = { totalTimeoutMs: 260, timeoutMs: 5_000 } as const;
const HELD = "the provider only held the request open";
const NO_WORD = `${HELD}, without a word of an answer.`;
const request = {
  agent: { id: "a", name: "A", instructions: "Answer.", model: "m" },
  messages: [{ role: "user", content: "Hello?" }],
  tools: [],
} as unknown as ModelRequest;

const piece = (delta: object, end: string | null = null): string =>
  `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", model: "m", choices: [{ index: 0, delta, finish_reason: end }] })}\n\n`;
const WORD = piece({ role: "assistant", content: "word " });
const ALIVE = ": keep-alive\n\n";
const END = `${piece({}, "stop")}data: [DONE]\n\n`;

const closing: (() => void)[] = [];
afterEach(() => {
  nobodysLimits.clear();
  for (const close of closing.splice(0)) close();
});

/** Sends each of `parts` as often as it says, one every 30 ms; `end` closes the answer, and without it the line stays open. */
async function server(parts: readonly (readonly [text: string, times: number])[], end?: string) {
  let requests = 0;
  const texts = parts.flatMap(([text, times]) => Array.from({ length: times }, () => text));
  const http = createServer((incoming, reply: ServerResponse) => {
    requests += 1;
    incoming.resume();
    const isJson = texts[0] === "\n";
    reply.writeHead(200, { "content-type": isJson ? "application/json" : "text/event-stream" });
    let sent = 0;
    const timer = setInterval(() => {
      const text = texts[sent];
      sent += 1;
      if (text !== undefined) reply.write(text);
      else {
        clearInterval(timer);
        if (end !== undefined) reply.end(end);
      }
    }, 30);
    reply.on("close", () => clearInterval(timer));
  });
  await new Promise<void>((ready) => http.listen(0, "127.0.0.1", ready));
  closing.push(() => {
    http.closeAllConnections();
    http.close();
  });
  const baseUrl = `http://127.0.0.1:${String((http.address() as AddressInfo).port)}/v1`;
  return { baseUrl, requests: () => requests };
}
const FOR_EVER = 1_000;

/** As a chat has it: whatever failed before any output may be sent again. */
const retrying = (inner: ModelProvider): ModelProvider =>
  createRetryingModelProvider(inner, {
    maxRetries: 3,
    baseDelayMs: 1,
    maxDelayMs: 2,
    isAdditionalReplaySafe: () => true,
  });
const chat = (baseUrl: string, more = {}): ModelProvider =>
  retrying(
    new ChatCompletionsCompatibleProvider({
      id: "queue",
      apiKey: "k",
      model: "m",
      baseUrl,
      ...LIMITS,
      ...more,
    }),
  );
/** As the full-screen chat has it. */
const forSilence = (provider: ModelProvider, ms: number): ModelProvider =>
  withModelProviderOperationDeadline(
    Object.defineProperty(provider, Symbol.for("omega.model-call.deadline-for-silence"), {
      value: true,
    }),
    ms,
  );

async function read(provider: ModelProvider) {
  let text = "";
  const startedAt = performance.now();
  try {
    for await (const event of provider.stream!(request) as AsyncIterable<ModelStreamEvent>)
      if (event.kind === "model.stream.delta" && typeof event.content === "string")
        text += event.content;
  } catch (error) {
    return { error: error as Error, text, ms: performance.now() - startedAt };
  }
  return { error: undefined, text, ms: performance.now() - startedAt };
}

describe("a request that the provider only holds open", () => {
  it.each([
    ["a comment, as DeepSeek sends in its queue", ALIVE],
    ["another comment, as OpenRouter does", ": OPENROUTER PROCESSING\n\n"],
    ["empty pieces of an answer", piece({ role: "assistant", content: "", reasoning: null })],
  ])("is sent once, whoever set the limit: %s", async (_name, sign) => {
    nobodysLimits.add(NOBODYS);
    for (const totalTimeoutMs of [260, NOBODYS]) {
      const { baseUrl, requests } = await server([[sign, FOR_EVER]]);
      const { error } = await read(chat(baseUrl, { totalTimeoutMs }));
      expect(error?.name).toBe("TimeoutError");
      expect(error?.message).toContain(
        `the model call ran for ${totalTimeoutMs} ms (totalTimeoutMs, the wall-clock limit)`,
      );
      expect(error?.message).toContain(NO_WORD);
      expect(isModelTransportFinal(error)).toBe(true);
      expect(requests()).toBe(1);
    }
  });

  it("is sent once by Anthropic's ping, before and after the message began", async () => {
    const ping = 'event: ping\ndata: {"type":"ping"}\n\n';
    const begun =
      'event: message_start\ndata: {"type":"message_start","message":{"id":"m1","type":"message","role":"assistant","content":[],"model":"m","stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":3,"output_tokens":0}}}\n\n';
    for (const before of [0, 1]) {
      const { baseUrl, requests } = await server([
        [begun, before],
        [ping, FOR_EVER],
      ]);
      const provider = new AnthropicMessagesProvider({
        id: "queue",
        token: () => "k",
        model: "m",
        baseUrl,
        ...LIMITS,
      });
      expect((await read(retrying(provider))).error?.message).toContain(NO_WORD);
      expect(requests()).toBe(1);
    }
  });

  it("is sent once without a stream too, where empty lines come", async () => {
    const { baseUrl, requests } = await server([["\n", FOR_EVER]]);
    const failure = await chat(baseUrl)
      .generate(request)
      .then(String, (error: Error) => error.message);
    expect(failure).toContain(NO_WORD);
    expect(requests()).toBe(1);
  });

  it("is answered when its turn comes before the limit", async () => {
    const { baseUrl, requests } = await server(
      [
        [ALIVE, 4],
        [WORD, 1],
      ],
      END,
    );
    expect(await read(chat(baseUrl))).toMatchObject({ error: undefined, text: "word " });
    expect(requests()).toBe(1);
  });
});

describe("an answer that still comes in", () => {
  it("is not cut by a limit that nobody set, whether text, a thought or a tool call comes", async () => {
    nobodysLimits.add(NOBODYS);
    const call = (args: string): object => ({
      tool_calls: [{ index: 0, function: { arguments: args } }],
    });
    for (const [first, more] of [
      [{ content: "a " }, { content: "b " }],
      [{ reasoning_content: "h" }, { reasoning_content: "m" }],
      [
        {
          tool_calls: [
            { index: 0, id: "c1", type: "function", function: { name: "look", arguments: "{" } },
          ],
        },
        call(" "),
      ],
    ] as const) {
      const isCall = "tool_calls" in first;
      const { baseUrl, requests } = await server(
        [
          [piece(first), 1],
          [piece(more), 25],
          [piece(isCall ? call("}") : { content: "word" }), 1],
        ],
        END,
      );
      const { error, text, ms } = await read(chat(baseUrl, { totalTimeoutMs: NOBODYS }));
      expect(error?.message).toBeUndefined();
      expect(text.endsWith("word")).toBe(!isCall);
      expect(ms).toBeGreaterThan(2 * NOBODYS);
      expect(requests()).toBe(1);
    }
  });

  it("is cut by a limit that a person set, and is not said to be held open", async () => {
    const { baseUrl, requests } = await server([[WORD, FOR_EVER]]);
    const { error, text } = await read(chat(baseUrl));
    expect(text).toContain("word");
    expect(error?.message).toContain(
      "the model call ran for 260 ms (totalTimeoutMs, the wall-clock limit). To let",
    );
    expect(isHeldOpen(error)).toBe(false);
    expect(requests()).toBe(1);
  });

  it("that stops, with signs of life after it, ends when the limit has passed since the last word, and once", async () => {
    nobodysLimits.add(NOBODYS);
    const { baseUrl, requests } = await server([
      [WORD, 12],
      [ALIVE, FOR_EVER],
    ]);
    const { error, text, ms } = await read(chat(baseUrl, { totalTimeoutMs: NOBODYS }));
    expect(text).toBe("word ".repeat(12));
    expect(error?.message).toContain(
      `the model call got no more of its answer for ${NOBODYS} ms (totalTimeoutMs, the wall-clock limit), and ${HELD}.`,
    );
    expect(ms).toBeGreaterThan(12 * 30 + NOBODYS - 20);
    expect(isModelTransportFinal(error)).toBe(true);
    expect(requests()).toBe(1);
  });
});

it("a run whose provider has no retry around it has the same rules", async () => {
  nobodysLimits.add(NOBODYS);
  const bare = (baseUrl: string): ModelProvider => {
    const provider = new ChatCompletionsCompatibleProvider({
      id: "queue",
      apiKey: "k",
      model: "m",
      baseUrl,
      totalTimeoutMs: NOBODYS,
    });
    return {
      id: "queue",
      supports: provider.supports,
      generate: (of) => provider.generate(of),
      stream: (of) => streamModelResponse(provider, of),
    };
  };
  const long = await server([[WORD, 25]], END);
  expect(await read(bare(long.baseUrl))).toMatchObject({
    error: undefined,
    text: "word ".repeat(25),
  });
  const { error } = await read(bare((await server([[ALIVE, FOR_EVER]])).baseUrl));
  expect(error?.message).toContain(NO_WORD);
});

it("a call that got no byte is sent again, as before", async () => {
  const { baseUrl, requests } = await server([]);
  const { error } = await read(chat(baseUrl, { firstByteTimeoutMs: 0, streamIdleTimeoutMs: 0 }));
  expect(isHeldOpen(error)).toBe(false);
  expect(requests()).toBe(4);
});

describe("the operation deadline of the full-screen chat", () => {
  const limits = { totalTimeoutMs: NOBODYS * 4 };

  it("waits through a queue and a long answer, and ends silence", async () => {
    nobodysLimits.add(limits.totalTimeoutMs);
    const { baseUrl } = await server(
      [
        [ALIVE, 12],
        [WORD, 12],
      ],
      END,
    );
    const whole = await read(forSilence(chat(baseUrl, limits), 150));
    expect(whole).toMatchObject({ error: undefined, text: "word ".repeat(12) });
    expect(whole.ms).toBeGreaterThan(600);

    const dead = await server([[WORD, 12]]);
    const { error, text, ms } = await read(forSilence(chat(dead.baseUrl, limits), 150));
    expect(text).toBe("word ".repeat(12));
    expect(error?.name).toBe("ModelProviderOperationDeadlineError");
    expect(ms).toBeGreaterThan(12 * 30 + 130);
    expect(dead.requests()).toBe(1);
  });

  it("leaves the end to the limit of the call while only signs of life come", async () => {
    const { baseUrl, requests } = await server([[ALIVE, FOR_EVER]]);
    const { error } = await read(forSilence(chat(baseUrl), 150));
    expect(error?.message).toContain(NO_WORD);
    expect(requests()).toBe(1);
  });

  it("keeps the rule when a host puts another provider below it", async () => {
    const { baseUrl } = await server(
      [
        [ALIVE, 12],
        [WORD, 1],
      ],
      END,
    );
    const below = forSilence(chat(baseUrl, limits), 150);
    const mapped = below[OMEGA_MODEL_PROVIDER_PHYSICAL_MAP]!(() => chat(baseUrl, limits));
    expect(await read(mapped)).toMatchObject({ error: undefined, text: "word " });
  });

  it("counts from the request for everybody else", async () => {
    const { baseUrl } = await server([[WORD, 12]], END);
    const { error } = await read(withModelProviderOperationDeadline(chat(baseUrl), 150));
    expect(error?.name).toBe("ModelProviderOperationDeadlineError");
  });

  it("ends a provider without bytes, such as a program, that says things of itself for 11 minutes and no word", () => {
    const now = performance.now();
    const minutes = (n: number): number => now - n * 60_000;
    const left = (line: object, since: number): number =>
      leftOfSilence(line, minutes(since), 300_000);
    expect(left({ aliveAt: minutes(1) }, 10.5)).toBeCloseTo(30_000, -3);
    expect(left({ aliveAt: minutes(1) }, 12)).toBe(0);
    expect(left({ aliveAt: minutes(1), wordAt: minutes(2) }, 50)).toBeCloseTo(240_000, -3);
    expect(left({ aliveAt: minutes(6) }, 6)).toBe(0);
    // The call has its own limit, which a person may have set to an hour.
    expect(left({ aliveAt: minutes(1), isTimed: true }, 50)).toBeCloseTo(240_000, -3);
  });
});

describe("the line of an answer", () => {
  it("is written in every line around it, and is only open while the call works", async () => {
    const outer = openAnswerLine();
    const seen: unknown[] = [];
    const events = outer.run(() =>
      openAnswerLine().read(async function* () {
        seen.push(answerLine()?.outer === outer.line);
        yield { kind: "model.stream.delta", content: "" };
        yield { kind: "model.stream.delta", content: "x" };
      }),
    );
    for await (const event of {
      [Symbol.asyncIterator]: () => outer.run(() => events[Symbol.asyncIterator]()),
    }) {
      seen.push([event.content, outer.line.wordAt !== undefined, answerLine()]);
    }
    expect(outer.line.aliveAt).toBeDefined();
    expect(seen.slice(1)).toEqual([
      ["", false, undefined],
      ["x", true, undefined],
    ]);
  });
});

it("an answer that is not wanted any more is given back at once, also while nothing comes", async () => {
  let isGivenBack = false;
  const silent: AsyncIterable<unknown> = {
    [Symbol.asyncIterator]: () => ({
      next: () => new Promise(() => undefined),
      return: async () => {
        isGivenBack = true;
        return { done: true, value: undefined };
      },
    }),
  };
  const events = openAnswerLine()
    .read(() => silent)
    [Symbol.asyncIterator]();
  void events.next();
  await events.return?.();
  expect(isGivenBack).toBe(true);
});

it("a tool call that is being written keeps an answer alive on Bedrock, whose provider shows it only in its frames", async () => {
  const event = (type: string, payload: object): Uint8Array =>
    encodeAwsEventStreamMessage({
      headers: { ":message-type": "event", ":event-type": type },
      payload: JSON.stringify(payload),
    });
  const start = { toolUse: { toolUseId: "t", name: "file_write" } };
  const frames = [
    event("messageStart", { role: "assistant" }),
    event("contentBlockStart", { contentBlockIndex: 0, start }),
    event("contentBlockDelta", { contentBlockIndex: 0, delta: { toolUse: { input: "{" } } }),
  ];
  const provider = createProviderFromModel("bedrock:anthropic.claude-sonnet-5-v1:0", {
    env: { AWS_BEARER_TOKEN_BEDROCK: "stand-in", AWS_REGION: "us-east-1" },
    retry: false,
    fetch: (async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            const next = frames.shift();
            if (next === undefined) controller.close();
            else controller.enqueue(next);
          },
        }),
        { headers: { "content-type": "application/vnd.amazon.eventstream" } },
      )) as unknown as typeof fetch,
  });
  const { line, read: readWithin } = openAnswerLine();
  const words: boolean[] = [];
  const reading = async (): Promise<void> => {
    for await (const _event of readWithin(() => provider.stream!(request)))
      words.push(line.wordAt !== undefined);
  };
  await expect(reading()).rejects.toThrow();
  expect(words).toEqual([false, true, true]);
});

describe("what counts as a word", () => {
  const raw = (frame: object): unknown => ({ kind: "model.stream.raw", raw: frame });

  it.each<[string, unknown]>([
    ["text", { kind: "model.stream.delta", content: "a" }],
    ["a thought", { kind: "model.stream.reasoning", content: "a" }],
    ["a piece of a tool call", { kind: "model.stream.tool_call_delta", toolCallDelta: {} }],
    [
      "a thought in the frame of a gateway",
      raw({
        choices: [
          { delta: { content: "", reasoning_details: [{ type: "reasoning.text", text: "a" }] } },
        ],
      }),
    ],
    [
      "a search that the provider runs",
      raw({ type: "response.web_search_call.searching", output_index: 0 }),
    ],
    [
      "a block that begins",
      raw({
        type: "content_block_start",
        index: 0,
        content_block: { type: "thinking", thinking: "" },
      }),
    ],
    [
      "a tool call that is being written on Bedrock",
      raw({
        contentBlockDelta: { contentBlockIndex: 0, delta: { toolUse: { input: "{" } } },
      }),
    ],
    [
      "a block that begins on Bedrock",
      raw({ contentBlockStart: { contentBlockIndex: 0, start: {} } }),
    ],
    [
      "code that Google runs",
      raw({
        candidates: [{ content: { role: "model", parts: [{ executableCode: { code: "1" } }] } }],
      }),
    ],
  ])("%s is one", (_name, event) => {
    expect(isWordOfAnswer(event)).toBe(true);
  });

  it.each<[string, unknown]>([
    ["an empty text", { kind: "model.stream.delta", content: "" }],
    [
      "the role alone",
      raw({
        choices: [{ delta: { role: "assistant", content: "", reasoning: null, tool_calls: [] } }],
      }),
    ],
    ["a ping", raw({ type: "ping" })],
    [
      "a response in the queue",
      raw({ type: "response.queued", response: { id: "r", status: "queued" } }),
    ],
    [
      "an empty piece of a block",
      raw({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "" } }),
    ],
    ["Omega's own event", { kind: "model.stream.started" }],
    ["nothing", undefined],
    [
      "an empty piece on Bedrock",
      raw({ contentBlockDelta: { contentBlockIndex: 0, delta: { text: "" } } }),
    ],
    ["the opening of an answer on Bedrock", raw({ messageStart: { role: "assistant" } })],
    [
      "an empty part of Gemini",
      raw({ candidates: [{ content: { role: "model", parts: [{ text: "" }] } }] }),
    ],
  ])("%s is none", (_name, event) => {
    expect(isWordOfAnswer(event)).toBe(false);
  });

  const isBlankAfter = (...parts: readonly string[]): boolean => {
    const watch = watchBlanks();
    for (const part of parts) watch.take(new TextEncoder().encode(part));
    return watch.isBlank();
  };

  it("in the bytes of an answer without a stream, blanks and comments are none, also when one is cut in two", () => {
    expect(isBlankAfter("\n", "  \r\n", ": wait", " a while: {}\n\n")).toBe(true);
    expect(isBlankAfter(":", "x\r", ":y")).toBe(true);
    expect(isBlankAfter("\n", ": wait\n", "\t:")).toBe(false);
    expect(isBlankAfter(": wait\n", '{"id":1')).toBe(false);
    expect(isBlankAfter("data: {}")).toBe(false);
  });

  it("no byte at all is no sign of life", () => {
    expect(isHeldOpen(startAnswerClock(5, undefined).ended())).toBe(false);
  });
});
