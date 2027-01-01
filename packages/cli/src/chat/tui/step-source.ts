/**
 * The steps of a chat behind the list on Ctrl+O. {@link StepSource} is all that the list knows, so another place to keep
 * steps can stand behind it. {@link createStepMemory} keeps the newest ones in memory, within a fixed bound.
 */
import { wrapped, type StepState } from "./step-words.js";
import {
  PAGED_OUTPUT_BYTES,
  openOutputRows,
  readToolOutputFile,
  toolOutputBytes,
  toolOutputHolds,
  type OutputRows,
} from "./tool-output-artifacts.js";
import type { OutputFacts } from "./whole-output.js";

/** One row of the list: a step, or what somebody said between two steps. */
export interface StepRow {
  /** Its place in the chat; never used twice. */
  readonly seq: number;
  /** The number of the step in this chat. What was said has none. */
  readonly n?: number;
  /** The message it belongs to (the closing row of that message carries the same number). */
  readonly run: number;
  readonly at: number;
  /** `read`, `ran`, `said`, `you`, `note` … */
  readonly word: string;
  readonly what: string;
  readonly state: StepState | "text";
  /** The right edge: "212 lines · 6.1s". Shorter forms follow, for narrow windows. */
  readonly right: readonly string[];
  /** The last lines of its output, shown under the list while it is chosen. */
  readonly tail: readonly string[];
  /** The raw name of the call, for the reader of the whole chat. */
  readonly tool?: string;
  readonly elapsedMs?: number;
  readonly summary?: string;
  readonly outputPath?: string;
  /** What the rows say about the whole output of a command. */
  readonly facts?: OutputFacts;
  /** How a command came out in a few words, when its output says so: `3 tests pass`, `works now, 2nd try`. */
  verdict?: string;
  output?: string;
  /** Where its output stands on the disk, for a step from before the chat was opened again (kept-steps.ts). */
  readonly outputAt?: { readonly file: string; readonly from: number; readonly bytes: number };
  /** The output was dropped to stay within the bound. */
  outputLost?: boolean;
  /** `/verbose` was on: the chat itself holds this step as a row. */
  readonly drawn?: true;
}

export interface StepSource {
  /** Steps counted in this chat, and how many of them failed. */
  readonly total: () => number;
  readonly failed: () => number;
  /** Steps 1 to this number are counted, not kept. */
  readonly lost: () => number;
  /** The chat was opened again, and of the messages from before no step is kept. */
  readonly isOlder?: () => boolean;
  readonly size: (onlyFailed: boolean) => number;
  /** Rows, oldest first. */
  readonly page: (from: number, count: number, onlyFailed: boolean) => readonly StepRow[];
  /** The rows whose text or output holds the words, newest last. Ends early when the signal says so. */
  readonly find: (words: string, signal?: AbortSignal) => Promise<readonly StepRow[]>;
  /** The whole output; undefined when it is no longer kept, and only its beginning when it is long. */
  readonly output: (row: StepRow) => string | undefined;
  /** The rows of a long output, read as they are shown; undefined when {@link output} has all of it. */
  readonly long: (row: StepRow, width: number) => OutputRows | undefined;
  /** The newest lines of a step that runs. */
  readonly live: (row: StepRow) => readonly string[];
  /** The row as it stands now: a step that ran when it was opened can have ended. */
  readonly now: (row: StepRow) => StepRow;
  /** All of the output at once, however long it is: for the clipboard. */
  readonly whole: (row: StepRow) => string | undefined;
}

export interface StepMemory extends StepSource {
  /** Add a row, or put the finished form of a step in the place of the running one. */
  readonly put: (row: StepRow) => void;
  /** The newest lines of a running step. */
  readonly printing: (row: StepRow, lines: readonly string[]) => void;
  /** The chat was opened again: so many steps ran before the first one that comes now, and so many of them failed. */
  readonly goOn: (steps: number, failedSteps: number, isOlder: boolean) => void;
  readonly nextSeq: () => number;
  readonly nextNumber: () => number;
  readonly clear: () => void;
}

