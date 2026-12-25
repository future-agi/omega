/**
 * One step of the agent in plain words: what kind of work it is, what it is about, how it ended.
 * The running rows, the closing rows and the list of steps (Ctrl+O) all speak through this file.
 */
import { statSync } from "node:fs";
import path from "node:path";
import stringWidth from "string-width";
import { sanitizeExternalTerminalText } from "../terminal-text-sanitizer.js";
import { summarizeDiff } from "./markdown-format.js";
import {
  isOwnTool,
  screenCause,
  screenFailure,
  screenToolDetail,
  screenToolName,
  screenToolOutcome,
} from "./plain-screen.js";
import { isFileWriterTool } from "./tool-diff-evidence.js";
import { readToolOutputFile } from "./tool-output-artifacts.js";
import { outsideFolderSentence } from "../own-folder-refusal.js";
import { deriveTuiToolState } from "./tool-result-status.js";
import { isToolCutOffCard, whyToolDidNotRun } from "./turn-error-copy.js";
import { filesTouchedInDiffs } from "./turn-summary.js";
import type { TuiTool } from "./types.js";

export type StepKind = "read" | "search" | "list" | "open" | "run" | "change" | "use";
/** `notRun`: a rule or the person said no. `cut`: it was running when the work was stopped. */
export type StepState = "running" | "ok" | "failed" | "notRun" | "cut";

export const STEP_WORDS: Readonly<
  Record<StepKind, { readonly now: string; readonly past: string }>
> = {
  read: { now: "reading", past: "read" },
  search: { now: "searching", past: "searched" },
  list: { now: "listing", past: "listed" },
  open: { now: "opening", past: "opened" },
  run: { now: "running", past: "ran" },
  change: { now: "changing", past: "changed" },
  use: { now: "using", past: "used" },
};

const KINDS: readonly (readonly [StepKind, RegExp])[] = [
  ["run", /^(?:terminal_exec|shell|bash|sh|exec|run_command)$/u],
  ["read", /^(?:file_read|read_file|cat|view)$/u],
  [
    "search",
    /^(?:grep|ripgrep|rg|file_search|search_files|find_files|find|glob|web_search|search_web)$/u,
  ],
  ["list", /^(?:file_list|list_files|list_directory|ls)$/u],
  ["open", /^(?:web_fetch|web_scrape|fetch_url|browser_navigate|browser_open)$/u],
  [
    "change",
    /^(?:file_delete|delete_file|rm|create_file|str_replace|apply_patch|patch|write_file|file_edit)$/u,
  ],
];

/** The name without the mark of a team member's call (`society:file_read`). */
function ownName(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/^(?:society|elastic):/u, "");
}

export function isTeamStep(name: string): boolean {
  return ownName(name) !== name.trim().toLowerCase();
}

export function stepKind(name: string): StepKind {
  if (isFileWriterTool(name)) return "change";
  const bare = ownName(name);
  return KINDS.find(([, shape]) => shape.test(bare))?.[0] ?? "use";
}

/** Omega's look-ups about itself: counted and listed, but never named on the running rows. */
export function isOwnStep(name: string): boolean {
  return isOwnTool(ownName(name));
}

/** Steps that only look. Everything else can change a file, and only for its own edits Omega knows which. */
export function onlyLooks(name: string): boolean {
  const kind = stepKind(name);
  return kind === "use"
    ? /^(?:tool_search|\w+_status|inspect_\w+|task_tree_receipts|plan_task_tree)$/u.test(
        ownName(name),
      )
    : kind !== "run" && kind !== "change";
}

export function oneLine(text: string): string {
  return sanitizeExternalTerminalText(text).replace(/\s+/gu, " ").trim();
}

