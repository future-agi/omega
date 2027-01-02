import {
  ModelProviderHttpError,
  type ModelProvider,
  type ModelRequest,
  type ModelStreamEvent,
} from "@omega/core";
import { describe, expect, it } from "vitest";
import { keepRoomForQuestion } from "./answer-room.js";

const TOO_LONG = (window: number, question: number, answer: number) =>
  `This model's maximum context length is ${window} tokens. However, you requested ${question + answer} tokens (${question} of text input, ${answer} in the output).`;

interface More {
  /** The first message of the conversation. */
  readonly opening?: string;
  readonly signal?: AbortSignal;
}

/** A server whose window holds question and answer together. `tokens` is how it counts a question of so many characters. */
function server(
  window: number,
  options: {
    /** The window that the chat knows; undefined: none. */
    readonly known?: number;
    readonly tokens?: (chars: number) => number;
    readonly refuse?: (request: ModelRequest) => Error | undefined;
    /** Says so much before it refuses. */
    readonly first?: string;
    /** The Future AGI gateway. */
    readonly managed?: boolean;
    /** Tells how many tokens the question had. */
    readonly tells?: boolean;
    /** Told when the service does not know the setting. */
    readonly takesNoLimit?: () => void;
  } = {},
) {
  const asked: (number | undefined)[] = [];
  const count = options.tokens ?? ((chars: number) => Math.ceil(chars / 4));
  const check = (request: ModelRequest) => {
    asked.push(request.maxOutputTokens);
    const question = count(request.messages.reduce((sum, { content }) => sum + content.length, 0));
    const error =
      options.refuse?.(request) ??
      (question + (request.maxOutputTokens ?? 1) > window
        ? new ModelProviderHttpError(
            TOO_LONG(window, question, request.maxOutputTokens ?? 1),
            400,
            undefined,
          )
        : undefined);
    if (error !== undefined) throw error;
    const usage = { inputTokens: question, outputTokens: 3 };
    return { content: "Hello there.", ...(options.tells === true ? { usage } : {}) };
  };
  const leaf: ModelProvider = {
    id: "strict",
    supports: ["text"],
    ...(options.managed === true ? { billingSource: "managed" as const } : {}),
    ...(options.known === undefined
      ? {}
      : { limits: { contextTokens: { value: options.known, source: "inferred" } } }),
    async generate(request) {
      return check(request);
    },
    async *stream(request): AsyncIterable<ModelStreamEvent> {
      yield { kind: "model.stream.started" };
      if (options.first !== undefined) yield { kind: "model.stream.delta", content: options.first };
      yield { kind: "model.stream.completed", response: check(request) };
    },
  };
  keepRoomForQuestion(leaf, options.takesNoLimit);
  const request = (chars: number, maxOutputTokens?: number, more: More = {}): ModelRequest =>
    ({
      agent: { id: "omega-chat" },
      messages: [
        { role: "user", content: more.opening ?? "hello" },
        { role: "user", content: "a".repeat(chars - (more.opening ?? "hello").length) },
      ],
      tools: [],
      ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
      ...(more.signal === undefined ? {} : { signal: more.signal }),
    }) as unknown as ModelRequest;
  return {
    asked,
    generate: async (chars: number, limit?: number, more?: More) =>
      (await leaf.generate(request(chars, limit, more))).content,
    stream: async (chars: number, limit?: number) => {
      const kinds: string[] = [];
      for await (const event of leaf.stream!(request(chars, limit))) kinds.push(event.kind);
      return kinds;
    },
  };
}

