import { outputByteCutOf, utf8ByteLength, withOutputByteCut } from "./output-byte-cap.js";
import { ownField } from "./own-fields.js";
import type { RuntimeModelStreamEventHandler } from "./runtime.js";
import { modelResponseFormatForAgent } from "./structured-output-native.js";
import type {
  AgentSpec,
  ContentPart,
  Message,
  ModelCitation,
  ModelResponse,
  ModelStreamEvent,
  OutputTruncation,
} from "./types.js";

/** Asks the model to go on with a reply cut at its output limit. The next reply is joined to the cut one as it comes, unless it calls a tool. */
export const CUT_ANSWER_QUESTION =
  "Your previous reply was cut off at the output token limit. Go on exactly where it stopped, even in the middle of a word, a line or a code block: " +
  "your next text is joined to it as it is. Repeat nothing, and add no introduction, no comment and no summary. " +
  "If the next step is a tool call and not more text, make that tool call now. Keep reasoning concise.";

/** Added to the request when a reply to that question held no text and no tool call. */
export const CUT_ANSWER_NUDGE =
  "Reply now, with little reasoning: go on with your cut-off text exactly where it stopped, or make the next tool call.";

/** Ends the run's one final call, which can use no tools, when the answer is still cut. */
export const CUT_ANSWER_LAST_NUDGE =
  "Tool execution has ended. Reply now, with little reasoning: go on with your cut-off text exactly where it stopped.";

/**
 * An answer cut at the output limit while the model is asked to go on with it. In the runtime loop `cutAnswer` is the one
 * open now, and `cutBefore` the one the current turn goes on with. After that turn's call `reply` is what the model sent and
 * `response` the whole answer so far; `joinedAnswer` says that the two were joined, `emptyPart` that the reply added nothing.
 */
export interface CutAnswer {
  /** The latest reply, with all the text so far as its content. */
  readonly response: ModelResponse;
  readonly truncation: OutputTruncation;
  /** The parts and the questions between them, as the transcript holds them until the answer is whole. */
  readonly messages: readonly Message[];
  /** Takes back the text the earlier turns streamed, for an answer that is discarded as a whole. */
  readonly withdraw: readonly ((reason: string, verdict: string) => Promise<void>)[];
}

/** A shorter repeat may be meant (a table row, a closing bracket), so it stays. */
const LEAST_REPEAT = 40;
const LONGEST_REPEAT = 8_000;

/**
 * How many characters at the start of `next` only repeat the end of `before`. Zero when more than one length fits (a dashed
 * line, equal table rows): then nothing says which part of it is the repeat.
 */
export function repeatedStartLength(before: string, next: string): number {
  if (next.length < LEAST_REPEAT) return 0;
  const tail = before.slice(-LONGEST_REPEAT);
  const start = next.slice(0, LEAST_REPEAT);
  let found = 0;
  for (let at = tail.indexOf(start); at >= 0; at = tail.indexOf(start, at + 1)) {
    if (!next.startsWith(tail.slice(at))) continue;
    if (found > 0) return 0;
    found = tail.length - at;
  }
  return found;
}

/** Whether more text after `next` could still turn it into a (longer) repeat of the end of `before`. */
function mayStillRepeat(before: string, next: string): boolean {
  const tail = before.slice(-LONGEST_REPEAT);
  const at = tail.indexOf(next);
  return at >= 0 && tail.length - at > next.length && tail.length - at >= LEAST_REPEAT;
}

/** The two contents as one: text joins text with nothing between, other parts keep their order. */
function joinContent(
  before: ModelResponse["content"],
  next: ModelResponse["content"],
): ModelResponse["content"] {
  if (typeof before === "string" && typeof next === "string")
    return before + next.slice(repeatedStartLength(before, next));
  const parts = (content: ModelResponse["content"]): readonly ContentPart[] =>
    typeof content !== "string"
      ? content
      : content.length > 0
        ? [{ type: "text", text: content }]
        : [];
  const left = [...parts(before)];
  const right = [...parts(next)];
  const last = left.at(-1);
  const first = right[0];
  if (last?.type === "text" && first?.type === "text") {
    left.pop();
    right[0] = { ...first, text: last.text + first.text };
  }
  return [...left, ...right];
}

/** UTF-8 bytes of an answer's text, counted as the byte limit counts them. */
export function answerTextBytes(content: ModelResponse["content"]): number {
  return typeof content === "string"
    ? utf8ByteLength(content)
    : content.reduce(
        (bytes, part) => (part.type === "text" ? bytes + utf8ByteLength(part.text) : bytes),
        0,
      );
}

/** The next reply with the whole answer as its content. Its stop, usage and provider payload stay its own. */
export function joinCutAnswer(
  before: ModelResponse,
  next: ModelResponse,
  limitBytes: number | undefined,
): ModelResponse {
  const content = joinContent(before.content, next.content);
  // A provider's own copy of one part would replay that part as the whole message.
  const { omegaProviderTurn: _part, ...metadata } = ownField(next, "metadata") ?? {};
  const shift = typeof content === "string" ? content.length - next.content.length : 0;
  const citations = [
    ...(ownField(before, "citations") ?? []),
    ...(ownField(next, "citations") ?? []).map(
      (citation): ModelCitation =>
        citation.type !== "url_citation"
          ? citation
          : {
              ...citation,
              ...(citation.start !== undefined ? { start: citation.start + shift } : {}),
              ...(citation.end !== undefined ? { end: citation.end + shift } : {}),
            },
    ),
  ];
  const joined: ModelResponse = {
    ...next,
    content,
    ...(next.metadata !== undefined ? { metadata } : {}),
    ...(citations.length > 0 ? { citations } : {}),
  };
  const cut = outputByteCutOf(next);
  if (cut === undefined || limitBytes === undefined) return joined;
  const keptBytes = answerTextBytes(content);
  return withOutputByteCut(joined, {
    limitBytes,
    keptBytes,
    originalBytes: keptBytes + cut.originalBytes - cut.keptBytes,
  });
}