/** What a step is about: the command, the file, the words that are searched. */
export function stepAbout(tool: Pick<TuiTool, "name" | "detail" | "raw">): string {
  const kind = stepKind(tool.name);
  const name = ownName(tool.name);
  const detail = oneLine(screenToolDetail(name, tool.detail) ?? "");
  switch (kind) {
    case "run":
      return oneLine(wholeCommand(tool.raw) ?? detail) || "a command";
    case "read":
    case "change":
      return pathInReceipt(tool.raw) ?? (detail || "a file");
    case "list":
      return detail === "" || detail === "." || detail === "./" ? "this folder" : detail;
    case "search": {
      if (/web/u.test(name)) return detail === "" ? "the web" : `the web for ${detail}`;
      const place = /"path":\s*"([^"\\]{1,200})"/u.exec(tool.raw?.slice(-2_000) ?? "")?.[1];
      return place === undefined || detail === "" || place === "." || detail.includes(" in ")
        ? detail || "files"
        : `${detail} in ${place}`;
    }
    case "open":
      return detail || "a page";
    default:
      return [screenToolName(name), detail].filter((part) => part !== "").join(" · ");
  }
}

/** The whole command line of a shell call; the row of the event cuts it after 60 characters. */
export function wholeCommand(receipt: string | undefined): string | undefined {
  if (receipt === undefined || !receipt.includes('"commandLine"')) return undefined;
  try {
    const parsed = JSON.parse(receipt) as { evidence?: { commandLine?: unknown } };
    const line = parsed.evidence?.commandLine;
    const last = Array.isArray(line) ? (line as unknown[]).at(-1) : undefined;
    return typeof last === "string" && last.trim() !== "" ? last : undefined;
  } catch {
    return undefined; // cut in the middle: the short form of the event stays
  }
}

function pathInReceipt(receipt: string | undefined): string | undefined {
  const found = /^\{\s*"path":\s*"([^"\\]+)"/u.exec(receipt ?? "")?.[1];
  return found === undefined ? undefined : oneLine(found);
}

export interface StepEnd {
  readonly state: Exclude<StepState, "running">;
  /** Lines of output; undefined when the step has none that count (a change, a page). */
  readonly lines?: number;
  /** The result in a few words: "14 matches", "+2 −1", or why it failed. */
  readonly result: string;
  /** The last lines of a command that failed, three at most. */
  readonly tail: readonly string[];
  readonly added?: number;
  readonly removed?: number;
  /** The files a writer changed, from its own evidence. */
  readonly files: readonly string[];
}

/** An output longer than this is not read again for its end and its number of lines. */
const LONG_OUTPUT_BYTES = 4 * 1024 * 1024;

/** The saved output of a long step. The event carries only its beginning. */
export function readSavedOutput(file: string): string | undefined {
  try {
    return statSync(file).size > LONG_OUTPUT_BYTES ? undefined : readToolOutputFile(file);
  } catch {
    return undefined;
  }
}

export function stepEnd(tool: TuiTool, readOutput: (file: string) => string | undefined): StepEnd {
  const kind = stepKind(tool.name);
  const output = plainOutput(tool.output ?? "");
  const files = isFileWriterTool(tool.name) && output !== "" ? filesTouchedInDiffs([output]) : [];
  const none = { tail: [], files };
  if (deriveTuiToolState(tool) !== "failed") {
    if (kind === "run") {
      const whole =
        (tool.outputPath === undefined ? undefined : readOutput(tool.outputPath)) ?? output;
      return { state: "ok", result: "", lines: isBareExit(tool) ? 0 : countLines(whole), ...none };
    }
    if (kind === "change") {
      const { totalAdded: added, totalRemoved: removed } = summarizeDiff(output);
      return {
        state: "ok",
        result: added + removed > 0 ? `+${added} −${removed}` : "",
        added,
        removed,
        ...none,
      };
    }
    const outcome = oneLine(screenToolOutcome(ownName(tool.name), tool.summary) ?? "");
    const items = /^(\d+) items?$/u.exec(outcome)?.[1];
    return {
      state: "ok",
      result:
        kind === "list" && items !== undefined
          ? `${items} ${items === "1" ? "entry" : "entries"}`
          : outcome,
      ...none,
    };
  }
  const notRun = whyToolDidNotRun(output);
  if (notRun !== undefined) {
    const why = outsideFolderSentence(output);
    return { state: "notRun", result: notRun, ...none, tail: why === undefined ? [] : [why] };
  }
  if (isToolCutOffCard(output)) return { state: "cut", result: "", ...none };
  if (kind !== "run") {
    const cause = oneLine(
      isBareFailure(tool)
        ? causeInReceipt(tool.raw)
        : screenCause(screenFailure(output).split("\n")[0] ?? ""),
    );
    return { state: "failed", result: cause, tail: cause === "" ? [] : [cause], files };
  }
  const whole = (tool.outputPath === undefined ? undefined : readOutput(tool.outputPath)) ?? output;
  if (isBareExit(tool)) return { state: "failed", result: "without output", lines: 0, ...none };
  const tail = lastLines(screenFailure(whole), 3);
  const result = endedEarly(tool.summary ?? "") ?? oneLine(tail.at(-1) ?? "without output");
  return { state: "failed", result, lines: countLines(whole), tail, files };
}