export const KEPT_STEPS = 2_000;
export const KEPT_FAILED_STEPS = 500;
/** In-memory budget for step outputs that do not already have a sibling file on disk. */
export const KEPT_OUTPUT_CHARS = 2 * 1024 * 1024;
/** Step outputs larger than this are read on demand from `outputPath` rather than duplicated in RAM. */
const SPILLED_STEP_INLINE_THRESHOLD = 2_048;
/** Rows looked at before a search lets the screen breathe. */
const SEARCH_SLICE = 200;

export function createStepMemory(
  readOutput: (file: string) => string | undefined = () => undefined,
  bounds = { steps: KEPT_STEPS, failed: KEPT_FAILED_STEPS, outputChars: KEPT_OUTPUT_CHARS },
  readPart: (part: NonNullable<StepRow["outputAt"]>) => string | undefined = () => undefined,
): StepMemory {
  let seq = 0;
  let total = 0;
  let failed = 0;
  let lost = 0;
  let isOlder = false;
  /** The newest steps and what was said between them. */
  let rows: StepRow[] = [];
  let steps = 0;
  /** Failed steps that are older than all of `rows`. */
  let olderFailed: StepRow[] = [];
  /** Rows that hold an output, oldest first. */
  let withOutput: StepRow[] = [];
  let outputChars = 0;

  const dropOutput = (row: StepRow, gone: boolean): void => {
    if (row.output === undefined) return;
    outputChars -= row.output.length;
    delete row.output;
    if (!gone) row.outputLost = true;
  };
  const trim = (): void => {
    // Text without steps between it is bound too, so that it cannot grow for ever.
    let from = 0;
    while (steps > bounds.steps || rows.length - from > bounds.steps * 3) {
      const row = rows[from]!;
      from += 1;
      if (row.n === undefined) {
        dropOutput(row, true);
        continue;
      }
      steps -= 1;
      lost = Math.max(lost, row.n);
      if (row.state === "failed") olderFailed.push(row);
      else dropOutput(row, true);
    }
    if (from > 0) {
      // What was said before the oldest step that is kept goes with the steps it belongs to.
      while (steps > 0 && from < rows.length && rows[from]!.n === undefined) {
        dropOutput(rows[from]!, true);
        from += 1;
      }
      rows = rows.slice(from);
    }
    if (olderFailed.length > bounds.failed) {
      for (const row of olderFailed.splice(0, olderFailed.length - bounds.failed))
        dropOutput(row, true);
    }
    let first = 0;
    while (outputChars > bounds.outputChars && first < withOutput.length - 1) {
      dropOutput(withOutput[first]!, false);
      first += 1;
    }
    if (first > 0 || withOutput.length > 2 * (bounds.steps + bounds.failed)) {
      withOutput = withOutput.slice(first).filter((row) => row.output !== undefined);
    }
  };
  /** By the place of the running step in the chat. */
  const live = new Map<number, readonly string[]>();
  const failedRows = (): readonly StepRow[] => [
    ...olderFailed,
    ...rows.filter((row) => row.state === "failed"),
  ];
  /** The saved output that was read last: the list asks for the chosen one at every redraw. */
  let lastRead: { readonly file: string; readonly text: string | undefined } | undefined;
  const output = (row: StepRow): string | undefined => {
    const part =
      row.outputPath === undefined && row.output === undefined ? row.outputAt : undefined;
    if (part !== undefined) {
      const file = `${part.from} ${part.file}`;
      if (lastRead?.file !== file) lastRead = { file, text: readPart(part) };
      if (lastRead.text === undefined) row.outputLost = true;
      return lastRead.text;
    }
    if (row.outputPath === undefined) return row.output;
    if (lastRead?.file !== row.outputPath)
      lastRead = { file: row.outputPath, text: readOutput(row.outputPath) };
    return lastRead.text ?? row.output;
  };
  /** The long output that is open: it is counted once for each width, and again when more of it was written. */
  let lastRows: { readonly key: string; readonly rows: OutputRows | undefined } | undefined;
  const long = (row: StepRow, width: number): OutputRows | undefined => {
    const bytes = row.outputPath === undefined ? undefined : toolOutputBytes(row.outputPath);
    if (bytes === undefined || bytes < PAGED_OUTPUT_BYTES) return undefined;
    const key = `${bytes} ${width} ${row.outputPath}`;
    if (lastRows?.key !== key)
      lastRows = { key, rows: openOutputRows(row.outputPath!, width, wrapped) };
    return lastRows.rows;
  };

  return {
    total: () => total,
    failed: () => failed,
    lost: () => lost,
    isOlder: () => isOlder,
    goOn: (before, failedBefore, older) => {
      total = lost = before;
      failed = failedBefore;
      isOlder = older;
    },
    size: (onlyFailed) => (onlyFailed ? failedRows().length : olderFailed.length + rows.length),
    page: (from, count, onlyFailed) => {
      if (onlyFailed) return failedRows().slice(from, from + count);
      const old = olderFailed.slice(from, from + count);
      const start = Math.max(0, from - olderFailed.length);
      return [...old, ...rows.slice(start, start + count - old.length)];
    },
    find: async (words, signal) => {
      const wanted = words.toLowerCase();
      const found: StepRow[] = [];
      const all = [...olderFailed, ...rows];
      for (let i = 0; i < all.length; i += 1) {
        if (i > 0 && i % SEARCH_SLICE === 0) await new Promise((resolve) => setImmediate(resolve));
        if (signal?.aborted === true) break;
        const row = all[i]!;
        // What is in memory first; a saved output is read only when the words are not there.
        const holds = (text: string | undefined): boolean =>
          text?.toLowerCase().includes(wanted) === true;
        const file = row.outputPath;
        if (
          holds(`${row.word} ${row.what}`) ||
          holds(row.output) ||
          (row.outputAt !== undefined && holds(output(row))) ||
          (file !== undefined &&
            (toolOutputBytes(file) === undefined
              ? holds(output(row))
              : await toolOutputHolds(file, words, signal)))
        )
          found.push(row);
      }
      return found;
    },
    output,
    long,
    live: (row) => live.get(row.seq) ?? [],
    now: (row) => {
      if (row.state !== "running") return row;
      let at = rows.length - 1;
      while (at >= 0 && rows[at]!.seq !== row.seq) at -= 1;
      return rows[at] ?? row;
    },
    printing: (row, lines) => void live.set(row.seq, lines),
    whole: (row) =>
      (row.outputPath === undefined ? undefined : readToolOutputFile(row.outputPath)) ??
      output(row),
    put: (row) => {
      if (row.state !== "running") live.delete(row.seq);
      // When the full output is already persisted at `outputPath` on disk, `output(row)` and `find()` read from disk;
      // avoid keeping a duplicate 64 KB string copy in RAM for every settled tool call.
      if (
        row.state !== "running" &&
        row.outputPath !== undefined &&
        row.output !== undefined &&
        row.output.length > SPILLED_STEP_INLINE_THRESHOLD &&
        toolOutputBytes(row.outputPath) !== undefined
      ) {
        delete row.output;
      }
      let at = rows.length - 1; // a step that ends is nearly always one of the newest
      while (at >= 0 && rows[at]!.seq !== row.seq) at -= 1;
      if (at >= 0) {
        if (row.state === "failed" && rows[at]!.state !== "failed") failed += 1;
        rows[at] = row;
      } else if (row.n !== undefined && row.n <= lost) {
        // A step that ran so long that its row is gone: it still counts as failed.
        if (row.state === "failed") failed += 1;
        return;
      } else {
        rows.push(row);
        if (row.n !== undefined) steps += 1;
        if (row.state === "failed") failed += 1;
      }
      if (row.output !== undefined) {
        outputChars += row.output.length;
        withOutput.push(row);
      }
      if (
        steps > bounds.steps ||
        rows.length > bounds.steps * 3 ||
        outputChars > bounds.outputChars
      )
        trim();
    },
    nextSeq: () => (seq += 1),
    nextNumber: () => (total += 1),
    clear: () => {
      total = failed = lost = steps = outputChars = 0;
      isOlder = false;
      rows = [];
      olderFailed = [];
      withOutput = [];
      lastRead = undefined;
      lastRows = undefined;
      live.clear();
    },
  };
}
