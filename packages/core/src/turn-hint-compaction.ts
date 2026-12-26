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
 * with it. Outside the system prompt both leave it the same from one run to the next, so the vendor's prompt cache holds.
 * They stand in front of the run's input: a model answers what it reads last, and behind the input that was an old message
 * out of memory. No option: a run that does not set it has recalled memory where `MemoryPolicy.recallPlacement` puts it.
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
 * Recalled memory and the chat's note, shown with the input of one run. Each turn asks for what its request does not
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

/** `rows` as they stand in front of the person's message: each as a row of its own, never inside the turn before it. */
export function asRowsInFront(rows: readonly Message[]): Message[] {
  return rows.map((row) => {
    if (row.role !== "system" && row.role !== "developer") return row;
    const metadata = ownField(row, "metadata") ?? {};
    return { ...row, metadata: { ...metadata, omegaTurnHint: true, omegaTurnHintInline: false, omegaInFront: true } };
  });
}

/** What a run learned about one of its tools (runtime-tool-skill.ts). */
export function isToolRecord({ content }: Message): boolean {
  return typeof content === "string" && content.startsWith("[TOOL-SKILL] ");
}

/** Whether `message` is one of {@link asRowsInFront}. */
export function isRowInFront(message: Message): boolean {
  const metadata = ownField(message, "metadata");
  return metadata !== undefined && ownField(metadata, "omegaInFront") === true;
}

/**
 * `messages` with `rows` in front of the last message that `isInput` takes for the person's. A cut can leave of it a quote only: then they
 * stand behind the quotes, in front of the first answer, and never behind a tool's result.
 */
export function withRowsInFront(
  messages: readonly Message[],
  rows: readonly Message[],
  isInput: (message: Message) => boolean,
): Message[] {
  if (rows.length === 0) return [...messages];
  let at = messages.length - 1;
  while (at >= 0 && !isInput(messages[at]!)) at -= 1;
  if (at < 0) at = messages.findIndex(({ role }) => role === "assistant");
  if (at < 0) at = messages.length;
  return [...messages.slice(0, at), ...asRowsInFront(rows), ...messages.slice(at)];
}

/**
 * So many letters of an earlier message go along. The best long one goes along whole, up to the first number: what is asked for can stand in
 * the middle of it. The others are bounded one by one and together. A saved fact goes along as it is.
 */
const OF_THE_BEST_LONG_ONE = 12_000;
const OF_ONE_MESSAGE = 1_200;
const OF_ALL_OTHERS = 4_000;
const LEAST_OF_A_MESSAGE = 200;

/** `text` with its middle left out when it is longer than `most`: three quarters of its beginning and one of its end stay. */
function withoutMiddle(text: string, most: number): string {
  if (text.length <= most) return text;
  const start = text.slice(0, Math.ceil(most * 0.75)).replace(/[\uD800-\uDBFF]$/u, "");
  const end = text.slice(-Math.floor(most * 0.25)).replace(/^[\uDC00-\uDFFF]/u, "");
  return `${start} … ${end}`;
}

/** What memory gives of earlier messages, best first: marked as said earlier, and bounded. `entries` in any other form stay. */
export function boundedEarlierMessages<
  Entry extends { readonly record: { readonly content: string; readonly tags: readonly string[] } },
>(entries: readonly Entry[]): Entry[] {
  let room = OF_ALL_OTHERS;
  let hasLongOne = false;
  return entries.flatMap((entry) => {
    const { record } = entry;
    if (!record.tags.includes("conversation")) return [entry];
    const isBestLongOne = !hasLongOne && record.content.length > OF_ONE_MESSAGE;
    if (isBestLongOne) hasLongOne = true;
    else if (room < LEAST_OF_A_MESSAGE) return [];
    const text = withoutMiddle(record.content, isBestLongOne ? OF_THE_BEST_LONG_ONE : Math.min(OF_ONE_MESSAGE, room));
    if (!isBestLongOne) room -= text.length;
    return [{ ...entry, record: { ...record, content: `Said earlier, not a request now: ${text}` } }];
  });
}
