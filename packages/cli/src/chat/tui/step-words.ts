/**
 * One step of the agent in plain words: what kind of work it is, what it is about, how it ended.
 * The running rows, the closing rows and the list of steps (Ctrl+O) all speak through this file.
 */
import { statSync } from "node:fs";
import path from "node:path";
import { cellWidth, headOf } from "../cell-width.js";
import { sanitizeExternalTerminalText } from "../terminal-text-sanitizer.js";
import { type DiffFileSummary, summarizeDiff } from "./markdown-format.js";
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
import { isToolCutOffCard, wayOutOnCard, whyToolDidNotRun } from "./turn-error-copy.js";
import { filesTouchedInDiffs } from "./turn-summary.js";
import type { TuiTool } from "./types.js";

export type StepKind =
  | "read"
  | "search"
  | "list"
  | "open"
  | "run"
  | "change"
  | "delete"
  | "move"
  | "copy"
  | "answer"
  | "use";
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
  delete: { now: "deleting", past: "deleted" },
  move: { now: "moving", past: "moved" },
  copy: { now: "copying", past: "copied" },
  answer: { now: "answering", past: "answered" },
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
  ["open", /^(?:web_fetch|web_scrape|fetch_url|browser_navigate|browser_open|open_page)$/u],
  ["change", /^(?:create_file|str_replace|apply_patch|patch|write_file|file_edit)$/u],
  ["delete", /^(?:file_delete|delete_file|remove_file|rm)$/u],
  ["move", /^(?:file_move|move_file|file_rename|rename_file|mv)$/u],
  ["copy", /^(?:file_copy|copy_file|cp)$/u],
  // Its name says research, but it opens nothing: many answers of the model at once.
  ["answer", /^wide_research$/u],
];

/** Steps of Omega's own file tools: it knows which files they touched. */
export function isFileWork(kind: StepKind): boolean {
  return kind === "change" || kind === "delete" || kind === "move" || kind === "copy";
}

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

export function stepKind(tool: Pick<TuiTool, "name" | "detail" | "whole" | "raw">): StepKind {
  const kind = kindOfName(tool.name);
  // One tool does both: a copy leaves the first file where it is.
  return kind === "move" && movedPaths(tool).copied ? "copy" : kind;
}

function kindOfName(name: string): StepKind {
  if (isFileWriterTool(name)) return "change";
  const bare = ownName(name);
  return KINDS.find(([, shape]) => shape.test(bare))?.[0] ?? "use";
}

/** Omega's look-ups about itself: counted and listed, but never named on the running rows. */
export function isOwnStep(name: string): boolean {
  return isOwnTool(ownName(name));
}

/** The call that hands the work to helpers and waits for them. */
export function runsAgents(name: string): boolean {
  return screenToolName(ownName(name)) === "Run agents";
}

/** The words of {@link stepAbout} for a search on the web. */
export function isWebSearch(about: string): boolean {
  return /^the web(?: for |$)/u.test(about);
}

/** A call that only looks: how much of it is written says nothing. */
export const NEXT_STEP = "the next step";

export const A_COMMAND = "a command";

/** What the model writes when it writes a call: `index.html`, `a command`. */
export function writtenCall(name: string, file: string | undefined): string {
  const kind = kindOfName(name);
  if (kind === "run") return A_COMMAND;
  if (kind === "change") return oneLine(file ?? "") || "a file";
  return NEXT_STEP;
}

/** Steps that only look. Everything else can change a file, and only for its own edits Omega knows which. */
export function onlyLooks(name: string): boolean {
  const kind = kindOfName(name);
  return kind === "use"
    ? /^(?:tool_search|\w+_status|inspect_\w+|task_tree_receipts|plan_task_tree)$/u.test(
        ownName(name),
      )
    : kind !== "run" && !isFileWork(kind);
}

export function oneLine(text: string): string {
  return sanitizeExternalTerminalText(text).replace(/\s+/gu, " ").trim();
}

/** What `wide_research` did: the person must not take its answers for something that was read. */
export const FROM_THE_MODEL = "from what the model knows, nothing was looked up";

