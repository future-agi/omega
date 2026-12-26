/**
 * What has come in of a model's answer, for the limits of time that can end it, and where the answer ends (`readAnswerEvents`).
 *
 * Two layers know something of it. The call itself sees bytes (model-call-deadline.ts): a provider that keeps a request in
 * its queue sends some without any answer in them, an SSE comment (`: keep-alive`), a `ping`, an empty line, an empty piece.
 * The layer that reads the events sees words (streaming.ts, model-retry.ts): text, a thought, a piece of a tool call. Both write
 * it down in the line of the call, and in every line around that one.
 *
 * With it, a limit that nobody chose no longer ends an answer that still comes in: it counts from the last word. A limit that
 * a person set keeps its exact meaning. And a call that got nothing but signs of life until its limit ends for good: sent
 * again, it would stand at the end of the same queue once more.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { ownField } from "./own-fields.js";
import type { JsonObject, JsonValue } from "./types.js";

/** Times are those of `performance.now()`. */
export interface AnswerLine {
  readonly outer?: AnswerLine | undefined;
  /** Something came: a byte of the answer, or an event of a provider that shows no bytes. */
  aliveAt?: number;
  wordAt?: number;
  /** The call has a limit of its own for a whole answer, or a person switched that off. */
  isTimed?: boolean;
}

/** Under a symbol, because the chat opens a line too (it says that a provider holds a request) and may hold another copy of core. */
const lines = shared("omega.model-call.answer-line", () => new AsyncLocalStorage<AnswerLine>());
/** The limits that Omega's own clients take when nobody set one (`clientModelTotalTimeoutMs`): 10 minutes, seldom another. */
const nobodysLimits = shared("omega.model-call.limits-nobody-set", () => new Set<number>());
/** The chat puts it on a provider whose operation deadline is to end silence and not a long answer. */
const FOR_SILENCE = Symbol.for("omega.model-call.deadline-for-silence");

function shared<T>(name: string, make: () => T): T {
  const all = globalThis as unknown as Record<symbol, T | undefined>;
  return (all[Symbol.for(name)] ??= make());
}

/** The line of the call that runs now, if a layer around it reads its events. */
export const answerLine = (): AnswerLine | undefined => lines.getStore();

const marked = new WeakSet<object>();
/** Whether the operation deadline of `provider` counts from the last thing that came. */
export const endsOnlySilence = (provider: object): boolean =>
  marked.has(provider) || Object.getOwnPropertyDescriptor(provider, FOR_SILENCE)?.value === true;
/** The same rule for a provider that takes the place of one that has it. */
export function endOnlySilence<T extends object>(provider: T): T {
  marked.add(provider);
  return provider;
}

export interface OpenAnswerLine {
  readonly line: AnswerLine;
  run<T>(work: () => T): T;
  /** Reads what `open` gives within this line and writes down what comes. */
  read<T>(open: () => AsyncIterable<T>): AsyncIterable<T>;
}

/** Opens a line inside the one that is open already, if one is. */
export function openAnswerLine(): OpenAnswerLine {
  const line: AnswerLine = { outer: lines.getStore() };
  const run = <T>(work: () => T): T => lines.run(line, work);
  return {
    line,
    run,
    read: <T>(open: () => AsyncIterable<T>): AsyncIterable<T> => ({
      // Not a generator: that would hold a `return` back until the provider has sent something.
      [Symbol.asyncIterator]() {
        const events = run(() => open()[Symbol.asyncIterator]());
        let last: { readonly event: T; readonly isWord: boolean } | undefined;
        return {
          async next() {
            // The time that the reader took with it is not the provider's.
            if (last !== undefined) noteEvent(line, last.event, last.isWord);
            const next = await run(() => events.next());
            if (next.done !== true) {
              last = { event: next.value, isWord: isWordOfAnswer(next.value) };
              noteEvent(line, last.event, last.isWord);
            }
            return next;
          },
          async return(value?: unknown) {
            return (await run(() => events.return?.(value))) ?? { done: true, value };
          },
        };
      },
    }),
  };
}

function note(line: AnswerLine, isWord: boolean): void {
  const now = performance.now();
  for (let at: AnswerLine | undefined = line; at !== undefined; at = at.outer) {
    at.aliveAt = now;
    if (isWord) at.wordAt = now;
  }
}

