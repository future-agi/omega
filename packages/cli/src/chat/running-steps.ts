/**
 * The steps of a running turn on the disk, for a process that ends in the middle of it. The saved chat is always written whole, so
 * the steps do not stand in it meanwhile: each one is written once, behind the last one, into a file beside the chat's long outputs
 * (tui/tool-output-artifacts.ts), and goes with the chat like them. What still runs has a file of its own: each call once when it
 * begins and once when it has ended, until the runtime has the whole step. The saved chat names the files. All files of a turn have
 * the same end of the name, so one that was begun since is found by it. The saved chat is written again when the turn has twice as
 * many steps as it says (`isDue`). The save at the end of the turn holds the steps and names no file any more; then the store
 * removes them.
 */
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeSync,
} from "node:fs";
import path from "node:path";
import type { Message } from "@omega/core";
import { heldSecretValuesNow, sameSecretValues } from "../connect/known-secret-values.js";
import { cutForDisplay } from "../display-cut.js";
import { ownField, regExpTest } from "../own-fields.js";
import {
  fitTurnWork,
  isOfRuntime,
  readSteps,
  ROOM_BESIDE_A_MESSAGE,
  STEPS_FILE_NAME,
  stepOnDisk,
  type TurnWork,
  turnWorkOf,
  withoutTurnWork,
  withTurnWork,
} from "./turn-work.js";

/** A file of this size gets no more steps: the next one begins, and the one before the last goes. */
const FULL_BYTES = 1_000_000;
const KEPT_FILES = 2;
/** What is read of one file at the most: a full one, and the step that filled it. */
const MOST_BYTES = 4_000_000;
/** So one step is cut to this. */
const MOST_STEP_BYTES = 2_500_000;
/** In the file of what still runs a step of many long results stands call by call. Behind so much of it they are cut short. */
const LONG_RUNNING_BYTES = 8_000_000;
const SHORT_STEP_BYTES = 4_000;
const MOST_RUNNING_BYTES = 16_000_000;
/** Stands in its name in place of the time at which it was begun. */
const RUNNING = "0";
/** A file that the saved chat does not name, from a process that ended just then, goes after a day. */
const LEFT_OVER_MS = 24 * 60 * 60_000;

export interface RunningSteps {
  /** Writes the steps that are new, and gives the row as the saved chat holds it while the turn runs. */
  keep(row: Message): Message;
  /** Whether the saved chat has to be written with that row. Else a program that opens it finds everything in the files. */
  isDue(): boolean;
  /** The saved chat holds the row that `keep` gave last. */
  isSaved(): void;
  /** Whether the steps could not be written since the turn began, although the chat has a folder. */
  hasFailed(): boolean;
  /** The chat was deleted: its files go, and nothing of this turn is written any more. */
  wipe(): void;
}

