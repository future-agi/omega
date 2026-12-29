import {
  type ContentPart,
  type Message,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent,
  modelResponseFinishReasons,
} from "@omega/core";
import { printedErrorSecrets } from "../environment-variable-name.js";
import { loopTurn } from "../loop-turn.js";

/**
 * A reply that was cut at the output limit goes on in the next one. When the cut divides a known value, neither reply
 * holds it whole, so nothing that hides whole values finds it. Here both parts are replaced by `[redacted]` before the
 * runtime sees the replies: what is printed, streamed, saved and sent again then holds neither. All other text stays as
 * it is; only its last characters wait for the next piece while they can be the start of a known value.
 */

const HIDDEN = "[redacted]";
/** A start shorter than this stays where a text is cut, as in every other text (environment-variable-name.ts). */
const LEAST_START = 3;
/** How many answers in progress keep what they really ended in. */
const KEPT_ENDS = 64;

/** The answers in which a part was hidden here: the text as it is shown, and as it came. */
const realTexts = new Map<string, string>();

function keepReal(shown: string, came: string): void {
  realTexts.delete(shown);
  realTexts.set(shown, came);
  for (const oldest of realTexts.keys()) {
    if (realTexts.size <= KEPT_ENDS) break;
    realTexts.delete(oldest);
  }
}

const textOf = (content: string | readonly ContentPart[]): string =>
  typeof content === "string"
    ? content
    : content.map((part) => (part.type === "text" ? part.text : "")).join("");

const asksToGoOn = (message: Message | undefined): boolean =>
  message?.role === "user" &&
  message.metadata?.runtimeContinuation === "output_truncation_recovery";

/** The text of the cut replies that `request` asks to go on with. */
function cutText({ messages }: ModelRequest): string {
  let at = messages.length - 1;
  while (at >= 0 && messages[at]?.role !== "assistant" && !asksToGoOn(messages[at])) at -= 1;
  let text = "";
  for (; asksToGoOn(messages[at]) && messages[at - 1]?.role === "assistant"; at -= 2)
    text = textOf(messages[at - 1]?.content ?? "") + text;
  return text;
}

const LIMIT_REASONS: ReadonlySet<string> = new Set(["length", "max_tokens", "max_output_tokens"]);

const isCut = (response: ModelResponse | undefined): boolean =>
  response !== undefined &&
  (response.toolCalls?.length ?? 0) === 0 &&
  modelResponseFinishReasons(response).some((reason) =>
    LIMIT_REASONS.has(reason.trim().toLowerCase()),
  );

/** Where the start of one of `values` begins at the end of `text`, behind every whole one; its length when there is none. */
function startAtEnd(text: string, values: readonly string[]): number {
  const last = text.charCodeAt(text.length - 1);
  let from = text.length;
  let behind = 0;
  for (const value of values) {
    const whole = text.lastIndexOf(value);
    if (whole >= 0) behind = Math.max(behind, whole + value.length);
  }
  for (const value of values)
    for (let length = Math.min(value.length - 1, text.length - behind); length > 0; length -= 1)
      if (value.charCodeAt(length - 1) === last && text.endsWith(value.slice(0, length))) {
        from = Math.min(from, text.length - length);
        break;
      }
  return from;
}

interface Reply {
  push(text: string): string;
  /** The text that waits. `cut`: the reply ended at the limit, or broke off. */
  end(cut: boolean): string;
}

/** Passes the text of a reply on that goes on with `before`. */
function replyAfter(before: string, values: readonly string[]): Reply {
  // What would complete a value that the text before ends in the start of.
  const last = before.charCodeAt(before.length - 1);
  const rests = values.flatMap((value) => {
    const found: { readonly start: number; readonly text: string }[] = [];
    for (let start = Math.min(value.length - 1, before.length); start > 0; start -= 1)
      if (value.charCodeAt(start - 1) === last && before.endsWith(value.slice(0, start)))
        found.push({ start, text: value.slice(start) });
    return found;
  });
  let first = rests.length > 0;
  let held = "";
  /** The beginning of the reply, once it is known whether it completes a value. */
  const settled = (): string => {
    first = false;
    const ends = rests.filter(({ text }) => held.startsWith(text)).map(({ text }) => text.length);
    return ends.length === 0 ? held : HIDDEN + held.slice(Math.max(...ends));
  };
  return {
    push(text) {
      held += text;
      if (first) {
        if (rests.some((rest) => rest.text.length > held.length && rest.text.startsWith(held)))
          return "";
        held = settled();
      }
      const from = startAtEnd(held, values);
      const out = held.slice(0, from);
      held = held.slice(from);
      return out;
    },
    end(cut) {
      if (first) {
        const goesOn = rests.some(
          ({ start, text }) => start + held.length >= LEAST_START && text.startsWith(held),
        );
        const text = held !== "" && goesOn ? HIDDEN : settled();
        first = false;
        held = "";
        return text;
      }
      const text = cut && held.length >= LEAST_START ? HIDDEN : held;
      held = "";
      return text;
    },
  };
}