/** Omega's own events, before a request and between two, say nothing of the provider. */
const OWN_EVENTS: ReadonlySet<unknown> = new Set([
  "model.stream.started",
  "model.stream.retracted",
]);

/** Writes down that `event` came. */
export function noteEvent(line: AnswerLine, event: unknown, isWord = isWordOfAnswer(event)): void {
  if (isWord || !OWN_EVENTS.has(own(event, "kind"))) note(line, isWord);
}

/** Whether there is more of the answer with `event`: text, a thought, a piece of a tool call. */
export function isWordOfAnswer(event: unknown): boolean {
  switch (own(event, "kind")) {
    case "model.stream.delta":
    case "model.stream.reasoning":
      return holdsText(own(event, "content"));
    case "model.stream.tool_call_delta":
    case "model.stream.tool_call":
    case "model.stream.handoff":
      return true;
    case "model.stream.raw":
      return isPieceOfAnswer(own(event, "raw"));
    default:
      return false;
  }
}

/**
 * A frame as the provider sent it. Some of an answer stands only there: a thought on Chat Completions, a tool call that is
 * being written on Bedrock, and the work of a tool that the provider runs.
 */
function isPieceOfAnswer(raw: unknown): boolean {
  const choices = own(raw, "choices");
  if (Array.isArray(choices))
    return Object.values(choices).some((choice) => holdsText(own(choice, "delta")));
  const candidates = own(raw, "candidates");
  if (Array.isArray(candidates))
    return Object.values(candidates).some((one) => holdsText(own(one, "content")));
  // Bedrock puts each event under its name.
  const event =
    own(raw, "contentBlockDelta") ??
    own(raw, "contentBlockStart") ??
    own(raw, "contentBlockStop") ??
    raw;
  const delta = own(event, "delta");
  if (delta !== undefined) return holdsText(delta);
  return PLACES.some((name) => typeof own(event, name) === "number");
}

/** The place of a block in the answer, in Messages, Responses and Converse: an event that has it says that one begins or ends. */
const PLACES = ["index", "output_index", "contentBlockIndex"];

/** What a frame holds itself. Not even a class above it is asked: its getter could be anything. */
const own = (from: unknown, key: string): unknown =>
  from !== null && typeof from === "object" && Object.hasOwn(from, key)
    ? ownField(from as Record<string, unknown>, key)
    : undefined;

/** How deep text stands in a piece at the most: `tool_calls[0].function.arguments`. */
const DEPTH = 6;

function holdsText(value: unknown, depth = DEPTH): boolean {
  if (typeof value === "string") return value !== "";
  if (value === null || typeof value !== "object" || depth === 0) return false;
  return Object.entries(value).some(
    ([key, part]) => key !== "role" && key !== "type" && holdsText(part, depth - 1),
  );
}

/** The limit of one call for its whole answer. */
export interface AnswerClock {
  take(bytes: Uint8Array): void;
  /** How much longer the call may go on; 0 when its time is over. */
  left(): number;
  /** The error it ends with then. */
  ended(): Error;
}

const held = new WeakSet<object>();
/** How far a cause chain is followed. */
const LINKS = 16;

/** Starts it. `line` is that of a stream; without one only the bytes tell whether the provider had begun to answer. */
export function startAnswerClock(totalMs: number, line: AnswerLine | undefined): AnswerClock {
  const startedAt = performance.now();
  const isNobodys = nobodysLimits.has(totalMs);
  const blank = watchBlanks();
  let hasCome = false;
  const lastWordAt = (): number | undefined =>
    line?.wordAt !== undefined && line.wordAt >= startedAt ? line.wordAt : undefined;
  return {
    take(bytes) {
      if (bytes.byteLength === 0) return;
      hasCome = true;
      blank.take(bytes);
    },
    left() {
      const last = isNobodys ? lastWordAt() : undefined;
      return last === undefined ? 0 : Math.max(0, totalMs - (performance.now() - last));
    },
    ended() {
      const hasWord = line === undefined ? !blank.isBlank() : lastWordAt() !== undefined;
      const isHeld = hasCome && (!hasWord || (isNobodys && line !== undefined));
      const limit = `${totalMs} ms (totalTimeoutMs, the wall-clock limit)`;
      const what = !isHeld
        ? `the model call ran for ${limit}`
        : hasWord
          ? `the model call got no more of its answer for ${limit}, and the provider only held the request open`
          : `the model call ran for ${limit}, and the provider only held the request open, without a word of an answer`;
      const error = new DOMException(
        `The operation was aborted due to timeout: ${what}. To let it run longer, pass a larger totalTimeoutMs, or 0 to turn this limit off.`,
        "TimeoutError",
      );
      if (isHeld) held.add(error);
      return error;
    },
  };
}

