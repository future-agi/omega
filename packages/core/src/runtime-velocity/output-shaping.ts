/**
 * How a command output that is too long is shown: one third from its start, two thirds from its end. The start names the
 * command's context and first error, the end holds the summary. The whole output stays readable from its saved copy, and
 * {@link TruncatedOutputs} counts how often the model went back to one.
 */
import {
  COMMAND_OUTPUT_HEAD_SHARE,
  type CommandOutputView,
  viewCommandOutputWithHeadShare,
} from "../command-output-view.js";
import type { ToolCall, ToolResult } from "../types.js";

/**
 * Each line as a terminal leaves it: of the frames a progress bar drew over each other with carriage returns, the last
 * one that is not blank. The number of lines does not change, so a line number still fits the saved copy.
 */
export function collapseCarriageReturns(text: string): string {
  if (!text.includes("\r")) return text;
  return text
    .split("\n")
    .map((line) => {
      const ending = line.endsWith("\r") ? "\r" : "";
      const body = ending === "" ? line : line.slice(0, -1);
      if (!body.includes("\r")) return line;
      const frames = body.split("\r");
      return `${frames.filter((frame) => frame.trim() !== "").at(-1) ?? ""}${ending}`;
    })
    .join("\n");
}

const startOfLine = (text: string, line: number): number => {
  let at = 0;
  for (let current = 1; current < line; current += 1) at = text.indexOf("\n", at) + 1;
  return at;
};

/**
 * The head and tail to show of `text`, or undefined when it fits. Offsets and line numbers are those of `text` itself,
 * also when carriage-return frames were left out of what is shown, so the omitted range can be read from the saved copy.
 */
export function shapeCommandOutput(
  text: string,
  budget: number,
  headShare = COMMAND_OUTPUT_HEAD_SHARE,
): CommandOutputView | undefined {
  const whole = viewCommandOutputWithHeadShare(text, budget, headShare);
  if (whole === undefined || !text.includes("\r")) return whole;
  const collapsed = collapseCarriageReturns(text);
  if (collapsed === text) return whole;
  const view = viewCommandOutputWithHeadShare(collapsed, budget, headShare);
  // Without its frames it fits: then nothing but frames is left out, and the caller shows it whole.
  if (view === undefined) return undefined;
  const isWholeLines =
    (view.omittedStart === 0 || collapsed[view.omittedStart - 1] === "\n") &&
    collapsed[view.omittedEnd - 1] === "\n";
  // A cut inside a line has no place of its own in the raw text.
  if (!isWholeLines) return whole;
  const omittedStart = startOfLine(text, view.firstOmittedLine);
  const omittedEnd = startOfLine(text, view.lastOmittedLine + 1);
  return { ...view, omittedStart, omittedEnd, omittedChars: omittedEnd - omittedStart };
}

export interface TruncatedOutputCounts {
  /** Outputs that were cut and saved. */
  readonly saved: number;
  /** Of those, the ones a later call opened. */
  readonly reread: number;
}

const savedPaths = (content: unknown): readonly string[] => {
  if (content === null || typeof content !== "object" || !Object.hasOwn(content, "evidence"))
    return [];
  const { evidence } = content as { readonly evidence: unknown };
  if (evidence === null || typeof evidence !== "object") return [];
  return ["stdoutFile", "stderrFile"].flatMap((key) => {
    const path: unknown = Object.hasOwn(evidence, key)
      ? (evidence as Readonly<Record<string, unknown>>)[key]
      : undefined;
    return typeof path === "string" && path !== "" ? [path] : [];
  });
};

/** Which saved outputs of a run a later tool call opened. */
export class TruncatedOutputs {
  readonly #opened = new Map<string, boolean>();

  /** Reads one turn's calls and their results: a call that names an earlier saved output opened it. */
  observe(calls: readonly ToolCall[], results: readonly (ToolResult | undefined)[]): void {
    if (this.#opened.size > 0) {
      const asked = calls.map((call) => JSON.stringify(call.arguments)).join("\n");
      for (const path of this.#opened.keys())
        if (asked.includes(JSON.stringify(path).slice(1, -1))) this.#opened.set(path, true);
    }
    for (const path of results.flatMap((result) => savedPaths(result?.content)))
      this.#opened.set(path, false);
  }

  /** The counts, or undefined when no output of the run was cut. */
  counts(): TruncatedOutputCounts | undefined {
    if (this.#opened.size === 0) return undefined;
    const opened = [...this.#opened.values()];
    return { saved: opened.length, reread: opened.filter(Boolean).length };
  }
}

/** Whether a run's content shows the reader anything: text that is not blank, or a part that is not text. */
export function hasVisibleOutput(
  content: string | readonly { readonly type: string; readonly text?: string }[],
): boolean {
  if (typeof content === "string") return content.trim() !== "";
  return content.some((part) => part.type !== "text" || (part.text ?? "").trim() !== "");
}
