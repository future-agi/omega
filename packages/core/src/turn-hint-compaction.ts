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
 * cache holds. No option: a run that does not set it has recalled memory where `MemoryPolicy.recallPlacement` puts it.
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
