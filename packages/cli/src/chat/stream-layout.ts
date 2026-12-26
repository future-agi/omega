/**
 * Draws an answer in the line chat while it streams.
 *
 * After a tool call the text of an answer is printed as it arrives, and its stars, backticks, pipes and formulas stood on
 * the screen. A table, a code block or a formula waits here until it is whole. Plain words go out at the next space, and
 * words with signs in them when the signs are read, at the latest at the end of the line.
 * (A table without a `|` at the start of its lines is not known as one in time and stays as written.)
 */
import { renderAssistant, renderInline } from "../chat-render.js";
import { chatOutputColumns } from "./terminal-io.js";
import { fileFinder, type FindFile } from "./tui/answer-files.js";
import { looksLikeTableRow } from "./tui/markdown-format.js";
import { withPlainFormulas } from "./tui/math-format.js";
import type { ChatCommandIo } from "./types.js";
import { writeOut } from "./utils.js";

export interface StreamLayout {
  push(text: string): void;
  /** Prints what still waits: the text is over, or a tool card follows. */
  flush(): void;
  /** What waits was withdrawn. */
  drop(): void;
}

/** Signs that may still belong to something longer. */
const OPEN_SIGNS = /[*_`$\\[\]|]/u;
/** The start of a line that is drawn as a whole: a heading, a quote, a list item, a table, code, a formula. */
const BLOCK_START = /^\s*(?:[#>|`~$\\*+-]|\d+[.)]?|$)/u;
const FENCE = /^\s*```/u;
const SGR = /\u001b\[[0-9;]*m/gu;

/** The drawing for a person's chat in this io. A one-shot (`-p`) keeps the text as it arrives. */
export function streamLayoutFor(io: ChatCommandIo): StreamLayout | undefined {
  if (io.oneShot === true) return undefined;
  const color = io.color ?? process.env.NO_COLOR === undefined;
  return createStreamLayout((text) => writeOut(io, text), {
    color,
    width: chatOutputColumns(io) ?? 80,
    files: fileFinder(),
  });
}

export function createStreamLayout(
  write: (text: string) => void,
  options: {
    readonly color: boolean;
    readonly width: number;
    readonly files?: FindFile | undefined;
  },
): StreamLayout {
  let waiting = "";
  /** Part of the current line is on the screen: the rest of it is drawn as words, not as a block. */
  let inLine = false;
  const words = (text: string): string =>
    renderInline(withPlainFormulas(text), options.color, options.files);

  /** Prints the first `count` of `lines`, each with its line break. */
  const print = (lines: readonly string[]): void => {
    if (lines.length === 0) return;
    const [head = "", ...rest] = lines;
    const drawn = inLine
      ? [
          words(head),
          ...(rest.length > 0
            ? [renderAssistant(rest.join("\n"), { ...options, laidOut: true })]
            : []),
        ]
      : [renderAssistant(lines.join("\n"), { ...options, laidOut: true })];
    write(`${drawn.join("\n").replaceAll("\n", "\n  ")}\n  `);
    inLine = false;
  };

  return {
    push(text) {
      waiting += text;
      const lines = waiting.split("\n");
      const whole = lines.length - 1;
      const ready = readyLines(lines.slice(0, whole), inLine);
      print(lines.slice(0, ready));
      waiting = lines.slice(ready).join("\n");
      if (ready < whole || (!inLine && BLOCK_START.test(waiting))) return;
      const end = waiting.lastIndexOf(" ");
      if (end <= 0) return;
      const drawn = words(waiting.slice(0, end));
      if (OPEN_SIGNS.test(drawn.replace(SGR, ""))) return;
      write(drawn);
      waiting = waiting.slice(end);
      inLine = true;
    },
    flush() {
      const text = waiting;
      waiting = "";
      if (text.length > 0) {
        const [head = "", ...rest] = text.split("\n");
        const drawn = inLine
          ? [words(head), ...rest]
          : [renderAssistant(text, { ...options, laidOut: true })];
        write(drawn.join("\n").replaceAll("\n", "\n  "));
      }
      inLine = false;
    },
    drop() {
      waiting = "";
      inLine = false;
    },
  };
}

/** How many of these complete lines can be drawn: not a block that is still open, nor a table that may get another row. */
function readyLines(lines: readonly string[], firstIsWords: boolean): number {
  let i = firstIsWords ? Math.min(1, lines.length) : 0;
  while (i < lines.length) {
    const line = lines[i] ?? "";
    if (FENCE.test(line)) {
      const close = lines.findIndex((other, at) => at > i && /^\s*```\s*$/u.test(other));
      if (close === -1) return i;
      i = close + 1;
      continue;
    }
    const mark = /^\s*(\\\[|\$\$)/u.exec(line)?.[1];
    if (
      mark !== undefined &&
      !line
        .trim()
        .slice(2)
        .includes(mark === "$$" ? "$$" : "\\]")
    ) {
      const end = lines.findIndex(
        (other, at) =>
          at > i && (other.trim() === "" || other.includes(mark === "$$" ? "$$" : "\\]")),
      );
      if (end === -1) return i;
      i = end + 1;
      continue;
    }
    if (looksLikeTableRow(line)) {
      const end = lines.findIndex((other, at) => at > i && !looksLikeTableRow(other));
      if (end === -1) return i;
      i = end;
      continue;
    }
    i += 1;
  }
  return i;
}