function hiddenContent(content: ModelResponse["content"], reply: Reply, cut: boolean) {
  if (typeof content === "string") return reply.push(content) + reply.end(cut);
  const last = content.map((part) => part.type).lastIndexOf("text");
  return content.map((part, index) =>
    part.type === "text"
      ? { ...part, text: reply.push(part.text) + (index === last ? reply.end(cut) : "") }
      : part,
  );
}

/** What the replies to one request go on with; undefined when nothing can be divided. */
function placeOf(request: ModelRequest) {
  if (request.tools.length === 0) return undefined; // only an answer of an agent with tools goes on
  const values = printedErrorSecrets(undefined).spellings.filter((value) => value.length > 1);
  if (values.length === 0) return undefined;
  const shownBefore = cutText(request);
  const before = realTexts.get(shownBefore) ?? shownBefore;
  return {
    reply: () => replyAfter(before, values),
    response(response: ModelResponse): ModelResponse {
      const cut = isCut(response);
      const content = hiddenContent(response.content, replyAfter(before, values), cut);
      const shown = textOf(content);
      const came = textOf(response.content);
      if (cut && shownBefore + shown !== before + came)
        keepReal(shownBefore + shown, before + came);
      return shown === came ? response : { ...response, content };
    },
  };
}

/** The response to `request`, without the parts of a known value that a cut divided. */
export function responseAcrossCut(request: ModelRequest, response: ModelResponse): ModelResponse {
  return placeOf(request)?.response(response) ?? response;
}

/** {@link responseAcrossCut} for a reply that streams. */
export function eventsAcrossCut(
  request: ModelRequest,
  events: AsyncIterable<ModelStreamEvent>,
): AsyncIterable<ModelStreamEvent> {
  const place = placeOf(request);
  return place === undefined ? events : hiddenEvents(events, place);
}

const NO_TEXT_END: ReadonlySet<ModelStreamEvent["kind"]> = new Set([
  "model.stream.raw",
  "model.stream.reasoning",
  "model.stream.tool_call_delta",
]);

async function* hiddenEvents(
  events: AsyncIterable<ModelStreamEvent>,
  place: NonNullable<ReturnType<typeof placeOf>>,
): AsyncIterable<ModelStreamEvent> {
  let reply = place.reply();
  const rest = (cut: boolean): ModelStreamEvent[] => {
    const content = reply.end(cut);
    return content === "" ? [] : [{ kind: "model.stream.delta", content }];
  };
  await loopTurn(); // the request is there: sending it is work of its own
  let isFirst = true;
  try {
    for await (const event of events) {
      if (isFirst) await loopTurn(); // a short reply can come whole, with its beginning
      isFirst = false;
      if (event.kind === "model.stream.delta" && event.content !== undefined) {
        const content =
          typeof event.content === "string"
            ? reply.push(event.content)
            : event.content.map((part) =>
                part.type === "text" ? { ...part, text: reply.push(part.text) } : part,
              );
        if (content !== "" || event.content === "") yield { ...event, content };
        continue;
      }
      if (event.kind === "model.stream.retracted" || event.kind === "model.stream.started")
        reply = place.reply(); // the reply comes from its beginning
      else if (!NO_TEXT_END.has(event.kind))
        yield* rest(event.kind === "model.stream.failed" || isCut(event.response));
      if (event.kind === "model.stream.completed") await loopTurn(); // the text is on the screen; the work with it begins
      yield event.kind === "model.stream.completed" && event.response !== undefined
        ? { ...event, response: place.response(event.response) }
        : event;
    }
  } catch (error) {
    yield* rest(true); // the reply broke off
    throw error;
  }
}
