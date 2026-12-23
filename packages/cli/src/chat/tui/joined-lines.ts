/**
 * Lines that arrived in one read from a terminal that is not known to mark pastes (paste-markers.ts).
 *
 * They wait in the message box, because they may be a paste. When the person then presses Enter on a
 * `/command` or a `!command`, the later lines must not become part of it: they may be messages typed
 * quickly after it. So the box remembers which of its line breaks came that way, through every edit, and
 * such a command runs with its own line only. A line break the person made (Shift+Enter, a marked paste,
 * the editor) is not remembered and keeps its command whole.
 */

/** Positions of the remembered line breaks in a text, ascending. */
type Breaks = readonly number[];

/** Where `breaks` of `before` are in `after`, when one part of the text changed. A changed break is dropped. */
export function moveBreaks(breaks: Breaks, before: string, after: string): Breaks {
  if (breaks.length === 0 || before === after) return breaks;
  const shorter = Math.min(before.length, after.length);
  let head = 0;
  while (head < shorter && before[head] === after[head]) head += 1;
  let tail = 0;
  while (
    tail < shorter - head &&
    before[before.length - 1 - tail] === after[after.length - 1 - tail]
  )
    tail += 1;
  return breaks.flatMap((at) =>
    at < head ? [at] : at >= before.length - tail ? [at + after.length - before.length] : [],
  );
}

export interface JoinedLines {
  /** The box now holds `text`. */
  follow(text: string): void;
  /** `length` characters were put into the box in one unmarked read, `fromEnd` characters before its end. */
  add(fromEnd: number, length: number): void;
  /**
   * When `text` (sent from the box) is a command with such a line break: the command's own line and the
   * lines after it. Otherwise `undefined`, and the text is sent whole.
   */
  split(text: string): { readonly command: string; readonly rest: string } | undefined;
}

/** How many texts with such breaks are remembered. */
const RECENT_MAX = 8;

export function createJoinedLines(): JoinedLines {
  let text = "";
  let breaks: Breaks = [];
  /** Texts that held such breaks, newest first: history recall, an overlay and a send replace the box's text. */
  let recent: readonly { readonly text: string; readonly breaks: Breaks }[] = [];
  const keep = (): void => {
    if (breaks.length > 0)
      recent = [{ text, breaks }, ...recent.filter((held) => held.text !== text)].slice(
        0,
        RECENT_MAX,
      );
  };
  return {
    follow(next) {
      breaks = recent.find((held) => held.text === next)?.breaks ?? moveBreaks(breaks, text, next);
      text = next;
      keep();
    },
    add(fromEnd, length) {
      const start = text.length - fromEnd;
      const added = breaksIn(text, start, start + length);
      breaks = [...new Set([...breaks, ...added])].sort((a, b) => a - b);
      keep();
    },
    split(sent) {
      const line = sent.trim();
      if (!/^[/!]/u.test(line)) return undefined;
      const held = recent.find((candidate) => candidate.text.trimEnd().endsWith(line));
      if (held === undefined) return undefined;
      const start = held.text.trimEnd().length - line.length;
      const at = held.breaks.find((position) => position > start);
      if (at === undefined || at - start >= line.length) return undefined;
      return { command: line.slice(0, at - start), rest: line.slice(at - start + 1) };
    },
  };
}

function breaksIn(text: string, start: number, end: number): Breaks {
  const found: number[] = [];
  for (let at = text.indexOf("\n", start); at !== -1 && at < end; at = text.indexOf("\n", at + 1))
    found.push(at);
  return found;
}

/** The chat's message box. The start screen and the App each have a draft, but it is one box to the person. */
export const joinedLines: JoinedLines = createJoinedLines();