/** Writes down that bytes of an answer came. */
export function noteLife(line: AnswerLine | undefined): void {
  if (line !== undefined) note(line, false);
}

/** Writes down that the call has a limit of its own, for the deadline around it. */
export function noteOwnLimit(line: AnswerLine | undefined): void {
  for (let at = line; at !== undefined; at = at.outer) at.isTimed = true;
}

/** Whether a call ended because its provider only held it open. It is not sent again. */
export function isHeldOpen(error: unknown): boolean {
  let at = error;
  for (let link = 0; link < LINKS && at !== null && typeof at === "object"; link += 1) {
    if (held.has(at)) return true;
    try {
      at = (at as { cause?: unknown }).cause;
    } catch {
      return false;
    }
  }
  return false;
}

/** Whether all that came so far were blanks and SSE comments. */
export function watchBlanks(): { take(bytes: Uint8Array): void; isBlank(): boolean } {
  let isBlank = true;
  let isLineStart = true;
  let isComment = false;
  return {
    take(bytes) {
      for (let at = 0; isBlank && at < bytes.length; at += 1) {
        const byte = bytes[at]!;
        if (byte === 10 || byte === 13) {
          isLineStart = true;
          isComment = false;
        } else if (!isComment) {
          if (byte === 58 && isLineStart) isComment = true;
          else if (byte !== 32 && byte !== 9) isBlank = false;
          isLineStart = false;
        }
      }
    },
    isBlank: () => isBlank,
  };
}

/** The longest that a next word is waited for where the call has no limit of its own, as with a provider that is a program. */
const LONGEST_WITHOUT_A_WORD_MS = 660_000;

/** How much longer a deadline of `ms` waits for more of an answer that was asked for at `since`. */
export function leftOfSilence(line: AnswerLine, since: number, ms: number): number {
  const now = performance.now();
  const silence = ms - (now - (line.aliveAt ?? since));
  if (line.isTimed === true) return Math.max(0, silence);
  return Math.max(0, Math.min(silence, LONGEST_WITHOUT_A_WORD_MS - (now - (line.wordAt ?? since))));
}

/**
 * Where an answer ends. It is whole at the vendor's own end event, not when the connection closes.
 *
 * Some gateways and proxies keep the connection open long after that event, and a run that waits for the close shows a
 * finished answer as still working. So the built-in Responses, Chat Completions, Anthropic and native Gemini streams
 * read on after it as long as something still comes (usage in an event of its own, `[DONE]`, more of the answer), and close
 * the connection when nothing has come for five seconds. A comment that only keeps the connection open is nothing, and events
 * without anything of the answer in them, such as a ping, are waited on for 30 seconds at most. A stream
 * that has not sent its end event is read as before, for as long as it takes.
 *
 * `response.completed` and `message_stop` are such end events. When another response, message or output item follows one
 * in that time, the answer goes on to its next end event: a gateway that runs tools itself, as the LiteLLM proxy
 * does with MCP servers, sends each round of the model with an end event of its own. Such a tool can take longer, so an end
 * behind a call of a tool that the request does not have is waited on for 30 seconds ({@link OtherToolCall}).
 *
 * A Chat Completions `finish_reason` and a Gemini `finishReason` alone are not: some servers send one with the first of
 * several tool calls, with every piece of text, ahead of a tool call, or on an empty first chunk while the model still
 * thinks. {@link ChatAnswerEnd} and {@link GeminiAnswerEnd} say when one of them can be believed.
 */
/** How long a whole answer waits for its server to send something more, in milliseconds. */
const AFTER_ANSWER_END_MS = 5_000;

/** The longest that events without anything of the answer keep a whole answer waiting, in milliseconds. */
const MOST_AFTER_ANSWER_END_MS = 30_000;

/** How long a stream waits for its next event once its answer looks whole but may still go on, in milliseconds. */
const AFTER_UNSURE_END_MS = 30_000;

/** How long bytes that are already there are still taken in once a wait is over, in milliseconds. */
const READY_BYTES_MS = 250;

