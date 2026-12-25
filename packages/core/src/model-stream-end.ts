/**
 * model-stream-end.ts: a model's answer is whole at the vendor's own end event, not when the connection closes.
 *
 * Some gateways and proxies keep the connection open long after that event, and a run that waits for the close shows a
 * finished answer as still working. So the built-in Responses, Chat Completions, Anthropic and native Gemini streams
 * read on for at most one second after it, for what some servers send late (usage in an event of its own, `[DONE]`),
 * and then close the connection. A stream that has not sent its end event is read as before, for as long as it takes.
 *
 * `response.completed` and `message_stop` are such end events. When another response, message or output item follows one
 * within that second, the answer goes on to its next end event: a gateway that runs tools itself, as the LiteLLM proxy
 * does with MCP servers, sends each round of the model with an end event of its own.
 *
 * A Chat Completions `finish_reason` and a Gemini `finishReason` alone are not: some servers send one with the first of
 * several tool calls, with every piece of text, ahead of a tool call, or on an empty first chunk while the model still
 * thinks. {@link ChatAnswerEnd} and {@link GeminiAnswerEnd} say when one of them can be believed.
 */
import type { JsonObject, JsonValue } from "./types.js";

/** How long a whole answer waits for more, in milliseconds. */
const AFTER_ANSWER_END_MS = 1_000;

/** How long a stream waits for its next event once its answer looks whole but may still go on, in milliseconds. */
const AFTER_UNSURE_END_MS = 30_000;

/** How long bytes that are already there are still taken in once a wait is over, in milliseconds. */
const READY_BYTES_MS = 250;

/** `true`: the answer is whole. `"unsure"`: it has a finish reason, and more may follow. `false`: it goes on. */
export type AnswerEnded = boolean | "unsure";

/**
 * The events that `read` finds in `body`, but once `ended()` is true the stream is over one second later, or when it breaks
 * off, whichever comes first. While `ended()` is `"unsure"` it is over after 30 seconds without an event, and a break
 * is a cut answer. `ended` is asked before each read, so after the caller has taken every event so far.
 * `read` is an argument because the module that has it imports this one.
 */
export async function* readAnswerEvents<Context>(
  read: (
    body: ReadableStream<Uint8Array>,
    signal: AbortSignal | undefined,
    context: Context,
  ) => AsyncIterable<string>,
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal | undefined,
  context: Context,
  ended: () => AnswerEnded,
): AsyncIterable<string> {
  const answer = answerBody(body, ended);
  for await (const data of read(answer.body, signal, context)) {
    // What the reader still holds when the answer is cut off here is an event without its closing blank line.
    if (answer.cutOff() && !isWholeJson(data)) return;
    yield data;
    answer.eventTaken();
  }
}

/** `body`, closed as {@link readAnswerEvents} says; `cutOff()` is true when that happened before its own end. */
function answerBody(body: ReadableStream<Uint8Array>, ended: () => AnswerEnded) {
  const reader = body.getReader();
  let lastEvent = performance.now();
  let wholeSince: number | undefined;
  let overdueSince: number | undefined;
  let cutOff = false;

  /** When to stop waiting for the next bytes, if at all. */
  const deadline = (end: AnswerEnded): number | undefined => {
    wholeSince = end === true ? (wholeSince ?? performance.now()) : undefined;
    if (wholeSince !== undefined) return wholeSince + AFTER_ANSWER_END_MS;
    return end === "unsure" ? lastEvent + AFTER_UNSURE_END_MS : undefined;
  };

  const next = async (waitUntil: number | undefined) => {
    if (waitUntil === undefined) return reader.read();
    // A server that never pauses always has bytes ready, so they are taken in for a moment only.
    const now = performance.now();
    overdueSince = now > waitUntil ? (overdueSince ?? now) : undefined;
    if (overdueSince !== undefined && now - overdueSince > READY_BYTES_MS) return undefined;
    return readBefore(reader, waitUntil);
  };

  const bounded = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        const end = ended();
        try {
          const read = await next(deadline(end));
          if (read !== undefined && !read.done) {
            controller.enqueue(read.value);
            return;
          }
          if (read === undefined) {
            cutOff = true;
            // Not awaited: a body that wraps another may settle its cancel only when the server speaks again.
            void reader.cancel().catch(() => undefined);
          }
          controller.close();
        } catch (error) {
          // A connection that breaks after the end event broke after a whole answer.
          if (end !== true) throw error;
          cutOff = true;
          controller.close();
        }
      },
      cancel: (reason) => reader.cancel(reason),
    },
    { highWaterMark: 0 },
  );
  return {
    body: bounded,
    cutOff: () => cutOff,
    eventTaken: () => {
      lastEvent = performance.now();
      // The end of a further round may come in the same read as its beginning: it has a second of its own.
      if (ended() !== true) wholeSince = undefined;
    },
  };
}

/** The next read, or `undefined` when nothing came before `deadline`. Bytes that are already there win. */
async function readBefore(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  deadline: number,
): Promise<ReadableStreamReadResult<Uint8Array> | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<undefined>((resolve) => {
    // setImmediate: a process that was busy past the deadline first takes in what reached the socket meanwhile.
    timer = setTimeout(
      () => setImmediate(() => resolve(undefined)),
      Math.max(0, deadline - performance.now()),
    );
  });
  try {
    return await Promise.race([reader.read(), late]);
  } finally {
    clearTimeout(timer);
  }
}

function isWholeJson(data: string): boolean {
  try {
    JSON.parse(data);
    return true;
  } catch {
    return false;
  }
}

