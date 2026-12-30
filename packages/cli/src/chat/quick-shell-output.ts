/**
 * How a `!` command's output is shown in the chat transcript: bounded, with progress frames resolved.
 *
 * The transcript paints every line it is given, so a multi-megabyte output exhausted the heap. The display keeps the
 * last frame of each `\r` progress line and, for a long output, its first and last lines with repetitive runs
 * collapsed by the same compressor the model's shell tools use. Characters are capped too, for very long lines.
 */
import {
  collapseTerminalProgressAndRepeats,
  resolveCarriageReturnFrames,
  viewCommandOutput,
} from "@omega/core";

/** Leading lines of a `!` output kept for display. */
export const QUICK_SHELL_HEAD_LINES = 200;
/** Trailing lines of a `!` output kept for display, where errors and summaries usually are. */
export const QUICK_SHELL_TAIL_LINES = 50;
/** Characters of a `!` output shown after the line cap. */
export const QUICK_SHELL_DISPLAY_CHARS = 16_000;

/** The text shown for one `!` output stream. Short outputs without `\r` are returned unchanged. */
export function quickShellDisplayText(raw: string): string {
  const { text } = resolveCarriageReturnFrames(raw);
  const lines = text.split("\n");
  const kept = QUICK_SHELL_HEAD_LINES + QUICK_SHELL_TAIL_LINES;
  const bounded =
    lines.length <= kept
      ? text
      : [
          collapse(lines.slice(0, QUICK_SHELL_HEAD_LINES).join("\n")),
          `[… ${lines.length - kept} lines hidden …]`,
          collapse(lines.slice(-QUICK_SHELL_TAIL_LINES).join("\n")),
        ].join("\n");
  const view = viewCommandOutput(bounded, QUICK_SHELL_DISPLAY_CHARS);
  if (view === undefined) return bounded;
  const head = view.head.endsWith("\n") || view.head.length === 0 ? view.head : `${view.head}\n`;
  return `${head}[… ${view.omittedChars} chars hidden …]\n${view.tail}`;
}

function collapse(text: string): string {
  return collapseTerminalProgressAndRepeats(text).text;
}