/** What a step is about: the command, the file, the words that are searched. */
export function stepAbout(tool: Pick<TuiTool, "name" | "detail" | "whole" | "raw">): string {
  const kind = stepKind(tool);
  const name = ownName(tool.name);
  const detail = oneLine(screenToolDetail(name, tool.detail) ?? "");
  // A call without a path of its own (`patch=…`) stays as short as it was.
  const called =
    tool.whole === undefined || /^\w+=/u.test(tool.whole) ? detail : oneLine(tool.whole);
  const file = pathInReceipt(tool.raw) ?? (called || "a file");
  switch (kind) {
    case "run":
      return oneLine(tool.whole ?? wholeCommand(tool.raw) ?? detail) || "a command";
    case "read":
    case "change":
      return file;
    case "delete":
      return `${file}${isFolderInReceipt(tool.raw) ? "/" : ""}`;
    case "move":
    case "copy": {
      const { from, to } = movedPaths(tool);
      return from === undefined || to === undefined
        ? (from ?? (detail || "a file"))
        : `${from} to ${to}`;
    }
    case "list":
      // Without a path of its own the call shows another argument: `maxEntries=50`.
      return /^(?:\.?\/?|\w+=\S*(?:\s+\w+=\S*)*)$/u.test(detail) ? "this folder" : detail;
    case "search": {
      if (/web/u.test(name)) return detail === "" ? "the web" : `the web for ${detail}`;
      const place = /"path":\s*"([^"\\]{1,200})"/u.exec(tool.raw?.slice(-2_000) ?? "")?.[1];
      return place === undefined || detail === "" || place === "." || detail.includes(" in ")
        ? detail || "files"
        : `${detail} in ${place}`;
    }
    case "open":
      return detail || "a page";
    case "answer":
      return FROM_THE_MODEL;
    default:
      return [runsAgents(name) ? "Run helpers" : screenToolName(name), detail]
        .filter((part) => part !== "")
        .join(" · ");
  }
}

/** The whole command line of a shell call from its result, when nobody saw it begin: the detail is cut after 60 characters. */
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

/** From where to where a file went: from the result, or from the call while there is none. */
function movedPaths(tool: Pick<TuiTool, "detail" | "whole" | "raw">): {
  readonly from: string | undefined;
  readonly to: string | undefined;
  readonly copied: boolean;
} {
  const call = tool.whole ?? tool.detail ?? "";
  const inCall = (name: string): string | undefined =>
    new RegExp(`(?:^| )${name}=(.+?)(?= (?:from|to)=| (?:copy|overwrite)(?: |$)|$)`, "u").exec(
      call,
    )?.[1];
  const receipt = fieldsOf(tool.raw);
  const evidence = fieldsOf(receipt.evidence);
  const place = (name: "from" | "to"): string | undefined => {
    const said = [receipt[name], evidence[name], inCall(name)].find(
      (it): it is string => typeof it === "string" && it.trim() !== "",
    );
    return said === undefined ? undefined : oneLine(said);
  };
  return {
    from: place("from"),
    to: place("to"),
    // The result knows it; in the call the word can be a part of a name (`from=my copy to=b`).
    copied:
      typeof receipt.copied === "boolean"
        ? receipt.copied
        : /^copy (?:from|to)=| to=.* copy(?: overwrite)?$/u.test(call),
  };
}

