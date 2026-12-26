import type { Message } from "./types.js";
import { ownField } from "./own-fields.js";

/**
 * Compact turn hints (`OmegaRuntimeOptions.compactTurnHints`, default off).
 *
 * On a route that keeps a turn's hints in the transcript (`ModelProvider.keepsTurnHints`), every turn that shows a hint
 * adds one more system entry to the history, and a ranked recall hint repeats the episodes it showed the turn before. A
 * run of N turns then re-sends N entries that mostly say what an earlier one said.
 *
 * With the option on, a hint line that an earlier kept hint of the run already carried (compared without its ranked-list
 * tag, `[2/5 | why]`) is not written again; a hint with no new line left is dropped; and a kept hint is marked
 * `omegaTurnHintInline`, so the Anthropic route sends it as a block of the user turn it follows (one message less per
 * turn) and not as an entry of its own. History stays append-only: a dropped line is not written, and no message already
 * in the transcript changes.
 */
export interface TurnHintMemory {
  readonly seen: Set<string>;
}

export function newTurnHintMemory(): TurnHintMemory {
  return { seen: new Set<string>() };
}

const RANK_TAG = /^(\s*(?:[•*-]\s*)?)\[\d+\/\d+ \|[^\]]*\]\s*/u;

/** A line as compared: its ranked-list tag removed, surrounding space trimmed. */
function comparable(line: string): string {
  return line.replace(RANK_TAG, "$1").trim();
}

/** The hint text with the lines an earlier hint carried removed; the first and last line (its framing) stay when anything new does. */
function newLines(text: string, memory: TurnHintMemory): string | undefined {
  const lines = text.split("\n");
  if (lines.length < 3) {
    const key = comparable(text);
    if (memory.seen.has(key)) return undefined;
    memory.seen.add(key);
    return text;
  }
  const body = lines.slice(1, -1);
  const fresh = body.filter((line) => line.trim() === "" || !memory.seen.has(comparable(line)));
  if (!fresh.some((line) => line.trim() !== "")) return undefined;
  for (const line of body) if (line.trim() !== "") memory.seen.add(comparable(line));
  return [lines[0]!, ...fresh, lines[lines.length - 1]!].join("\n");
}

/** The tail of a turn's hints, compacted. A hint that is not a plain-text system message goes through unchanged. */
export function compactTurnHints(tail: readonly Message[], memory: TurnHintMemory): Message[] {
  const out: Message[] = [];
  for (const message of tail) {
    if ((message.role !== "system" && message.role !== "developer") || typeof message.content !== "string") {
      out.push(message);
      continue;
    }
    // What belongs to this run (recalled memory, the chat's note) is sent whole: a line of it left out would change its meaning.
    const text = ofThisRunKind(message) === undefined ? newLines(message.content, memory) : message.content;
    if (text === undefined) continue;
    out.push({ ...message, content: text, metadata: { ...(ownField(message, "metadata") ?? {}), omegaTurnHintInline: true } });
  }
  return out;
}

/**
 * Key under which Omega's own chat gives a run the text that belongs to this run only, and says that recalled memory goes
 * with it. Behind the run's input both leave the system prompt the same from one run to the next, so the vendor's prompt
 * cache holds. In front of the input it would not hold: OpenAI keeps a beginning only up to the newest user message, and
 * the next run sends none of these rows. A model answers what it reads last, so the input stands once more behind them
 * ({@link withInputOnceMore}). No option: a run that does not set it has recalled memory where `MemoryPolicy.recallPlacement` puts it.
 */
const OF_THIS_RUN: unique symbol = Symbol.for("omega.runtime.of-this-run");

/** The {@link OF_THIS_RUN} of a run's options. */
export function ofThisRun(options: object): { readonly note: string; readonly recall: boolean } {
  const own = Object.getOwnPropertyDescriptor(options, OF_THIS_RUN)?.value as { readonly note?: unknown; readonly recall?: unknown } | undefined;
  return { note: typeof own?.note === "string" ? own.note : "", recall: own?.recall === true };
}

type OfThisRunKind = "recall" | "note";
const KINDS: readonly OfThisRunKind[] = ["recall", "note"];

/** The `<` of the end tag that the Anthropic and Bedrock adapters write behind a turn hint. */
const BLOCK_END = /<(?=\s*\/\s*system-reminder\b)/giu;

/** The content of a turn hint without that end tag, so a route that sends the hint as one tagged block sends all of it there. */
export function turnHintContent(content: Message["content"]): Message["content"] {
  if (typeof content === "string") return content.replace(BLOCK_END, "\\u003c");
  return content.map((part) => (part.type === "text" ? { ...part, text: part.text.replace(BLOCK_END, "\\u003c") } : part));
}

