import type { Message } from "./types.js";
import { ownField } from "./own-fields.js";
import { runTurnContextKind } from "./run-turn-context.js";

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
    // The run's own context (recalled memory, the host's note) is sent whole: a line of it left out would change its meaning.
    const text = runTurnContextKind(message) === undefined ? newLines(message.content, memory) : message.content;
    if (text === undefined) continue;
    out.push({ ...message, content: text, metadata: { ...(ownField(message, "metadata") ?? {}), omegaTurnHintInline: true } });
  }
  return out;
}