/** A card that holds nothing but the word "failed". */
export function isBareFailure(tool: Pick<TuiTool, "output" | "summary" | "state">): boolean {
  return tool.state === "failed" && /^(?:failed)?$/u.test(tool.output?.trim() ?? "");
}

/** The first sentence of the cause that the result itself names; empty when it names none. */
function causeInReceipt(receipt: string | undefined): string {
  try {
    const { error } = JSON.parse(receipt ?? "") as { readonly error?: unknown };
    if (typeof error !== "string") return "";
    return /^edit \d+: oldString not found/u.test(error)
      ? "the text to replace is not in the file"
      : (/^.*?(?=\. |\n|$)/u.exec(error)?.[0] ?? "");
  } catch {
    return ""; // cut in the middle, or no such receipt
  }
}

/** A command that did not end by itself (tool-result-summary.ts, `shellTerminationLabel`). */
function endedEarly(summary: string): string | undefined {
  if (/ · timed out$/u.test(summary)) return "it took too long and was ended";
  return / · killed by \w+$/u.test(summary) ? "it was ended from outside" : undefined;
}

/** A command without output: its card then holds only the summary, "exit 3". */
function isBareExit(tool: TuiTool): boolean {
  const output = tool.output?.trim() ?? "";
  return output === "" || (output === tool.summary?.trim() && /^exit \d+$/u.test(output));
}

/** Lines of an output, also the ones that the engine left out of a long one because they look alike. */
export function countLines(text: string): number {
  const body = text.replace(/\n+$/u, "");
  if (body === "") return 0;
  let lines = body.split("\n").length;
  for (const [, n] of body.matchAll(LEFT_OUT_RE)) lines += Number(n) - 1;
  return lines;
}

const LEFT_OUT_RE = /^… (\d+) lines that look alike are left out$/gmu;

/** An output in plain words where the engine shortened it (core, command-output-spill.ts). */
export function plainOutput(text: string): string {
  if (!text.includes("[Salience compressor collapsed ")) return text;
  return text
    .replace(
      /^\[Salience compressor collapsed \d+ progress frames and \d+ repetitive lines\.\]\n/u,
      "",
    )
    .replace(
      /^\[… (\d+) similar lines? collapsed …\]$/gmu,
      "… $1 lines that look alike are left out",
    );
}

/** The last lines that are not empty, tabs opened, without control characters. */
export function lastLines(text: string, count: number): readonly string[] {
  const found: string[] = [];
  let end = text.length;
  while (end > 0 && found.length < count) {
    const from = text.lastIndexOf("\n", end - 1) + 1;
    const line = sanitizeExternalTerminalText(text.slice(from, end))
      .replaceAll("\t", "  ")
      .trimEnd();
    if (line.trim() !== "") found.unshift(line);
    end = from - 1;
  }
  return found;
}

/** `84,213`. */
export function count(n: number): string {
  return Math.max(0, Math.trunc(n)).toLocaleString("en-US");
}

