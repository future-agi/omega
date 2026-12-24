/**
 * The lines ↑, ⌃R and double-Esc give back in one chat window, with the pastes behind their short tokens. Bounded like the
 * file they are loaded from, so a window that stays open for days does not keep every line it ever sent.
 */
import { INPUT_HISTORY_CAP } from "./input-history-store.js";
import { expandPastePlaceholders, samePastes, type CollapsedPaste } from "./paste-collapse.js";

/** How many recent lines keep their paste payloads for recall in token form. */
const RECALLED_PASTE_LINES_MAX = 64;

/**
 * `lines` with `entry` as the newest one; `lines` itself when it repeats the newest. `held` names the pastes of a line by
 * its position, oldest line first, and is brought up to date: a line that drops off the front moves every other one.
 */
export function rememberLine(
  lines: readonly string[],
  held: Map<number, readonly CollapsedPaste[]>,
  entry: string,
  pastes: readonly CollapsedPaste[] = [],
  cap = INPUT_HISTORY_CAP,
): readonly string[] {
  const newest = lines.length - 1;
  if (lines[newest] === entry && samePastes(held.get(newest) ?? [], pastes)) return lines;
  const next = [...lines, entry];
  if (pastes.length > 0) held.set(lines.length, pastes);
  // Beyond the limit an old line keeps its paste as plain text, never a token with nothing behind it.
  for (const [index, payloads] of held) {
    if (held.size <= RECALLED_PASTE_LINES_MAX) break;
    next[index] = expandPastePlaceholders(next[index] ?? "", payloads).text;
    held.delete(index);
  }
  const dropped = next.length - cap;
  if (dropped <= 0) return next;
  const kept = [...held];
  held.clear();
  for (const [index, payloads] of kept) if (index >= dropped) held.set(index - dropped, payloads);
  return next.slice(dropped);
}