/** What `message` shows of its run (`metadata.omegaOfThisRun`), or undefined for any other message. */
export function ofThisRunKind(message: Message): OfThisRunKind | undefined {
  if (message.role !== "system") return undefined;
  const metadata = ownField(message, "metadata");
  const kind = metadata === undefined ? undefined : ownField(metadata, "omegaOfThisRun");
  return KINDS.find((known) => known === kind);
}

/**
 * Recalled memory and the chat's note, shown behind the input of one run. Each turn asks for what its request does not
 * hold yet: the first turn gets all of it, later turns none, since the runtime keeps a shown hint in the transcript. A
 * text comes again when it changed (a memory block edited during the run) and when the transcript lost it (a fresh
 * start, a context view that dropped it, a route that does not keep hints).
 */
export class ShownBehindInput {
  private readonly texts = new Map<OfThisRunKind, string>();

  /** Sets the text of `kind`; an empty text removes it. A route may send it as one tagged block, so it holds no end tag. */
  set(kind: OfThisRunKind, text: string): void {
    if (text === "") this.texts.delete(kind);
    else this.texts.set(kind, turnHintContent(text) as string);
  }

  /** The texts that `messages` does not hold as they are now, in a fixed order. */
  missing(messages: readonly Message[]): Message[] {
    return KINDS.flatMap((kind): Message[] => {
      const content = this.texts.get(kind);
      if (content === undefined || lastShown(messages, kind) === content) return [];
      return [{ role: "system", content, metadata: { omegaOfThisRun: kind } }];
    });
  }

  /** The characters that `missing(messages)` adds to a request. */
  missingChars(messages: readonly Message[]): number {
    return this.missing(messages).reduce((sum, message) => sum + (message.content as string).length, 0);
  }
}

/** The text of the last message of `kind` in `messages`. */
export function lastShown(messages: readonly Message[], kind: OfThisRunKind): string | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!;
    if (ofThisRunKind(message) === kind) return typeof message.content === "string" ? message.content : undefined;
  }
  return undefined;
}

/** What a run learned about one of its tools (runtime-tool-skill.ts). It stays last: there it makes the model look into a file again. */
function isToolRecord({ content }: Message): boolean {
  return typeof content === "string" && content.startsWith("[TOOL-SKILL] ");
}

/** A message of up to so many letters is repeated whole; of a longer one, half as many from its beginning and from its end. */
const OF_THE_INPUT = 600;

/**
 * `rows`, which the chat shows behind the message to answer, and behind them that message once more. With recalled memory and the end of an
 * earlier turn as the last thing it read, a model answered an old message in place of the new one. The copy is a row of this request like
 * the others: no message of the user's, so no history, memory or saved chat holds it as one. A tail that ends the request with words of its
 * own, such as to go on after an answer that was cut off, stays the last thing.
 */
export function withInputOnceMore(rows: readonly Message[], input: { readonly words: string; readonly isOfUser: boolean }): Message[] {
  const background = rows.filter((row) => !isToolRecord(row));
  const last = background.at(-1);
  if (last === undefined || input.words === "" || rows.some(({ role }) => role === "user")) return [...rows];
  const content = `The rows above are background and settings, not requests. Here is ${input.isOfUser ? "the user's newest message" : "the newest message"} once more; it is the same message and not a second one. Answer it now: ${JSON.stringify(withoutMiddle(input.words, OF_THE_INPUT, 0.5))}`;
  // It travels as the row before it does: as a row of its own, or inside the turn it follows.
  const isInline = ownField(ownField(last, "metadata") ?? {}, "omegaTurnHintInline") === true;
  const metadata = { omegaTurnHint: true, ...(isInline ? { omegaTurnHintInline: true } : {}) };
  return [...background, { role: "system", content: turnHintContent(content), metadata }, ...rows.filter(isToolRecord)];
}

/**
 * `messages`, which end with a tool's result or an answer, with the `rows` that a cut took away or that changed behind the last message that
 * `isInput` takes for the user's, where the run showed them first. Of that message a cut can leave a quote only: then they stand in front
 * of the first answer.
 */
export function withRowsBehindInput(messages: readonly Message[], rows: readonly Message[], isInput: (message: Message) => boolean): Message[] {
  let at = messages.length;
  while (at > 0 && !isInput(messages[at - 1]!)) at -= 1;
  if (at === 0) at = messages.findIndex(({ role }) => role === "assistant");
  if (at < 0) at = messages.length;
  while (ownField(messages[at] === undefined ? {} : (ownField(messages[at]!, "metadata") ?? {}), "omegaTurnHint") === true) at += 1;
  const marked = rows.map((row): Message => ({
    ...row,
    content: turnHintContent(row.content),
    metadata: { ...(ownField(row, "metadata") ?? {}), omegaTurnHint: true },
  }));
  return [...messages.slice(0, at), ...marked, ...messages.slice(at)];
}