export function plural(n: number, one: string, many = `${one}s`): string {
  return `${count(n)} ${n === 1 ? one : many}`;
}

/** The time a step took: `6.1s` below ten seconds, `12s`, `1m 04s`, `2h 05m`. */
export function stepTime(ms: number): string {
  return ms < 950
    ? `${(Math.max(0, ms) / 1000).toFixed(1)}s`
    : ms < 9_950
      ? `${(ms / 1000).toFixed(1).replace(/\.0$/u, "")}s`
      : longTime(ms);
}

/** `12s`, `4m 02s`, `13h 42m`, `3d 04h`. */
export function longTime(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  const two = (n: number): string => String(n).padStart(2, "0");
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3_600) return `${Math.floor(seconds / 60)}m ${two(seconds % 60)}s`;
  if (seconds < 86_400)
    return `${Math.floor(seconds / 3_600)}h ${two(Math.floor((seconds % 3_600) / 60))}m`;
  return `${Math.floor(seconds / 86_400)}d ${two(Math.floor((seconds % 86_400) / 3_600))}h`;
}

/** The time of day, `02:24`. */
export function clockTime(at: number, seconds = false): string {
  const date = new Date(at);
  const two = (n: number): string => String(n).padStart(2, "0");
  const minutes = `${two(date.getHours())}:${two(date.getMinutes())}`;
  return seconds ? `${minutes}:${two(date.getSeconds())}` : minutes;
}

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** Cut a text at its end so that it takes at most `width` cells. */
export function fit(text: string, width: number): string {
  if (width <= 0) return "";
  if (stringWidth(text) <= width) return text;
  let cells = 0;
  let kept = "";
  for (const { segment } of graphemes.segment(text)) {
    const next = stringWidth(segment);
    if (cells + next > width - 1) break;
    kept += segment;
    cells += next;
  }
  return `${kept.trimEnd()}…`;
}

export function cells(text: string): number {
  return stringWidth(text);
}

/** Text at the left, `right` at the right edge. The right side is kept, the left one is cut. */
export function spread(left: string, right: string, width: number): string {
  if (right === "" || width < cells(right) + 4) return fit(left, width);
  const room = fit(left, width - cells(right) - 2);
  return room + " ".repeat(width - cells(room) - cells(right)) + right;
}

/** The file's own name; the whole path when two files of the list share it. */
export function shortNames(files: readonly string[]): readonly string[] {
  const seen = new Map<string, number>();
  for (const file of files) seen.set(path.basename(file), (seen.get(path.basename(file)) ?? 0) + 1);
  return files.map((file) => (seen.get(path.basename(file)) === 1 ? path.basename(file) : file));
}

/** The first sentences of what the agent said, without markdown signs. */
export function plainSentences(text: string): string {
  const prose = text
    .split("\n")
    .filter((line) => !/^\s*(?:```|~~~|\||[-*_]{3,}\s*$)/u.test(line))
    .map((line) => line.replace(/^\s*(?:#{1,6}\s+|>\s?|[-*+]\s+|\d+[.)]\s+)/u, ""))
    .join(" ");
  return oneLine(
    prose
      .replace(/!?\[([^\]]*)\]\([^)]*\)/gu, "$1")
      .replace(/(\*\*|__|`+)(.+?)\1/gu, "$2")
      .replace(/(^|\s)[*_](\S[^*_]*?)[*_](?=[\s.,;:!?]|$)/gu, "$1$2"),
  );
}

/** As many whole sentences as fit; when the first one does not, it is cut. */
export function fitSentences(text: string, width: number): string {
  if (cells(text) <= width) return text;
  let kept = "";
  for (const { 0: sentence } of text.matchAll(/.*?(?:[.!?。！？](?=\s|$)|[。！？]|$)\s*/gu)) {
    if (sentence === "" || cells((kept + sentence).trimEnd()) > width) break;
    kept += sentence;
  }
  return kept.trim() === "" ? fit(text, width) : kept.trimEnd();
}