/** The steps of one turn. `folder` is the chat's own folder for its long outputs; undefined for a chat that has none. */
export function createRunningSteps(folder: () => string | undefined): RunningSteps {
  let files: { readonly path: string; bytes: number }[] = [];
  /** The end of the name of all its files, and when the newest was begun. */
  const turn = randomUUID().slice(0, 8);
  let begun = 0;
  /** So many calls of the turn stand in the files, or stood in one that is gone. */
  let written = 0;
  let held: readonly string[] = [];
  /** What still ran, call by call as it was written last, and its file. `isOld`: something stands there that is over by now. */
  let running: ReadonlyMap<number, readonly Message[]> = new Map();
  let runningFile: { readonly path: string; readonly bytes: number } | undefined;
  let isOld = false;
  let isOver = false;
  let hasFailed = false;
  /** The calls of the turn, and what the saved chat says of them; whether it names a file. */
  let calls = 0;
  let saved = { calls: 0, isNamed: false };
  const remove = (): void => {
    for (const file of files) removeFile(file.path);
    if (runningFile !== undefined) removeFile(runningFile.path);
    files = [];
    runningFile = undefined;
    written = 0;
    running = new Map();
    isOld = false;
  };
  /** What the saved chat names. The end of a name leads to the other files. */
  const named = (): readonly string[] =>
    (files.length > 0 || runningFile === undefined ? files : [runningFile]).map((file) =>
      path.basename(file.path),
    );
  const place = (time: string): string => {
    // Another window has deleted the chat, or has the answer to this message: no file comes back.
    for (const file of [files.at(-1), runningFile])
      if (file !== undefined && lstatSync(file.path, { throwIfNoEntry: false }) === undefined)
        throw new FileIsGone();
    const directory = folder();
    if (directory === undefined) throw new NoFolder();
    if (!makeFolder(directory)) throw new Error("the folder is a link");
    return path.join(directory, `steps-${time}-${turn}.jsonl`);
  };

  const append = (lines: readonly string[]): void => {
    if (lines.length === 0) return;
    const time = Math.max(Date.now(), begun + 1);
    const next = place(String(time));
    const last = files.at(-1);
    if (last !== undefined && last.bytes <= FULL_BYTES) {
      last.bytes += writeLines(last.path, lines, 0);
      return;
    }
    begun = time;
    const bytes = writeLines(next, lines, constants.O_CREAT | constants.O_EXCL);
    files.push({ path: next, bytes });
    for (const old of files.splice(0, files.length - KEPT_FILES)) removeFile(old.path);
  };
  const appendRunning = (rest: readonly KeptStep[], now: readonly string[]): void => {
    const next = new Map(
      rest.map(({ at, rows }) => {
        const known = running.get(at);
        return [at, known !== undefined && isSame(known, rows) ? known : rows];
      }),
    );
    // The runtime has the whole step by now, or a call was taken back.
    isOld ||= [...running.keys()].some((at) => !next.has(at));
    const changed = [...next].filter(([at, rows]) => isOld || running.get(at) !== rows);
    running = next;
    if (changed.length === 0) return;
    const file = place(RUNNING);
    const before = isOld ? 0 : (runningFile?.bytes ?? 0);
    const most = before > LONG_RUNNING_BYTES ? SHORT_STEP_BYTES : MOST_STEP_BYTES;
    const lines = changed.map(([at, rows]) => lineFor("open", at, stepOnDisk(rows, now), most));
    const isFirst = runningFile === undefined;
    const how = isFirst ? constants.O_CREAT | constants.O_EXCL : isOld ? constants.O_TRUNC : 0;
    runningFile = { path: file, bytes: before + writeLines(file, lines, how) };
    isOld = false;
  };

  const inChat = (row: Message, work: TurnWork, rows: readonly Message[]): Message =>
    withTurnWork(withoutTurnWork(row), {
      ...work,
      rows,
      ...(named().length === 0 ? {} : { files: named() }),
    });

  return {
    keep(row) {
      const work = turnWorkOf(row);
      if (work === undefined) return row;
      calls = work.steps;
      try {
        if (isOver) throw new NoFolder();
        const now = heldSecretValuesNow();
        // A key that became known since the last step can stand in what was written before.
        const isWritten = written > 0 || runningFile !== undefined;
        if (work.steps < written || (isWritten && !sameSecretValues(now, held))) remove();
        held = now;
        const { settled, rest } = stepsBehind(work, written);
        const lines: string[] = [];
        let bytes = 0;
        // The newest first: of very many at once, what no file would keep is not worked on.
        for (const { at, rows } of [...settled].reverse()) {
          const line = lineFor("rows", at, stepOnDisk(rows, now), MOST_STEP_BYTES);
          bytes += Buffer.byteLength(line) + 1;
          if (lines.length > 0 && bytes > MOST_BYTES - FULL_BYTES) break;
          lines.unshift(line);
        }
        append(lines);
        const last = settled.at(-1);
        if (last !== undefined) written = last.at + callsOf(last.rows);
        appendRunning(rest, now);
        return inChat(
          row,
          work,
          rest.flatMap(({ rows }) => rows),
        );
      } catch (error) {
        // No folder, a full disk, more keys than can be kept apart: the newest steps go with the chat, as many as cost little.
        isOver = true;
        if (error instanceof FileIsGone) remove();
        else hasFailed ||= !(error instanceof NoFolder);
        const { settled, rest } = stepsBehind(work, written);
        const left = [...settled, ...rest].flatMap(({ rows }) => rows);
        return inChat(row, work, fitTurnWork(left, ROOM_BESIDE_A_MESSAGE).rows);
      }
    },
    isDue: () => isOver || saved.isNamed !== named().length > 0 || calls >= 2 * saved.calls,
    isSaved() {
      saved = { calls, isNamed: named().length > 0 };
    },
    hasFailed: () => hasFailed,
    wipe() {
      isOver = true;
      remove();
    },
  };
}

class NoFolder extends Error {}
class FileIsGone extends Error {}

/** Whether a call that still runs has nothing new. */
const isSame = (known: readonly Message[], rows: readonly Message[]): boolean =>
  known.length === rows.length &&
  known.every(
    ({ content, toolCalls }, index) =>
      content === rows[index]!.content &&
      JSON.stringify(toolCalls) === JSON.stringify(rows[index]!.toolCalls),
  );

