/**
 * model-stream-end.ts: a model's answer is whole at the vendor's own end event, not when the connection closes.
 *
 * Some gateways and proxies keep the connection open long after that event, and a run that waits for the close shows a
 * finished answer as still working. So the built-in Responses, Chat Completions, Anthropic and native Gemini streams
 * read on for at most one second after it, for what some servers send late (usage in an event of its own, `[DONE]`),
 * and then close the connection. A stream that has not sent its end event is read as before, for as long as it takes.
 */
import { readServerSentEventData, type SseStreamContext } from "./models.js";
import { isJsonObject } from "./native-provider-support.js";
import type { JsonObject } from "./types.js";

/** How long a whole answer waits for more, in milliseconds. */
const AFTER_ANSWER_END_MS = 1_000;

/**
 * {@link readServerSentEventData}, but once `ended()` is true the stream is over one second later, or when it breaks
 * off, whichever comes first. `ended` is asked before each read, so after the caller has taken every event so far.
 */
export async function* readAnswerEvents(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal | undefined,
  context: SseStreamContext,
  ended: () => boolean,
): AsyncIterable<string> {
  const answer = answerBody(body, ended);
  for await (const data of readServerSentEventData(answer.body, signal, context)) {
    // What the reader still holds when the answer is cut off here is the start of an event that never fully came.
    if (answer.cutOff()) return;
    yield data;
  }
}

/** `body`, closed as {@link readAnswerEvents} says; `cutOff()` is true when that happened before its own end. */
function answerBody(
  body: ReadableStream<Uint8Array>,
  ended: () => boolean,
): { readonly body: ReadableStream<Uint8Array>; readonly cutOff: () => boolean } {
  const reader = body.getReader();
  let waitUntil: number | undefined;
  let cutOff = false;
  const bounded = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        const whole = ended();
        waitUntil = whole ? (waitUntil ?? performance.now() + AFTER_ANSWER_END_MS) : undefined;
        try {
          const next =
            waitUntil === undefined ? await reader.read() : await readBefore(reader, waitUntil);
          if (next !== undefined && !next.done) {
            controller.enqueue(next.value);
            return;
          }
          if (next === undefined) {
            cutOff = true;
            // Not awaited: a body that wraps another may settle its cancel only when the server speaks again.
            void reader.cancel().catch(() => undefined);
          }
          controller.close();
        } catch (error) {
          // A connection that breaks after the end event broke after a whole answer.
          if (!whole) throw error;
          cutOff = true;
          controller.close();
        }
      },
      cancel: (reason) => reader.cancel(reason),
    },
    { highWaterMark: 0 },
  );
  return { body: bounded, cutOff: () => cutOff };
}

/** The next read, or `undefined` when nothing came before `deadline`. Bytes that are already there always win. */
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

/**
 * Whether a Chat Completions answer has ended: every choice it showed has sent its `finish_reason`. It decides when to
 * stop reading, so it is strict: an empty or `"null"` `finish_reason`, which some servers put on every chunk, is none,
 * and once more of an answer follows its `finish_reason`, only `[DONE]` or the end of the stream ends it.
 */
export class ChatAnswerEnd {
  private readonly choices = new Map<number, boolean>();
  private misleading = false;

  get reached(): boolean {
    return !this.misleading && this.choices.size > 0 && [...this.choices.values()].every(Boolean);
  }

  accept(choice: JsonObject): void {
    const index = typeof choice.index === "number" ? choice.index : 0;
    const ended = this.choices.get(index) === true;
    if (
      ended &&
      isJsonObject(choice.delta) &&
      Object.entries(choice.delta).some(([key, value]) => key !== "role" && holdsSomething(value))
    ) {
      this.misleading = true;
    }
    const reason = choice.finish_reason;
    this.choices.set(
      index,
      ended || (typeof reason === "string" && reason !== "" && reason !== "null"),
    );
  }
}

function holdsSomething(value: unknown): boolean {
  return (
    value !== undefined &&
    value !== null &&
    value !== "" &&
    !(Array.isArray(value) && value.length === 0)
  );
}