describe("a limit for the answer beside the question", () => {
  it("is sent as it was set while both fit, and a call without one is not touched", async () => {
    const { asked, generate } = server(131_072, { known: 131_072 });
    await generate(40_000, 64_000);
    await generate(40_000);
    expect(asked).toEqual([64_000, undefined]);
  });

  it("is what the window leaves where that is known, so no message is refused", async () => {
    const { asked, generate, stream } = server(16_384, { known: 16_384 });
    // A limit as large as the window, and a question of 7,500 tokens.
    expect(await generate(30_000, 16_384)).toBe("Hello there.");
    expect(await stream(30_000, 16_384)).toContain("model.stream.completed");
    const left = Math.floor(16_384 - 7_500 * 1.1) - 64;
    expect(asked).toEqual([left, left]);
    // A chat that outgrows a modest limit.
    const long = server(131_072, { known: 131_072 });
    await long.generate(280_000, 64_000);
    expect(long.asked).toEqual([Math.floor(131_072 - 70_000 * 1.1) - 64]);
  });

  it("is never left out for Omega's own estimate, which can be far too high", async () => {
    // Code with much space in it: six characters a token.
    const { asked, generate } = server(16_384, {
      known: 16_384,
      tokens: (chars) => Math.ceil(chars / 6),
    });
    // So little room can be the estimate's fault: the server is asked, for a refusal costs nothing and a cut answer does.
    await generate(60_000, 9_000);
    await generate(70_000, 2_000);
    await generate(50_000, 9_000);
    expect(asked).toEqual([9_000, undefined, 2_000, 16_384 - 12_500 - 1_250 - 64]);
  });

  it("is not refused at every message where the estimate is right", async () => {
    const { asked, generate } = server(16_384, { known: 16_384 });
    await generate(61_000, 9_000);
    await generate(62_000, 9_000);
    expect(asked).toEqual([9_000, undefined, undefined]);
  });

  it("follows what the service counted for this conversation", async () => {
    const { asked, generate, stream } = server(16_384, {
      known: 16_384,
      tokens: (chars) => Math.ceil(chars / 6),
      tells: true,
    });
    await generate(60_000, 9_000);
    await stream(60_000, 9_000);
    await generate(60_000, 9_000, { opening: "another one" });
    const left = 16_384 - 10_000 - 200 - 64;
    expect(asked).toEqual([9_000, undefined, left, 9_000, undefined]);
  });

  it("reserves tokens for the managed request without resending it", async () => {
    const { asked, generate } = server(16_384, { known: 16_384, managed: true });
    await generate(8_000, 16_384);
    // The server counts four characters per token. Keep a buffer without reserving a token per byte.
    expect(asked[0]).toBeLessThan(16_384 - 2_000);
    expect(asked[0]).toBeGreaterThan(13_000);
    await generate(20_000, 16_384);
    await expect(generate(63_000, 9_000)).rejects.toThrow("maximum context length");
    expect(asked).toHaveLength(3);
    expect(asked[1]).toBeGreaterThan(9_000);
    expect(asked[1]).toBeLessThan(16_384 - 5_000);
    expect(asked[2]).toBe(1_024);
    const unknown = server(1_000_000, { managed: true });
    await unknown.generate(4_000, 9_000);
    await unknown.generate(4_000, 900_000);
    expect(unknown.asked[0]).toBe(9_000);
    expect(unknown.asked[1]).toBeLessThan(200_000);
  });

  it("is left out once a server has refused it, at once from then on, until the chat is shorter", async () => {
    for (const known of [undefined, 1_000_000]) {
      const { asked, generate, stream } = server(16_384, known === undefined ? {} : { known });
      expect(await generate(30_000, 16_384)).toBe("Hello there.");
      expect(await stream(30_400, 16_384)).toContain("model.stream.completed");
      expect(asked.splice(0)).toEqual([16_384, undefined, undefined]);
      // A shorter chat tries it again; the start of the answer is told once.
      expect(await stream(29_000, 16_384)).toEqual([
        "model.stream.started",
        "model.stream.completed",
      ]);
      expect(asked.splice(0)).toEqual([16_384, undefined]);
      expect(await generate(800, 9_000)).toBe("Hello there.");
      expect(asked).toEqual([9_000]);
    }
  });

  it("is not left out for another conversation, nor after a question that was itself too long", async () => {
    const { asked, generate } = server(131_072, {
      tokens: (chars) => (chars > 200_000 ? chars : Math.ceil(chars / 5)),
    });
    await expect(generate(210_000, 500)).rejects.toThrow("maximum context length");
    await generate(300, 500, { opening: "another one" });
    // Refused with its limit and answered without: only the same conversation, grown, goes without it.
    await generate(190_000, 96_000);
    await generate(195_000, 96_000);
    await generate(195_000, 95_000);
    await generate(195_000, 96_000, { opening: "another one" });
    expect(asked).toEqual([
      500,
      undefined,
      500,
      96_000,
      undefined,
      undefined,
      95_000,
      undefined,
      96_000,
      undefined,
    ]);
  });

  it("is left out when the server counts more tokens than the chat does", async () => {
    const { asked, generate } = server(16_384, {
      known: 16_384,
      tokens: (chars) => Math.ceil(chars / 3),
    });
    expect(await generate(30_000, 16_384)).toBe("Hello there.");
    expect(asked).toHaveLength(2);
    expect(asked[1]).toBeUndefined();
  });

  it.each([
    [400, "max_tokens is too large: 64000. This model supports at most 16384.", 16_384],
    [400, "max_tokens is too large. This model supports at most 16,384 tokens.", 16_384],
    [400, "Invalid max_tokens value, the valid range of max_tokens is [1, 8192]", 8_192],
    [422, "InternalError.Algo.InvalidParameter: Range of max_tokens should be [1, 8192]", 8_192],
    [400, "max_tokens must be in the range 1 to 8192", 8_192],
    [400, "max_tokens above 8,192 is not supported when the model thinks.", 8_192],
    [
      400,
      "Unable to submit request because it has a maxOutputTokens value of 64000 but the supported range is from 1 (inclusive) to 8193 (exclusive).",
      8_192,
    ],
    [400, "The maximum tokens you requested exceeds the model limit of 4096. Try again.", 4_096],
    [400, "input length and `max_tokens` exceed context limit: 150000 + 64000 > 200000", undefined],
    [400, "max_tokens is too large, and at most 20 images can be sent.", undefined],
    [400, "max_tokens exceeds the limit of your plan", undefined],
    [422, "Input validation error: `max_new_tokens` must be <= 4096.", undefined],
    [422, "`inputs` tokens + `max_new_tokens` must be <= 4097.", undefined],
    [422, "`inputs` tokens + `max_new_tokens` must be less than 32769.", undefined],
    // The minute and the credit say nothing about how long an answer can be, so a limit stays.
    [413, "Request too large on tokens per minute (TPM): Limit 68000, Requested 72496.", 59_504],
    [413, "This request has too many tokens.", 1_024],
    [402, "More credits, or fewer max_tokens. You can only afford 3120.", 3_120],
    [402, "This request requires fewer max_tokens.", 1_024],
  ])("after a %i that says: %s the call asks for %s", async (status, words, next) => {
    let refusals = 0;
    const { asked, generate } = server(1_000_000, {
      refuse: () =>
        (refusals += 1) > 1 ? undefined : new ModelProviderHttpError(words, status, undefined),
    });
    expect(await generate(400, 64_000)).toBe("Hello there.");
    expect(asked).toEqual([64_000, next]);
  });

  it("asks at once for the most that the service named, for every conversation, but not after a minute that was full", async () => {
    const { asked, generate } = server(1_000_000, {
      refuse: ({ maxOutputTokens = 0 }) =>
        maxOutputTokens > 8_192
          ? new ModelProviderHttpError("Range of max_tokens should be [1, 8192]", 400, undefined)
          : undefined,
    });
    await generate(400, 64_000);
    await generate(400, 64_000, { opening: "another one" });
    await generate(400, 2_000);
    expect(asked).toEqual([64_000, 8_192, 8_192, 2_000]);
    let isFull = true;
    const minute = server(1_000_000, {
      refuse: () =>
        isFull
          ? new ModelProviderHttpError("This request has too many tokens.", 413, undefined)
          : undefined,
    });
    await expect(minute.generate(400, 9_000)).rejects.toThrow("too many tokens");
    isFull = false;
    await minute.generate(400, 9_000);
    expect(minute.asked).toEqual([9_000, 1_024, 9_000]);
  });

  it.each([
    "Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead.",
    "max_tokens: Extra inputs are not permitted",
  ])("is left out in a chat, which says so once, when the service says: %s", async (words) => {
    let told = 0;
    const { asked, generate, stream } = server(1_000_000, {
      refuse: ({ maxOutputTokens }) =>
        maxOutputTokens === undefined
          ? undefined
          : new ModelProviderHttpError(words, 400, undefined),
      takesNoLimit: () => {
        told += 1;
      },
    });
    expect(await generate(400, 5_000)).toBe("Hello there.");
    expect(await stream(400, 5_000)).toContain("model.stream.completed");
    await generate(400, 5_000, { opening: "another one" });
    expect([asked, told]).toEqual([[5_000, undefined, undefined, undefined], 1]);
  });

  it("stays when the service refuses its value or the model has written, also in a chat", async () => {
    for (const words of [
      "max_tokens must be a multiple of 256",
      "max_tokens above 8,192 are not supported",
      "This model does not support max_tokens to be reached: it was reached",
    ]) {
      const { asked, generate } = server(1_000_000, {
        refuse: () => new ModelProviderHttpError(words, 400, undefined),
        takesNoLimit: () => expect.unreachable(),
      });
      await expect(generate(400, 5_000)).rejects.toThrow(words);
      expect(asked[0]).toBe(5_000);
    }
  });

  it("does not take the end of a range for a limit that is too small", async () => {
    const { asked, generate } = server(1_000_000, {
      refuse: () =>
        new ModelProviderHttpError("max_tokens must be in the range 1024 to 8192", 400, undefined),
    });
    await expect(generate(400, 500)).rejects.toThrow("range 1024 to 8192");
    expect(asked).toEqual([500]);
  });

  it.each([
    [400, "Could not finish the message because max_tokens or model output limit was reached."],
    [400, "The model has hit the max_tokens limit."],
    [400, "max_tokens exceeded during generation: at most 64000 were asked for."],
    [400, "The model used all of max_tokens while thinking."],
    [400, "exceeded max_tokens before a stop token"],
    [400, "max_completion_tokens exhausted by reasoning"],
    [400, "The answer was truncated at max_tokens."],
    [400, "finish_reason=length, max_tokens=9000"],
    [400, "max_tokens must be at least 70000."],
    [400, "Unsupported parameter: 'max_tokens'. Use 'max_completion_tokens' instead."],
    [400, "The model output exceeds the max_tokens limit."],
    [402, "Insufficient credits."],
    [413, "Request too large on tokens per minute (TPM): Limit 8000, Requested 72496."],
    [400, "Unknown parameter: 'reasoning'."],
    [401, "Incorrect API key provided."],
    [413, "Request Entity Too Large"],
    [429, "Rate limit reached for tokens per minute."],
    [500, "max_tokens"],
  ])("does not send a call again after a %i that says: %s", async (status, words) => {
    const { asked, generate, stream } = server(1_000_000, {
      refuse: () => new ModelProviderHttpError(words, status, undefined),
    });
    await expect(generate(400, 64_000)).rejects.toThrow();
    await expect(stream(400, 64_000)).rejects.toThrow();
    expect(asked).toEqual([64_000, 64_000]);
  });

  it("sends a call once more and no further, and never one whose answer has begun or that was stopped", async () => {
    const twice = server(16_384);
    await expect(twice.generate(80_000, 9_000)).rejects.toThrow("maximum context length");
    expect(twice.asked).toEqual([9_000, undefined]);
    const begun = server(16_384, { first: "Hel" });
    await expect(begun.stream(30_000, 16_384)).rejects.toThrow("maximum context length");
    expect(begun.asked).toEqual([16_384]);
    const stopped = server(16_384);
    const signal = AbortSignal.abort();
    await expect(stopped.generate(30_000, 16_384, { signal })).rejects.toThrow("maximum");
    expect(stopped.asked).toEqual([16_384]);
  });
});
