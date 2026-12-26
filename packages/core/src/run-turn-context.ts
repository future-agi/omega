import type { Message } from "./types.js";
import { ownField } from "./own-fields.js";
import { MIDDLEWARE_MODEL_NUDGE } from "./runtime-middleware.js";
import { THINKING_ONLY_ANSWER_NUDGE, THINKING_ONLY_NUDGE } from "./thinking-only-reask.js";

/**
 * Text that belongs to one run (recalled memory, a host's note for this turn) and is shown behind the run's input
 * instead of in the system prompt, so the system prompt stays the same from one run to the next and a vendor's prompt
 * cache holds. Used only on a route that keeps turn hints in the transcript (`ModelProvider.keepsTurnHints`).
 */
export type RunTurnContextKind = "recall" | "note";

const KINDS: readonly RunTurnContextKind[] = ["recall", "note"];
/** The `<` of the end tag that the Anthropic and Bedrock adapters write behind a turn hint. */
const BLOCK_END = /<(?=\s*\/\s*system-reminder\b)/giu;

/** The text of a turn hint without that end tag, so a route that sends the hint as one tagged block sends all of it there. */
export function turnHintText(text: string): string {
  return text.replace(BLOCK_END, "\\u003c");
}

const TAG = /<(?=\s*(?:\/\s*)?system-reminder\b)/giu;

/**
 * A tool result's text on a route that adds the runtime's reminders to such text: a reminder tag that a file or a
 * web page brings is written `\u003c...`, so it does not pass for one of the runtime's. In a JSON result that is the same
 * value.
 */
export function toolResultWithoutReminderTags(text: string): string {
  return text.replace(TAG, "\\u003c");
}

/** The runtime's requests to answer again after a reply that was empty or cut off, beside those of the modules imported here. */
export const ASK_AGAIN = {
  empty:
    "Your previous reply was empty. Write the final answer to my request now, as plain text, from the conversation above.",
  finalAnswer: "Call final_answer alone with the answer now.",
  answerNow: "Write the final answer now from the existing evidence, without calling tools.",
  smallerSteps:
    "Your previous response reached its output limit. Continue the task in smaller steps.",
  truncated:
    "Your previous response hit the output length limit while thinking without executing a tool. Do NOT re-derive everything in a long reasoning block — keep reasoning under a few sentences and IMMEDIATELY issue one concrete tool call (write/edit a small incremental step or run a targeted command), or provide your concise final summary if all work is verified.",
} as const;

/**
 * Whether `message` is the runtime's own request to answer again. It is known by its text: metadata can come from
 * outside, with a history that a caller passes on, and must not make another text one of the runtime's.
 */
export function asksAgain(message: Message): boolean {
  if (message.role !== "user" || typeof message.content !== "string") return false;
  const texts: readonly string[] = [
    ...Object.values(ASK_AGAIN),
    THINKING_ONLY_NUDGE,
    THINKING_ONLY_ANSWER_NUDGE,
    MIDDLEWARE_MODEL_NUDGE,
  ];
  return texts.includes(message.content);
}

/**
 * The messages of a history a caller passes to a run, with every kept turn hint in them as {@link turnHintContent}
 * writes it, which leaves the runtime's own as they are. The mark `metadata.omegaTurnHint` can come from outside, so a
 * marked text must not be able to end its own block. The mark stays: without it a stored hint would become a system
 * message, which says more to the model, not less.
 */
export function closeTurnHints<
  T extends { readonly messages: Message[]; readonly changed: boolean },
>(history: T): T {
  let changed = false;
  const messages = history.messages.map((message) => {
    const metadata = ownField(message, "metadata");
    if (metadata === undefined || metadata === null || ownField(metadata, "omegaTurnHint") !== true)
      return message;
    const content = turnHintContent(message.content);
    if (JSON.stringify(content) === JSON.stringify(message.content)) return message;
    changed = true;
    return { ...message, content };
  });
  return changed ? { ...history, messages, changed } : history;
}

/** The content of a turn hint, each text of it as {@link turnHintText} gives it. */
export function turnHintContent(content: Message["content"]): Message["content"] {
  if (typeof content === "string") return turnHintText(content);
  if (!Array.isArray(content)) return content;
  return content.map((part) =>
    part.type === "text" ? { ...part, text: turnHintText(part.text) } : part,
  );
}

/** The kind of run context `message` carries (`metadata.omegaTurnContext`), or undefined for any other message. */
export function runTurnContextKind(message: Message): RunTurnContextKind | undefined {
  if (message.role !== "system") return undefined;
  const metadata = ownField(message, "metadata");
  const kind = metadata === undefined ? undefined : ownField(metadata, "omegaTurnContext");
  return KINDS.find((known) => known === kind);
}

/**
 * The run context of one run. Each turn asks for the entries its request does not carry yet: the first turn gets all of
 * them, later turns none, since the runtime keeps a shown hint in the transcript. An entry comes back when its text
 * changed (a memory block edited during the run) and when the transcript lost it (a fresh start, a context view that
 * dropped it, a route that does not keep hints).
 */
export class RunTurnContext {
  private readonly entries = new Map<RunTurnContextKind, string>();

  /** Sets the text of `kind`; an empty text removes the entry. A route may send it as one tagged block, so it holds no end tag. */
  set(kind: RunTurnContextKind, text: string): void {
    if (text === "") this.entries.delete(kind);
    else this.entries.set(kind, turnHintText(text));
  }

  /** The entries `messages` does not carry with their present text, in a fixed order. */
  missing(messages: readonly Message[]): Message[] {
    return KINDS.flatMap((kind): Message[] => {
      const content = this.entries.get(kind);
      if (content === undefined || latest(messages, kind) === content) return [];
      return [{ role: "system", content, metadata: { omegaTurnContext: kind } }];
    });
  }

  /** The characters `missing(messages)` adds to a request. */
  missingChars(messages: readonly Message[]): number {
    return this.missing(messages).reduce(
      (sum, message) => sum + (message.content as string).length,
      0,
    );
  }
}

/** The text of the last entry of `kind` in `messages`. */
export function latest(messages: readonly Message[], kind: RunTurnContextKind): string | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!;
    if (runTurnContextKind(message) === kind)
      return typeof message.content === "string" ? message.content : undefined;
  }
  return undefined;
}