/** A step as a line of a file. One that is longer than what is read again keeps the beginning of each result and of long arguments. */
function lineFor(
  name: "rows" | "open",
  at: number,
  rows: readonly Message[],
  most: number,
): string {
  const line = JSON.stringify({ at, [name]: rows });
  const bytes = Buffer.byteLength(line);
  if (bytes <= most) return line;
  const chars = rows.reduce((sum, { content }) => sum + content.length, 0);
  const whole = Math.floor((0.9 * most * chars) / bytes);
  const cut = [rows, rows.map(withShortArguments)]
    .map((form) => fitTurnWork(form, { whole, most: 1.1 * whole + 2_000 }).rows)
    .find((form) => form.length > 0);
  return JSON.stringify({ at, [name]: cut ?? [] });
}

const ARGUMENT_CHARS = 400;
const withShortArguments = (row: Message): Message =>
  row.toolCalls === undefined
    ? row
    : {
        ...row,
        toolCalls: row.toolCalls.map((call) => ({
          ...call,
          arguments: Object.fromEntries(
            Object.entries(call.arguments).map(([name, value]) => {
              const text = typeof value === "string" ? value : JSON.stringify(value);
              return [
                name,
                text.length <= ARGUMENT_CHARS ? value : cutForDisplay(text, ARGUMENT_CHARS, "…"),
              ];
            }),
          ),
        })),
      };

const callsOf = (rows: readonly Message[]): number =>
  rows.reduce((sum, row) => sum + (row.toolCalls?.length ?? 0), 0);

/**
 * The steps behind the first `written` calls. `settled` are those that will not change any more: they end with the newest that the
 * runtime has given to the model. `rest` still runs, or has just ended.
 */
function stepsBehind(
  work: TurnWork,
  written: number,
): { readonly settled: readonly KeptStep[]; readonly rest: readonly KeptStep[] } {
  const steps = numbered(work).filter(({ at }) => at >= written);
  let end = steps.length;
  while (end > 0 && !isOfRuntime(steps[end - 1]!.rows[0]!)) end -= 1;
  return { settled: steps.slice(0, end), rest: steps.slice(end) };
}

/** The rows step by step. Only the oldest can be missing among them. */
function numbered(work: TurnWork): KeptStep[] {
  const steps: { at: number; rows: Message[] }[] = [];
  let at = Math.max(0, work.steps - callsOf(work.rows));
  for (const row of work.rows) {
    if (row.role === "assistant") steps.push({ at, rows: [] });
    at += row.toolCalls?.length ?? 0;
    steps.at(-1)?.rows.push(row);
  }
  return steps;
}

/** Appends whole lines, readable by the person alone. Returns the bytes. */
function writeLines(file: string, lines: readonly string[], how: number): number {
  const mode = constants.O_WRONLY | constants.O_APPEND | (constants.O_NOFOLLOW ?? 0) | how;
  const text = Buffer.from(`${lines.join("\n")}\n`, "utf8");
  const open = openSync(file, mode, 0o600);
  try {
    if (writeSync(open, text) < text.length) throw new Error("the disk is full");
    return text.length;
  } finally {
    closeSync(open);
  }
}

/** One that another program holds open (Windows), or that is not ours, stays beside the chat and goes with it. */
function removeFile(file: string): void {
  try {
    rmSync(file, { force: true });
  } catch {
    // Said above.
  }
}

/** False when a part of the way is a link: a project that was checked out can bring one, and it would lead somewhere else. */
export function makeFolder(directory: string): boolean {
  if (!isOwnFolder(directory)) return false;
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  chmodSync(directory, 0o700);
  return true;
}

const isOwnFolder = (directory: string): boolean =>
  [path.dirname(path.dirname(directory)), path.dirname(directory), directory].every(
    (folder) => lstatSync(folder, { throwIfNoEntry: false })?.isSymbolicLink() !== true,
  );

/**
 * The conversation of a chat that is opened again, with the steps of a turn whose process ended. Without the files the next
 * request holds the list in the row's text, as an older version reads it.
 */
export function withStepsFromFiles(
  messages: readonly Message[],
  directory: string | undefined,
  recordId: string,
  sessionId?: string,
): Message[] {
  return messages.map((row) => {
    const work = turnWorkOf(row);
    const names = work === undefined ? undefined : ownField(work, "files");
    if (work === undefined || names === undefined || directory === undefined) return row;
    const read = readTurn(directory, names);
    if (read.steps.length === 0 && read.running.length === 0) return row;
    const steps: KeptStep[] = [];
    for (const step of read.steps) {
      // A file that could not be removed says again what stands in a newer one.
      while (steps.length > 0 && steps.at(-1)!.at >= step.at) steps.pop();
      steps.push(step);
    }
    let end = steps.length === 0 ? 0 : steps.at(-1)!.at + callsOf(steps.at(-1)!.rows);
    // What still ran can be over by now, and the saved chat is as old as its last write or as new as the files: only what is not in there comes from them.
    for (const step of [...read.running, ...numbered(work)]) {
      if (step.at < end) continue;
      steps.push(step);
      end = step.at + callsOf(step.rows);
    }
    const { files: _, ...kept } = work;
    const rows = steps.flatMap((step) => step.rows);
    return withTurnWork(row, {
      ...kept,
      steps: end,
      rows,
      fromFiles: { recordId, work, sessionId },
    });
  });
}