/** The fields of a Chat Completions delta that belong to the answer itself, and not to the thoughts before it. */
const ANSWER_FIELDS: ReadonlySet<string> = new Set(["content", "refusal", "tool_calls", "images"]);

/**
 * Where a Chat Completions answer stands. Until its first text or tool call it goes on, whatever finish reason, usage or
 * thoughts have come. After that it is whole when every choice it showed has sent its `finish_reason` and the usage has
 * come, on chunks that hold nothing of the answer; without the usage it is unsure. An empty or `"null"`
 * `finish_reason`, which some servers put on every chunk, is none. A server that sends a piece of the answer with a
 * `finish_reason`, or after it, does not mean the end by it: then only a chunk with the usage and no choice ends the
 * answer, besides `[DONE]` and the end of the stream. Usage beside a choice is no sign of the end either on a server
 * that has already sent some with a piece of the answer.
 */
export class ChatAnswerEnd {
  private readonly finished = new Map<number, boolean>();
  private answered = false;
  private misleading = false;
  private usageAlongAnswer = false;
  /** The last usage since the last piece of the answer: in a chunk of its own, or beside an empty choice. */
  private usage: "alone" | "beside a choice" | undefined;

  get reached(): AnswerEnded {
    if (!this.answered || ![...this.finished.values()].every(Boolean)) return false;
    if (this.usage === "alone") return true;
    if (this.misleading) return false;
    return this.usage !== undefined && !this.usageAlongAnswer ? true : "unsure";
  }

  /** Takes a chunk in and returns its choices. */
  accept(chunk: JsonObject): readonly JsonValue[] {
    const choices = Array.isArray(chunk.choices) ? chunk.choices : [];
    let holdsAnswer = false;
    for (const choice of choices) {
      if (!isJsonObject(choice)) continue;
      const index = typeof choice.index === "number" ? choice.index : 0;
      const reason = choice.finish_reason;
      const finished =
        this.finished.get(index) === true ||
        (typeof reason === "string" && reason !== "" && reason !== "null");
      this.finished.set(index, finished);
      for (const [key, value] of Object.entries(isJsonObject(choice.delta) ? choice.delta : {})) {
        if (key === "role" || !holdsSomething(value)) continue;
        holdsAnswer = true;
        if (ANSWER_FIELDS.has(key)) this.answered = true;
        if (finished) this.misleading = true;
      }
    }
    const usage = countsTokens(chunk.usage);
    if (holdsAnswer) {
      this.usage = undefined;
      if (usage) this.usageAlongAnswer = true;
    } else if (usage) this.usage = choices.length === 0 ? "alone" : "beside a choice";
    return choices;
  }
}

/**
 * Where a native Gemini answer stands. It is whole when the prompt was refused. Until its first text or function call it
 * goes on, whatever finish reason, usage or thoughts have come. After that it is whole when its `finishReason` has come,
 * and after its last piece the usage, in a chunk that holds nothing of it; with only a `finishReason` it is unsure.
 * Usage is no sign of the end on a server that has already sent some with a piece of the answer. Once more of the answer
 * follows its `finishReason`, only the end of the stream ends it.
 */
export class GeminiAnswerEnd {
  private answered = false;
  private finished = false;
  private misleading = false;
  private refused = false;
  private usageAlongAnswer = false;
  private usage = false;

  get reached(): AnswerEnded {
    if (this.refused) return true;
    if (!this.answered || !this.finished || this.misleading) return false;
    return this.usage && !this.usageAlongAnswer ? true : "unsure";
  }

  /** Takes a chunk in and returns its candidates. */
  accept(chunk: JsonObject): readonly JsonValue[] {
    const candidates = Array.isArray(chunk.candidates) ? chunk.candidates : [];
    if (isJsonObject(chunk.promptFeedback) && typeof chunk.promptFeedback.blockReason === "string")
      this.refused = true;
    const parts = candidates
      .flatMap((candidate) =>
        isJsonObject(candidate) &&
        isJsonObject(candidate.content) &&
        Array.isArray(candidate.content.parts)
          ? candidate.content.parts
          : [],
      )
      .filter(isAnswerPart);
    const holdsAnswer = parts.length > 0;
    if (
      parts.some((part) => part.thought !== true && holdsSomething(part.text ?? part.functionCall))
    )
      this.answered = true;
    const usage = countsTokens(chunk.usageMetadata);
    if (holdsAnswer) {
      if (this.finished) this.misleading = true;
      if (usage) this.usageAlongAnswer = true;
    }
    if (
      candidates.some(
        (candidate) => isJsonObject(candidate) && typeof candidate.finishReason === "string",
      )
    )
      this.finished = true;
    this.usage = !holdsAnswer && (this.usage || usage);
    return candidates;
  }
}

/** True for a Gemini part with something of the answer: more than the signature of the thoughts before it. */
function isAnswerPart(part: JsonValue): part is JsonObject {
  return (
    isJsonObject(part) &&
    Object.entries(part).some(([key, value]) => key !== "thoughtSignature" && holdsSomething(value))
  );
}

/** True for usage with a token in it. Some servers send usage without any count, or all zeros, before the real one. */
function countsTokens(usage: unknown): boolean {
  return (
    isJsonObject(usage) &&
    Object.values(usage).some((count) => typeof count === "number" && count > 0)
  );
}

/** True for a value that is not empty, and not a list or an object of empty values either. */
function holdsSomething(value: unknown): boolean {
  if (typeof value === "object" && value !== null) return Object.values(value).some(holdsSomething);
  return value !== undefined && value !== null && value !== "";
}

function isJsonObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