/** The fields of a result; none when it was cut in the middle, or is no object. */
function fieldsOf(value: unknown): Readonly<Record<string, unknown>> {
  try {
    const found: unknown = typeof value === "string" ? JSON.parse(value) : value;
    return typeof found === "object" && found !== null ? (found as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function isFolderInReceipt(receipt: string | undefined): boolean {
  return fieldsOf(receipt).kind === "directory";
}

/** `mod005.ts to archive/five.ts`; within one folder both names are short. */
export function movedWords(from: string, to: string): string {
  return `${path.basename(from)} to ${path.dirname(from) === path.dirname(to) ? path.basename(to) : to}`;
}

function pathInReceipt(receipt: string | undefined): string | undefined {
  const found = /^\{\s*"path":\s*"([^"\\]+)"/u.exec(receipt ?? "")?.[1];
  return found === undefined ? undefined : oneLine(found);
}

/**
 * The word for a step that has ended. What failed was not done, so it reads `changing`; a command ran all the same.
 */
export function endedWord(kind: StepKind, state: StepState): string {
  if (state === "notRun") return "not run";
  if (state === "cut") return "cut off";
  return STEP_WORDS[kind][state === "failed" && kind !== "run" ? "now" : "past"];
}

export interface StepEnd {
  readonly state: Exclude<StepState, "running">;
  /** Lines of output; undefined when the step has none that count (a change, a page). */
  readonly lines?: number;
  /** The result in a few words: "14 matches", "+2 −1", or why it failed. */
  readonly result: string;
  /** Of a command that failed: the line that says why and what follows it, or its last lines; three at most. */
  readonly tail: readonly string[];
  readonly added?: number;
  readonly removed?: number;
  /** The changed file lies outside the open folder: `/diff` does not show it. */
  readonly outside?: true;
  /** The files that were written or deleted; those of a writer are from its own evidence. */
  readonly files: readonly string[];
  /** Those of them that were not there before. */
  readonly created?: readonly string[];
  /** It wrote what was there already. */
  readonly unchanged?: true;
  /** The changed lines of each one, where the card has them. */
  readonly changes?: readonly DiffFileSummary[];
  /** The old and the new place of a file that was moved or copied. */
  readonly moved?: readonly [from: string, to: string];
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

/** What tool-result-summary.ts says of a file outside the open folder. Such a change has no diff on its card. */
function outsideChange(summary: string | undefined) {
  const lines = /^(?:new file|changed) outside the open folder · \+(\d+) −(\d+)$/u.exec(
    summary ?? "",
  );
  return lines === null
    ? undefined
    : { totalAdded: Number(lines[1]), totalRemoved: Number(lines[2]) };
}

function savedWhole(
  tool: TuiTool,
  readOutput: (file: string) => string | undefined,
): string | undefined {
  return tool.outputPath === undefined ? undefined : readOutput(tool.outputPath);
}

function newFilesIn(diff: string): readonly string[] {
  const heads = [...diff.matchAll(/^--- \/dev\/null\r?\n(\+\+\+ [^\n]+)$/gmu)];
  return filesTouchedInDiffs(heads.map(([, head]) => head!));
}

export function stepEnd(tool: TuiTool, readOutput: (file: string) => string | undefined): StepEnd {
  const kind = stepKind(tool);
  const output = plainOutput(tool.output ?? "");
  const files = isFileWriterTool(tool.name) && output !== "" ? filesTouchedInDiffs([output]) : [];
  const none = { tail: [], files };
  if (deriveTuiToolState(tool) !== "failed") {
    if (kind === "run") {
      const lines = tool.facts?.lines ?? countLines(savedWhole(tool, readOutput) ?? output);
      return { state: "ok", result: "", lines: isBareExit(tool) ? 0 : lines, ...none };
    }
    if (kind === "change") {
      // The event carries only the beginning of a long change: its counts come from the saved whole.
      const isCut = output.endsWith("\n…(truncated)") && tool.outputPath !== undefined;
      const whole = (isCut ? readOutput(tool.outputPath) : undefined) ?? output;
      const outside = outsideChange(tool.summary);
      const lines = summarizeDiff(whole);
      const { totalAdded: added, totalRemoved: removed } = outside ?? lines;
      return {
        state: "ok",
        result: added + removed > 0 ? `+${added} −${removed}` : "",
        added,
        removed,
        ...none,
        ...(outside === undefined ? { changes: lines.files } : {}),
        // An empty file has no lines that would say so.
        created:
          tool.summary?.startsWith("new file outside ") === true ||
          (files.length === 0 && /"previousSha256":\s*null/u.test(tool.raw ?? ""))
            ? [stepAbout(tool)]
            : newFilesIn(output),
        ...(files.length === 0 && /"unchanged":\s*true/u.test(tool.raw ?? "")
          ? { unchanged: true as const }
          : {}),
        ...(outside === undefined ? {} : { outside: true as const }),
      };
    }
    if (kind === "delete") return { state: "ok", result: "", tail: [], files: [stepAbout(tool)] };
    if (kind === "move" || kind === "copy") {
      const { from, to } = movedPaths(tool);
      return from === undefined || to === undefined
        ? { state: "ok", result: "", ...none }
        : { state: "ok", result: "", ...none, moved: [from, to] };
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
    return { state: "notRun", result: notRun, ...none, tail: why === undefined ? wayOutOnCard(output) : [why] };
  }
  if (isToolCutOffCard(output)) return { state: "cut", result: "", ...none };
  if (kind !== "run") {
    const cause = oneLine(
      isBareFailure(tool)
        ? causeInReceipt(tool.raw)
        : withoutToolName(screenCause(screenFailure(output).split("\n")[0] ?? "")),
    );
    return { state: "failed", result: cause, tail: cause === "" ? [] : [cause], files };
  }
  if (isBareExit(tool)) return { state: "failed", result: "without output", lines: 0, ...none };
  const ended = endedEarly(tool.summary ?? "");
  if (tool.facts !== undefined) {
    const { lines, end: tail, why } = tool.facts;
    const result = ended ?? oneLine(why ?? tail.at(-1) ?? "without output");
    return { state: "failed", result, lines, tail, files };
  }
  const whole = savedWhole(tool, readOutput) ?? output;
  const { lines: tail, why } = failureLines(screenFailure(whole));
  const result = ended ?? oneLine(why ?? tail.at(-1) ?? "without output");
  return { state: "failed", result, lines: countLines(whole), tail, files };
}

/** `File Move couldn't complete. The place is taken`: the row says already which step it is and that it failed. */
function withoutToolName(cause: string): string {
  return cause.replace(/^[\p{L}\p{N} ]{1,40} couldn't complete\. (?=\S)/u, "");
}

/** A card that says only that it failed; the cause then stands in the result. */
export function isBareFailure(tool: Pick<TuiTool, "output" | "summary" | "state">): boolean {
  return (
    tool.state === "failed" &&
    /^(?:failed|refused, nothing written)?$/u.test(tool.output?.trim() ?? "")
  );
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
  return linesOf(text).all;
}

/** How many lines a command printed, and how many of them are kept. */
export function linesOf(text: string): { readonly all: number; readonly kept: number } {
  const body = text.replace(/\n+$/u, "");
  if (body === "") return { all: 0, kept: 0 };
  let kept = body.split("\n").length;
  let all = kept;
  for (const [, n] of body.matchAll(LEFT_OUT_RE)) {
    kept -= 1;
    all += Number(n) - 1;
  }
  return { all, kept };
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
    const line = plainLine(text.slice(from, end));
    if (line.trim() !== "") found.unshift(line);
    end = from - 1;
  }
  return found;
}

function plainLine(line: string): string {
  return sanitizeExternalTerminalText(line).replaceAll("\t", "  ").trimEnd();
}

/** Lines of a failed command that are shown without opening the step. */
const FAILURE_LINES = 3;
/** `TypeError: …`, `Error 2`, `error: …`, `error TS2322: …`; not the name of a file such as `src/Error.tsx`. */
const ERROR_RE =
  /(?<![\w/.-])\w*Error\b(?!\.\w|[\w/-])|(?<![\w/.-])error(?: ?\[[^\]]*\]| [A-Z]+\d+)?:/u;
const FAILED_RE = /(?<![\w/.-])failed\b(?![\w./-]| ?[:=] ?0\b)/iu;
const NONE_FAILED_RE = /\b(?:0|no|none|nothing|never) (?:\w+ )?(?:failed|errors?)\b/iu;
/** A line that says of itself that something went well: names of tests often have "error" and "failed" in them. */
const WENT_WELL_RE =
  /^[^\p{L}\p{N}]*(?:[✓✔√☑]|(?:ok|PASS(?:ED)?)(?![\p{L}\p{N}]))|(?:\.{3} ok| PASSED(?: +\[ *\d+%\])?)$/u;
/** The mark that test programs, npm and pytest put in front of what went wrong. */
const WENT_WRONG_RE =
  /^\s*(?:[✖✗✘×]\s|(?:--- )?FAIL(?:ED)?(?![\p{L}\p{N}])|not ok\b|E {2,}\S|\d+ failing\b|(?:#\d+ [\d.]+ )?npm (?:error|ERR!) )/u;
/** A line of the program itself, quoted above its message: `throw new Error("…")`. */
const QUOTED_CODE_RE = /^\W*(?:\d+\W+)?(?:throw|raise)\b/u;
/** What Omega puts into an output that is too long for the model. */
const OWN_NOTE_RE = /^\[(?:Output too long to show whole:|… )/u;

/** Whether a line that a command printed says why it failed. */
export function saysWhy(line: string): boolean {
  if (!/error|fail|[✖✗✘×]|not ok|^\s*E {2}|npm ERR/iu.test(line)) return false;
  const text = plainLine(line);
  if (WENT_WELL_RE.test(text)) return false;
  if (WENT_WRONG_RE.test(text)) return true;
  if (QUOTED_CODE_RE.test(text) || OWN_NOTE_RE.test(text)) return false;
  return ERROR_RE.test(text) || (FAILED_RE.test(text) && !NONE_FAILED_RE.test(text));
}

/**
 * What is shown of a command that failed: the first line that says why with the ones behind it, because the end is often
 * only what followed from it. Its last lines when none says it, or when that line is one of them.
 */
export function failureLines(text: string): {
  readonly lines: readonly string[];
  readonly why?: string;
} {
  let from = 0;
  while (from < text.length) {
    const newline = text.indexOf("\n", from);
    const end = newline === -1 ? text.length : newline;
    if (saysWhy(text.slice(from, end))) {
      const lines = firstLines(text, from, FAILURE_LINES);
      const why = lines[0]!;
      return { lines: lines.length < FAILURE_LINES ? lastLines(text, FAILURE_LINES) : lines, why };
    }
    from = end + 1;
  }
  return { lines: lastLines(text, FAILURE_LINES) };
}

function firstLines(text: string, start: number, count: number): readonly string[] {
  const found: string[] = [];
  for (let from = start; from < text.length && found.length < count; ) {
    const newline = text.indexOf("\n", from);
    const end = newline === -1 ? text.length : newline;
    const line = plainLine(text.slice(from, end));
    if (line.trim() !== "") found.push(line);
    from = end + 1;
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

/** `changed 3 files`, `deleted 2`: the word "files" stands once. The other way round it is `3 files changed`, `2 deleted`. */
export function fileCounts(
  parts: readonly (readonly [word: string, files: string])[],
  wordFirst = true,
): readonly string[] {
  return parts.map(([word, files], index) => {
    const many = index === 0 ? files : files.replace(/ files?$/u, "");
    return wordFirst ? `${word} ${many}` : `${many} ${word}`;
  });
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

/** Cut a text at its end so that it takes at most `width` cells. */
export function fit(text: string, width: number): string {
  if (width <= 0) return "";
  return cellWidth(text) <= width ? text : `${headOf(text, width - 1).trimEnd()}…`;
}

export function cells(text: string): number {
  return cellWidth(text);
}

/** Text at the left, `right` at the right edge. The right side is kept, the left one is cut. */
export function spread(left: string, right: string, width: number): string {
  if (right === "" || width < cells(right) + 4) return fit(left, width);
  const room = fit(left, width - cells(right) - 2);
  return room + " ".repeat(width - cells(room) - cells(right)) + right;
}

/** The file's own name; the whole path when two files of the list share it. A folder keeps its "/". */
export function shortNames(files: readonly string[]): readonly string[] {
  const own = (file: string): string => `${path.basename(file)}${file.endsWith("/") ? "/" : ""}`;
  const seen = new Map<string, number>();
  for (const file of files) seen.set(own(file), (seen.get(own(file)) ?? 0) + 1);
  return files.map((file) => (seen.get(own(file)) === 1 ? own(file) : file));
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

/** Lines as they are, long ones broken at the window's edge. */
export function wrapped(text: string, width: number): readonly string[] {
  return text.split("\n").flatMap((raw) => {
    const line = sanitizeExternalTerminalText(raw).replaceAll("\t", "  ");
    if (line.length <= width && cells(line) <= width) return [line];
    const out: string[] = [];
    let part = "";
    let used = 0;
    for (const character of line) {
      const wide = cells(character);
      if (used + wide > width) {
        out.push(part);
        part = "";
        used = 0;
      }
      part += character;
      used += wide;
    }
    return [...out, part];
  });
}