/** A step, and how many calls of the turn were made before it. */
interface KeptStep {
  readonly at: number;
  readonly rows: readonly Message[];
}

/** What all files of one turn have in common, and when a file was begun. */
const turnOf = (name: string): string => name.slice(name.lastIndexOf("-"));
const begunAt = (name: string): number => Number(name.split("-")[1]);

/** The newest steps of the turn whose files the saved chat names: some of these can be gone, others new since. */
function readTurn(
  directory: string,
  named: readonly string[],
): { readonly steps: readonly KeptStep[]; readonly running: readonly KeptStep[] } {
  const turns = new Set(named.map(turnOf));
  let all: string[] = [];
  try {
    all = readdirSync(directory).filter(
      (name) => regExpTest(STEPS_FILE_NAME, name) && turns.has(turnOf(name)),
    );
  } catch {
    // There is no such folder.
  }
  const isRunning = (name: string): boolean => name.startsWith(`steps-${RUNNING}-`);
  const steps = all
    .filter((name) => !isRunning(name))
    .sort((a, b) => begunAt(a) - begunAt(b))
    .slice(-KEPT_FILES)
    .flatMap((name) => linesOf(directory, name, "rows", MOST_BYTES));
  // The newest line of each call.
  const running = new Map(
    all
      .filter(isRunning)
      .flatMap((name) => linesOf(directory, name, "open", MOST_RUNNING_BYTES))
      .map((step) => [step.at, step]),
  );
  return { steps, running: [...running.values()].sort((a, b) => a.at - b.at) };
}

/** The steps of one file. The end of a process, or a full disk, can have cut the last line. */
function linesOf(directory: string, name: string, kind: "rows" | "open", most: number): KeptStep[] {
  try {
    const file = path.join(directory, name);
    const info = lstatSync(file);
    if (!isOwnFolder(directory) || !info.isFile() || info.size > most) return [];
    return readFileSync(file, "utf8")
      .split("\n")
      .flatMap((line) => lineOf(line, kind));
  } catch {
    return [];
  }
}

function lineOf(line: string, kind: "rows" | "open"): KeptStep[] {
  try {
    const value = JSON.parse(line) as unknown;
    const at = ownField(value, "at");
    const rows = readSteps(ownField(value, kind));
    return rows === undefined ||
      rows.length === 0 ||
      !Number.isSafeInteger(at) ||
      (at as number) < 0
      ? []
      : [{ at: at as number, rows }];
  } catch {
    return [];
  }
}

/** When the newest step in the files of a chat was written: later than the chat itself, for the turn that runs or was cut off. */
export function lastStepAt(directory: string | undefined): number {
  if (directory === undefined) return 0;
  try {
    return readdirSync(directory)
      .filter((name) => regExpTest(STEPS_FILE_NAME, name))
      .reduce((last, name) => Math.max(last, lstatSync(path.join(directory, name)).mtimeMs), 0);
  } catch {
    return 0; // no such folder, or its files go just now
  }
}

/** The names of the files that hold steps of a saved chat. */
export function stepsFilesOf(transcript: unknown): string[] {
  if (!Array.isArray(transcript)) return [];
  return transcript.flatMap((row: unknown): string[] => {
    const work = row === null || typeof row !== "object" ? undefined : ownField(row, "turnWork");
    const names = work === null || typeof work !== "object" ? undefined : ownField(work, "files");
    return Array.isArray(names)
      ? names.filter(
          (name): name is string => typeof name === "string" && regExpTest(STEPS_FILE_NAME, name),
        )
      : [];
  });
}

/** Removes the files of a turn that the chat named `before` a save and does not name `after` it, and old ones that it never came to name. */
export function removeStepsLeft(directory: string, before: unknown, after: unknown): void {
  const kept = new Set(stepsFilesOf(after).map(turnOf));
  const left = new Set(
    stepsFilesOf(before)
      .map(turnOf)
      .filter((turn) => !kept.has(turn)),
  );
  if (left.size === 0) return;
  try {
    if (!isOwnFolder(directory)) return;
    for (const name of readdirSync(directory)) {
      if (!regExpTest(STEPS_FILE_NAME, name) || kept.has(turnOf(name))) continue;
      const file = path.join(directory, name);
      const written = lstatSync(file, { throwIfNoEntry: false })?.mtimeMs ?? 0;
      if (left.has(turnOf(name)) || Date.now() - written > LEFT_OVER_MS) removeFile(file);
    }
  } catch {
    // The folder cannot be read.
  }
}