/** An own symbol key on an agent spec whose answer the caller reads as one JSON value (`omega chat --output-schema`); a spec file does not carry it. */
const JSON_ANSWER = Symbol.for("omega.agent.jsonAnswer");

/** Whether the caller reads the answer as one JSON value. */
export const answerIsJson = (agent: AgentSpec): boolean =>
  Object.hasOwn(agent, JSON_ANSWER) || modelResponseFormatForAgent(agent) !== undefined;

const parsesAsJson = (text: string): boolean => {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
};

/** Whether the text is one JSON value that is still open. JSON Lines are not: each line closes its value. */
function isOpenJson(text: string): boolean {
  if (!/^[[{"]/u.test(text)) return false;
  let depth = 0;
  let quoted = false;
  for (const [token] of text.matchAll(/\\.|["[\]{}]/gsu)) {
    if (token === '"') quoted = !quoted;
    else if (!quoted && token.length === 1) depth += token === "{" || token === "[" ? 1 : -1;
    if (!quoted && depth === 0) return false;
  }
  return true;
}

/**
 * Whether a reply that was to go on with a cut answer wrote a whole JSON value instead, and the two do not make one when
 * joined. When nobody said that the answer is JSON, only a list, an object or a string that is still open can be written again.
 */
export function startsJsonAgain(
  agent: AgentSpec,
  before: ModelResponse,
  next: ModelResponse,
): boolean {
  if (typeof before.content !== "string" || typeof next.content !== "string") return false;
  const unfenced = (text: string): string =>
    text
      .trim()
      .replace(/^```\w*|```$/gu, "")
      .trim();
  const first = unfenced(before.content);
  const again = unfenced(next.content);
  if (!parsesAsJson(again)) return false;
  const asked = answerIsJson(agent);
  // 42 and 42 again is no 4242: a number is written again when it starts with all of the cut one. After a cut that
  // holds only an opening code fence the reply is the whole value: a caller may read the answer without taking a fence off.
  if (asked && again.startsWith(first)) return true;
  return (
    (asked || (/^[[{"]/u.test(again) && isOpenJson(first))) &&
    !parsesAsJson(unfenced(joinContent(before.content, next.content) as string))
  );
}

/**
 * The next part's events without a start that only repeats the end of the part before. Text is held back only while it could
 * still be that repeat. A reply that wrote the whole answer again (`writtenAgain`) gets the start back that was left out.
 * `text()` is what this part has streamed so far.
 */
export function continueCutStream(
  before: ModelResponse["content"],
  limitBytes: number | undefined,
  sink: RuntimeModelStreamEventHandler,
  writtenAgain: (reply: ModelResponse) => boolean,
): {
  readonly capture: RuntimeModelStreamEventHandler;
  readonly text: () => string;
} {
  let undecided = typeof before === "string";
  let held = "";
  let sent = "";
  const settle = async (context: Parameters<RuntimeModelStreamEventHandler>[1]): Promise<void> => {
    if (!undecided || held.length === 0) return;
    undecided = false;
    sent = held.slice(repeatedStartLength(before as string, held));
    held = "";
    if (sent.length > 0) await sink({ kind: "model.stream.delta", content: sent }, context);
  };
  return {
    text: () => sent + held,
    async capture(
      event: ModelStreamEvent,
      context: Parameters<RuntimeModelStreamEventHandler>[1],
    ): Promise<void> {
      if (event.kind === "model.stream.delta" && typeof event.content === "string") {
        if (undecided) {
          held += event.content;
          if (!mayStillRepeat(before as string, held)) await settle(context);
          return;
        }
        sent += event.content;
      } else if (event.kind === "model.stream.retracted") {
        undecided = typeof before === "string";
        held = sent = "";
      } else if (event.kind !== "model.stream.raw" && event.kind !== "model.stream.reasoning") {
        await settle(context);
      }
      if (event.kind === "model.stream.truncated" && limitBytes !== undefined) {
        return await sink({ ...event, metadata: { ...event.metadata, limitBytes } }, context);
      }
      const content = event.kind === "model.stream.completed" ? event.response?.content : undefined;
      const repeated =
        typeof before === "string" && typeof content === "string"
          ? repeatedStartLength(before, content)
          : 0;
      if (repeated > 0 && event.response !== undefined && writtenAgain(event.response)) {
        await sink(
          {
            kind: "model.stream.retracted",
            metadata: { reason: "output_truncation", verdict: "withdrawn" },
          },
          context,
        );
        sent = content as string;
        await sink({ kind: "model.stream.delta", content: sent }, context);
        return await sink(event, context);
      }
      await sink(
        repeated === 0
          ? event
          : {
              ...event,
              response: { ...event.response!, content: (content as string).slice(repeated) },
            },
        context,
      );
    },
  };
}