/**
 * So many letters of an earlier message go along. The best long one goes along whole, up to the first number: what is asked for can stand in
 * the middle of it. The others are bounded one by one and together. A saved fact goes along as it is.
 */
const OF_THE_BEST_LONG_ONE = 12_000;
const OF_ONE_MESSAGE = 1_200;
const OF_ALL_OTHERS = 4_000;
const LEAST_OF_A_MESSAGE = 200;

/** `text` with its middle left out when it is longer than `most`: of what stays, `share` is its beginning and the rest its end. */
function withoutMiddle(text: string, most: number, share = 0.75): string {
  if (text.length <= most) return text;
  const start = text.slice(0, Math.ceil(most * share)).replace(/[\uD800-\uDBFF]$/u, "");
  const end = text.slice(-Math.floor(most * (1 - share))).replace(/^[\uDC00-\uDFFF]/u, "");
  return `${start} … ${end}`;
}

/** What memory gives of earlier messages, best first: marked as said earlier, and bounded. Every other entry stays as it is ({@link RECALLED_KINDS}). */
export function boundedEarlierMessages<
  Entry extends { readonly record: { readonly content: string; readonly tags: readonly string[] } },
>(entries: readonly Entry[]): Entry[] {
  let room = OF_ALL_OTHERS;
  let hasLongOne = false;
  return entries.flatMap((entry) => {
    const { record } = entry;
    if (recalledKind(record.tags).is === "whole") return [entry];
    const isBestLongOne = !hasLongOne && record.content.length > OF_ONE_MESSAGE;
    if (isBestLongOne) hasLongOne = true;
    else if (room < LEAST_OF_A_MESSAGE) return [];
    const text = withoutMiddle(record.content, isBestLongOne ? OF_THE_BEST_LONG_ONE : Math.min(OF_ONE_MESSAGE, room));
    if (!isBestLongOne) room -= text.length;
    return [{ ...entry, record: { ...record, content: `Said earlier, not a request now: ${text}` } }];
  });
}

/**
 * What a record is that a chat gets back out of memory: a message of an earlier chat, or something else. A message is marked as said earlier
 * and bounded ({@link boundedEarlierMessages}); everything else goes along whole and as it stands, as it always did. The tag "conversation"
 * alone does not tell: the chat gives it to what the person had saved as well.
 */
export interface RecalledKind {
  /** The tags that a record of this kind has, all of them. A record can have more. */
  readonly tags: readonly string[];
  readonly is: "earlier message" | "whole";
  /** Who writes it. */
  readonly from: string;
}

/**
 * Every kind of record that a chat's memory can hold. The first row whose tags a record has all of says what it is. A new kind needs
 * a row: recalled-records.test.ts looks for writers that this table does not know.
 */
export const RECALLED_KINDS: readonly RecalledKind[] = [
  // Dreaming joins records word for word, with the tags of all or of the first one, and leaves them where they are. So a saved fact in
  // such a record still stands beside it in memory.
  {
    tags: ["dream-consolidated", "conversation"],
    is: "earlier message",
    from: "/dream, out of messages",
  },
  { tags: ["dream-lesson", "conversation"], is: "earlier message", from: "/dream, out of messages" },
  // What the person had saved, and a fact that a model drew out of messages. Both have the tag of messages as well.
  { tags: ["user-fact"], is: "whole", from: "the remember tool and /remember" },
  { tags: ["conversation-fact"], is: "whole", from: "facts drawn out of messages" },
  { tags: ["conversation"], is: "earlier message", from: "a question or an answer of a chat" },
  { tags: ["dream-consolidated"], is: "whole", from: "/dream, out of the notes below" },
  { tags: ["dream-lesson"], is: "whole", from: "/dream, out of the notes below" },
  { tags: ["episode", "task-outcome"], is: "whole", from: "how a task of a chat ended" },
  { tags: ["omega:action-episode"], is: "whole", from: "what was done for a task" },
  { tags: ["omega:procedural-playbook"], is: "whole", from: "a way that worked" },
  { tags: ["operational-lesson"], is: "whole", from: "a tool call that failed" },
  { tags: ["omega-chat", "lesson"], is: "whole", from: "a lesson out of earlier runs" },
  { tags: ["learned"], is: "whole", from: "a convention or a rule that was learned" },
  { tags: ["standing-rule"], is: "whole", from: "a rule that always holds" },
  { tags: ["import", "convention"], is: "whole", from: "conventions of another program" },
  { tags: ["project", "init", "structure"], is: "whole", from: "/init" },
  { tags: [], is: "whole", from: "`omega memory put` and imported memories, with tags of their own" },
];

/** The row of a record with `tags`. The last row takes every record that no other one takes. */
export function recalledKind(tags: readonly string[]): RecalledKind {
  return (
    RECALLED_KINDS.find((kind) => kind.tags.every((tag) => tags.includes(tag))) ??
    RECALLED_KINDS.at(-1)!
  );
}