/** `true`: the answer is whole. `"unsure"`: it has a finish reason, and more may follow. `false`: it goes on. */
export type AnswerEnded = boolean | "unsure";

/**
 * The events that `read` finds in `body`, but once `ended()` is true the stream is over when nothing has come for five
 * seconds, or when it breaks off. While `ended()` is `"unsure"` it is over after 30 seconds without anything, and a break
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
  /** When the server last sent something, a comment aside. */
  let lastSign = performance.now();
  /** Since when the answer is whole, as far as it has come. */
  let wholeSince: number | undefined;
  let overdueSince: number | undefined;
  let cutOff = false;

  /** When to stop waiting for the next bytes, if at all. */
  const deadline = (end: AnswerEnded): number | undefined => {
    wholeSince = end === true ? (wholeSince ?? performance.now()) : undefined;
    if (end === false) return undefined;
    if (wholeSince === undefined) return lastSign + AFTER_UNSURE_END_MS;
    return Math.min(lastSign + AFTER_ANSWER_END_MS, wholeSince + MOST_AFTER_ANSWER_END_MS);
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
            if (end !== false && isMoreThanComments(read.value)) lastSign = performance.now();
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
      lastSign = performance.now();
      // A further round can begin and end in one read: it has a wait of its own.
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

/** True for bytes that hold more than comments and blank lines, which a server sends only to keep the connection open. */
function isMoreThanComments(bytes: Uint8Array): boolean {
  return new TextDecoder()
    .decode(bytes)
    .split("\n")
    .some((line) => line.trim() !== "" && !line.startsWith(":"));
}

/**
 * Whether an answer, as far as it has come, stops at a call of a tool that the request does not have. Omega has nothing to
 * answer to such a call: a gateway that runs tools itself lets it through, sends an end mark, runs the tool, and only then sends
 * the next round. A tool of the vendor (a web search, a server tool) is no such call: it has its result in the same round.
 */
export class OtherToolCall {
  private readonly own: ReadonlySet<string>;
  private last = false;

  /** `own`: the names of the request's tools as they are sent. */
  constructor(own: Iterable<string>) {
    this.own = new Set(own);
  }

  /** Takes in the next piece of the answer: the names of its tool calls, none for a text. */
  piece(...calls: readonly string[]): void {
    this.last = calls.some((name) => !this.own.has(name));
  }

  /** What an end mark behind the last piece says of the answer. */
  get end(): AnswerEnded {
    return this.last ? "unsure" : true;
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
  private readonly otherCall: OtherToolCall;

  /** `ownTools`: the names of the request's tools as they are sent. */
  constructor(ownTools: Iterable<string>) {
    this.otherCall = new OtherToolCall(ownTools);
  }

  get reached(): AnswerEnded {
    if (!this.answered || ![...this.finished.values()].every(Boolean)) return false;
    if (this.usage === "alone") return this.otherCall.end;
    if (this.misleading) return false;
    return this.usage !== undefined && !this.usageAlongAnswer ? this.otherCall.end : "unsure";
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
        if (ANSWER_FIELDS.has(key)) {
          this.answered = true;
          const calls = key === "tool_calls" ? namesOfCalls(value) : [];
          // The further pieces of a call's arguments have no name.
          if (key !== "tool_calls" || calls.length > 0) this.otherCall.piece(...calls);
        }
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
  private readonly otherCall: OtherToolCall;

  /** `ownTools`: the names of the request's tools as they are sent. */
  constructor(ownTools: Iterable<string>) {
    this.otherCall = new OtherToolCall(ownTools);
  }

  get reached(): AnswerEnded {
    if (this.refused) return true;
    if (!this.answered || !this.finished || this.misleading) return false;
    return this.usage && !this.usageAlongAnswer ? this.otherCall.end : "unsure";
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
    for (const { thought, text, functionCall: call } of parts) {
      if (isJsonObject(call) && typeof call.name === "string") this.otherCall.piece(call.name);
      else if (thought !== true && holdsSomething(text)) this.otherCall.piece();
    }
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

/** The names in the `tool_calls` of a Chat Completions delta. */
function namesOfCalls(calls: unknown): string[] {
  return (Array.isArray(calls) ? (calls as JsonValue[]) : []).flatMap((call) => {
    const made = isJsonObject(call) ? call.function : undefined;
    return isJsonObject(made) && typeof made.name === "string" && made.name !== ""
      ? [made.name]
      : [];
  });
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
