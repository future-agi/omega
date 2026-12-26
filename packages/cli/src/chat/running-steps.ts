/**
 * The finished steps of a running turn on the disk, for a process that ends in the middle of it. The saved chat is written whole
 * at every step, so the steps do not stand in it meanwhile: each one is written once, behind the last one, into a file beside the
 * chat's long outputs (tui/tool-output-artifacts.ts), and goes with the chat like them. The saved chat names the file and holds
 * the newest step. The save at the end of the turn holds them all and names no file any more; then the store removes it.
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
/** A file that the saved chat does not name, from a process that ended just then, goes after a day. */
const LEFT_OVER_MS = 24 * 60 * 60_000;

export interface RunningSteps {
  /** Writes the steps that are new, and gives the row as the saved chat holds it while the turn runs. */
  keep(row: Message): Message;
  /** Whether the steps could not be written since the turn began, although the chat has a folder. */
  hasFailed(): boolean;
  /** The chat was deleted: its files go, and nothing of this turn is written any more. */
  wipe(): void;
}

/** The steps of one turn. `folder` is the chat's own folder for its long outputs; undefined for a chat that has none. */
export function createRunningSteps(folder: () => string | undefined): RunningSteps {
  let files: { readonly path: string; bytes: number }[] = [];
  /** So many calls of the turn stand in the files, or stood in one that is gone. */
  let written = 0;
  let held: readonly string[] = [];
  let isOver = false;
  let hasFailed = false;
  const remove = (): void => {
    for (const file of files) removeFile(file.path);
    files = [];
    written = 0;
  };

  const append = (lines: readonly string[]): void => {
    if (lines.length === 0) return;
    const last = files.at(-1);
    if (last !== undefined && last.bytes <= FULL_BYTES) {
      // Another window has deleted the chat, or has the answer to this message: the file does not come back.
      if (lstatSync(last.path, { throwIfNoEntry: false }) === undefined) throw new FileIsGone();
      last.bytes += writeLines(last.path, lines, 0);
      return;
    }
    const directory = folder();
    if (directory === undefined) throw new NoFolder();
    if (!makeFolder(directory)) throw new Error("the folder is a link");
    const name = `steps-${Date.now()}-${randomUUID().slice(0, 8)}.jsonl`;
    const next = path.join(directory, name);
    const bytes = writeLines(next, lines, constants.O_CREAT | constants.O_EXCL);
    files = [...files, { path: next, bytes }].slice(-KEPT_FILES);
  };

  const inChat = (row: Message, work: TurnWork, rows: readonly Message[]): Message =>
    withTurnWork(withoutTurnWork(row), {
      ...work,
      rows,
      ...(files.length === 0 ? {} : { files: files.map((file) => path.basename(file.path)) }),
    });

  return {
    keep(row) {
      const work = turnWorkOf(row);
      if (work === undefined) return row;
      try {
        if (isOver) throw new NoFolder();
        const now = heldSecretValuesNow();
        // A key that became known since the last step can stand in what was written before.
        if (work.steps < written || (written > 0 && !sameSecretValues(now, held))) remove();
        held = now;
        const { settled, rest } = stepsBehind(work, written);
        const lines: string[] = [];
        let bytes = 0;
        // The newest first: of very many at once, what no file would keep is not worked on.
        for (const { at, rows } of [...settled].reverse()) {
          if (bytes > KEPT_FILES * FULL_BYTES) break;
          const line = JSON.stringify({ at, rows: stepOnDisk(rows, now) });
          bytes += line.length;
          lines.unshift(line);
        }
        append(lines);
        const last = settled.at(-1);
        if (last !== undefined) written = last.at + callsOf(last.rows);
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
    hasFailed: () => hasFailed,
    wipe() {
      isOver = true;
      remove();
    },
  };
}

class NoFolder extends Error {}
class FileIsGone extends Error {}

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
function makeFolder(directory: string): boolean {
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
): Message[] {
  return messages.map((row) => {
    const work = turnWorkOf(row);
    const names = work === undefined ? undefined : ownField(work, "files");
    if (work === undefined || names === undefined || directory === undefined) return row;
    const read = names.flatMap((name) => linesOf(directory, name));
    if (read.length === 0) return row;
    // A step is written into the file first, so a process that ended just then left it in the saved chat as well.
    const steps: KeptStep[] = [];
    let end = 0;
    for (const step of [...read, ...numbered(work)]) {
      if (step.at < end) continue;
      steps.push(step);
      end = step.at + callsOf(step.rows);
    }
    const { files: _, ...kept } = work;
    const rows = steps.flatMap((step) => step.rows);
    return withTurnWork(row, { ...kept, steps: end, rows, fromFiles: { recordId, work } });
  });
}

/** A step, and how many calls of the turn were made before it. */
interface KeptStep {
  readonly at: number;
  readonly rows: readonly Message[];
}

/** The steps of one file. The end of a process, or a full disk, can have cut the last line. */
function linesOf(directory: string, name: string): KeptStep[] {
  try {
    const file = path.join(directory, name);
    const info = lstatSync(file);
    if (!isOwnFolder(directory) || !info.isFile() || info.size > MOST_BYTES) return [];
    return readFileSync(file, "utf8").split("\n").flatMap(lineOf);
  } catch {
    return [];
  }
}

function lineOf(line: string): KeptStep[] {
  try {
    const value = JSON.parse(line) as unknown;
    const at = ownField(value, "at");
    const rows = readSteps(ownField(value, "rows"));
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

/** Removes the files that the chat named `before` a save and does not name `after` it, and old ones that it never came to name. */
export function removeStepsLeft(directory: string, before: unknown, after: unknown): void {
  const kept = new Set(stepsFilesOf(after));
  const left = stepsFilesOf(before).filter((name) => !kept.has(name));
  if (left.length === 0) return;
  try {
    if (!isOwnFolder(directory)) return;
    for (const name of readdirSync(directory)) {
      if (kept.has(name) || !regExpTest(STEPS_FILE_NAME, name)) continue;
      const file = path.join(directory, name);
      const written = lstatSync(file, { throwIfNoEntry: false })?.mtimeMs ?? 0;
      if (left.includes(name) || Date.now() - written > LEFT_OVER_MS) removeFile(file);
    }
  } catch {
    // The folder cannot be read.
  }
}
