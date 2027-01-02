/**
 * What Omega's own steps did with the files of a chat, for "Files of this chat" in the list under Down: which file is new,
 * which one is changed and by how many lines, and those lines. A step knows the lines as they were when it ran. The numbers
 * of a file change with every later step, so the lines are put together anew when a person asks for them: from the file as it
 * is now back to what it was before the first step. Where that does not go, because somebody else has changed the file since,
 * the lines of the steps stand there without numbers.
 */
import { readFileSync, statSync } from "node:fs";
import { unifiedDiff } from "@omega/core";
import {
  type FileLines,
  type FileOfChat,
  type FilePlaces,
  type FilesOfChat,
  fileNow,
  filesOfChat,
} from "./answer-files.js";
import { changedFiles } from "./diff-rows.js";
import { partsOfDiff } from "../diff-lines.js";
import { safeTuiText } from "./error-safety.js";
import type { LastWork } from "./made-to-open.js";
import { summarizeDiff } from "./markdown-format.js";
import { type FileWork, NAMES_KEPT, plainPath } from "./run-state.js";
import type { KeptRows, StepWork } from "./kept-steps.js";
import type { StepRow } from "./step-source.js";
import { count, type StepKind } from "./step-words.js";
import type { ChangedNow, TuiMessage } from "./types.js";

/** One step that wrote to a file. */
interface FileStep {
  /** The name that the file had then. */
  readonly name: string;
  readonly row: StepRow;
  readonly added: number;
  readonly removed: number;
}

export interface WorkedFile {
  /** The name that it has now, as the steps say it. */
  readonly name: string;
  readonly isNew: boolean;
  readonly isMoved: boolean;
  /** Oldest first. */
  readonly steps: readonly FileStep[];
  /** Older steps of it are not among them. */
  readonly isCut: boolean;
}

/** Steps of one file whose lines can be shown. */
const STEPS_OF_A_FILE = 100;

/** Detach path slices so tracked file names never pin large diff or tool-output parent strings. */
function detachFilePath(value: string): string {
  const len = value.length;
  if (len < 13) return value;
  if (len <= 512) {
    const codes = new Array<number>(len);
    for (let i = 0; i < len; i += 1) codes[i] = value.charCodeAt(i);
    return String.fromCharCode(...codes);
  }
  return Buffer.from(value, "utf16le").toString("utf16le");
}

/** The files that the steps of this chat worked on. A file that is gone again is not among them. */
export class ChatFiles {
  /** In the order of their last change. */
  private readonly files = new Map<string, Omit<WorkedFile, "name">>();
  /** They were there before the chat, and a step deleted them. */
  private readonly deleted = new Set<string>();
  /** False when the chat had steps that nobody knows here. */
  isWhole = true;
  private readonly read = new Set<string>();
  private begun: number | undefined;
  /** Of the last message, when it ended by itself and did something. */
  last: LastWork | undefined;

  /** A step that has ended well. */
  note(kind: StepKind, row: StepRow, end: StepWork["end"]): void {
    this.begun ??= row.at;
    const files = (end.files.length > 0 ? end.files : [row.what]).map(plainPath);
    if (kind === "read") {
      if (this.read.size < NAMES_KEPT) this.read.add(detachFilePath(plainPath(row.what)));
    } else if (kind === "change" && end.unchanged !== true) {
      for (const name of files) {
        const lines = end.changes?.find(({ path }) => plainPath(path) === name);
        const only = files.length === 1;
        this.change(name, end.created?.map(plainPath).includes(name) === true, {
          name,
          row,
          added: lines?.added ?? (only ? (end.added ?? 0) : 0),
          removed: lines?.removed ?? (only ? (end.removed ?? 0) : 0),
        });
      }
    } else if (kind === "delete") for (const name of files) this.delete(name);
    else if (kind === "move" && end.moved !== undefined) this.move(...end.moved);
    else if (kind === "copy" && end.moved !== undefined) this.change(plainPath(end.moved[1]), true);
  }

  /** Files that others changed for the message: they are known by name only. Gives those that no step had named. */
  take(work: FileWork): NonNullable<KeptRows["made"]> {
    const made = [...work.changed.all]
      .filter((name) => !this.files.has(name))
      .map((name) => ({ name, isNew: work.isNew(name) }));
    this.takeAgain(made);
    return made;
  }
  /** The same out of the disk. */
  takeAgain(made: NonNullable<KeptRows["made"]>): void {
    for (const { name, isNew } of made) if (!this.files.has(name)) this.change(name, isNew);
  }

  private change(rawName: string, isNew: boolean, step?: FileStep): void {
    const name = detachFilePath(rawName);
    const ownedStep = step === undefined ? undefined : { ...step, name: detachFilePath(step.name) };
    const known = this.files.get(name);
    if (known === undefined && this.files.size >= NAMES_KEPT)
      this.files.delete(this.files.keys().next().value!);
    this.files.delete(name);
    const steps = [...(known?.steps ?? []), ...(ownedStep === undefined ? [] : [ownedStep])];
    this.files.set(name, {
      isNew: known?.isNew ?? (isNew && !this.deleted.has(name)),
      isMoved: known?.isMoved ?? false,
      steps: steps.slice(-STEPS_OF_A_FILE),
      isCut: known?.isCut === true || steps.length > STEPS_OF_A_FILE,
    });
  }

  private delete(name: string): void {
    const gone = name.endsWith("/")
      ? [...this.files.keys()].filter((file) => file.startsWith(name))
      : [name];
    for (const file of gone) {
      if (this.files.get(file)?.isNew !== true && this.deleted.size < NAMES_KEPT)
        this.deleted.add(detachFilePath(file));
      this.files.delete(file);
    }
  }

  private move(from: string, to: string): void {
    const [old, name] = [detachFilePath(plainPath(from)), detachFilePath(plainPath(to))];
    const known = this.files.get(old);
    this.files.delete(old);
    this.files.delete(name);
    this.files.set(name, {
      isNew: known?.isNew ?? false,
      isMoved: known?.isNew !== true,
      steps: known?.steps ?? [],
      isCut: known?.isCut ?? false,
    });
  }

  /** The newest first. */
  get all(): readonly WorkedFile[] {
    return [...this.files].map(([name, work]) => ({ name, ...work })).reverse();
  }

  /** Names of files that a step read and that can be this one. */
  readAs(file: string): readonly string[] {
    return [...this.read].filter((name) => file === name || file.endsWith(`/${name}`));
  }
  /** When the first step of this chat ran. */
  get since(): number | undefined {
    return this.begun;
  }

  clear(): void {
    this.files.clear();
    this.deleted.clear();
    this.read.clear();
    this.isWhole = true;
    this.begun = undefined;
    this.last = undefined;
  }
}

/** So long the list looks into its files. Of the others it says what the steps counted. */
const LOOKING_MS = 250;
const FILES_OF_A_CHAT = 100;
/** A longer file is not read for its lines. */
const LONG_FILE_BYTES = 2 * 1024 * 1024;

/**
 * The files of a chat for a person: first those that Omega made or changed, the newest first, then those that an answer only
 * names. `output` gives what a step printed.
 */
export function chatFiles(
  messages: readonly Pick<TuiMessage, "role" | "text" | "files">[],
  work: ChatFiles,
  output: (row: StepRow) => string | undefined,
  places?: FilePlaces,
): FilesOfChat {
  const found = new Map<string, { readonly file: FileOfChat; readonly works: WorkedFile[] }>();
  let isCut = false;
  for (const one of work.all) {
    const file = fileNow({ name: one.name, path: one.name, showsItself: false }, places);
    if (file === undefined) continue;
    const known = found.get(file.path);
    // Two steps can name one file in two ways.
    if (known !== undefined) known.works.push(one);
    else if (found.size < FILES_OF_A_CHAT) found.set(file.path, { file, works: [one] });
    else isCut = true;
  }
  const until = performance.now() + LOOKING_MS;
  const own = [...found.values()].flatMap(({ file, works }): FileOfChat[] => {
    const all = joined(works);
    let lines: FileLines | undefined | "as before";
    let isRead = false;
    const read = (): FileLines | undefined | "as before" => {
      if (!isRead) lines = linesNow(file.path, all, output);
      isRead = true;
      return lines;
    };
    // `/undo` has taken it back: nothing of Omega is in it.
    if (performance.now() < until && read() === "as before") return [];
    const known = isRead && lines !== "as before" ? lines : undefined;
    return [
      {
        ...file,
        word: wordOf(all, known),
        lines: () => {
          const now = read();
          return now === "as before" ? undefined : now;
        },
      },
    ];
  });
  const named = filesOfChat(messages, places);
  const others = named.files
    .filter(({ path }) => !found.has(path))
    .map((file) => {
      const word =
        work.isWhole && isOnlyRead(file, work, places) ? "only read" : "named in an answer";
      return { ...file, word };
    });
  return { files: [...own, ...others], isCut: isCut || named.isCut };
}

/** The clock of a disk can be some milliseconds behind. */
const DISK_CLOCK_LAG_MS = 20;

/** A step read it, and it is as it was before the first step: no command has written to it either. */
function isOnlyRead(file: FileOfChat, work: ChatFiles, places: FilePlaces | undefined): boolean {
  try {
    // A command can give a file its old date back, but not the time of that.
    const { mtimeMs, ctimeMs } = statSync(file.path);
    if (work.since === undefined || Math.max(mtimeMs, ctimeMs) >= work.since - DISK_CLOCK_LAG_MS)
      return false;
    return work
      .readAs(file.path)
      .some((name) => fileNow({ ...file, path: name }, places)?.path === file.path);
  } catch {
    return false;
  }
}

/** Of so many files the lines are put together anew when an answer ends. */
const FILES_LOOKED_INTO = 20;

/**
 * What the steps of one message changed, as its files are now, in the order of the first change; for the row under its
 * answer. Undefined where that is not known of every file. `withLines`: of so many files the lines, too.
 */
export function changedInMessage(
  work: ChatFiles,
  run: number,
  withLines: number,
  output: (row: StepRow) => string | undefined,
): readonly ChangedNow[] | undefined {
  const files = work.all
    .flatMap((one) => {
      const steps = one.steps.filter(({ row }) => row.run === run);
      const isNew = one.isNew && steps[0] === one.steps[0];
      return steps.length === 0 ? [] : [{ ...one, steps, isNew, isCut: false }];
    })
    .reverse();
  if (files.length === 0 || files.some(({ steps }) => steps.length === STEPS_OF_A_FILE))
    return undefined;
  let looks = 0;
  const found = files.map((one): ChangedNow | undefined => {
    const [only] = one.steps.length === 1 ? one.steps : [];
    if (only !== undefined && files.length > withLines)
      return only.added + only.removed === 0
        ? undefined
        : { name: one.name, added: only.added, removed: only.removed };
    if ((looks += 1) > FILES_LOOKED_INTO) return undefined;
    const path = fileNow({ name: one.name, path: one.name, showsItself: false })?.path;
    const lines = path === undefined ? undefined : linesNow(path, one, output);
    if (lines === "as before") return { name: one.name, added: 0, removed: 0 };
    if (lines === undefined || lines.added + lines.removed === 0) return undefined;
    const { added, removed, diff, hasNumbers } = lines;
    return {
      name: one.name,
      added,
      removed,
      ...(files.length > withLines ? {} : { diff, hasNumbers }),
    };
  });
  return found.every((one) => one !== undefined) ? found : undefined;
}

function joined(works: readonly WorkedFile[]): WorkedFile {
  if (works.length === 1) return works[0]!;
  const steps = works.flatMap((one) => one.steps).sort((a, b) => a.row.seq - b.row.seq);
  return {
    name: works[0]!.name,
    // The first step of all says whether the file was there.
    isNew: works.find((one) => one.steps[0] === steps[0])?.isNew ?? works.some((one) => one.isNew),
    isMoved: works.some((one) => one.isMoved),
    steps,
    isCut: works.some((one) => one.isCut),
  };
}

function wordOf(work: WorkedFile, lines: FileLines | undefined): string {
  if (work.isNew) return "new";
  const sum = (which: "added" | "removed"): number =>
    lines?.[which] ?? work.steps.reduce((all, step) => all + step[which], 0);
  const [added, removed] = [sum("added"), sum("removed")];
  if (added + removed === 0) return work.isMoved ? "moved" : "changed";
  return `${work.isMoved ? "moved and changed" : "changed"}, +${count(added)} −${count(removed)}`;
}

// ── the lines ───────────────────────────────────────────────────────────────────────────────────────────────────────────

/** Unchanged lines around a change. */
const AROUND = 3;

/** A place in a file: these lines stood there before the step, and those after it. */
interface Hunk {
  readonly oldFrom: number;
  readonly newFrom: number;
  readonly before: readonly string[];
  readonly after: readonly string[];
  /** The new lines alone, those that follow each other together. */
  readonly added: readonly (readonly string[])[];
  /** Unchanged lines at its end. Fewer than usual: the file ends there. */
  readonly tail: number;
}

/** The part of a step's lines that belongs to this file. */
function partOf(step: FileStep, output: (row: StepRow) => string | undefined): string | undefined {
  const parts = changedFiles(output(step.row) ?? "").filter(({ text }) => /^@@ /mu.test(text));
  return parts.find(({ path }) => plainPath(path) === step.name)?.text;
}

/** Undefined when a line of it is missing: a long one can have been cut for the screen. */
function hunksOf(diff: string): readonly Hunk[] | undefined {
  const lines = diff.split("\n");
  const hunks: {
    oldFrom: number;
    newFrom: number;
    before: string[];
    after: string[];
    added: string[][];
    tail: number;
  }[] = [];
  const counts: (readonly [number, number])[] = [];
  let before = "";
  for (const [at, part] of partsOfDiff(lines).entries()) {
    const text = lines[at]!.slice(1);
    const hunk = hunks.at(-1);
    if (part === "hunk") {
      const [, from, less, to, more] = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/u.exec(
        lines[at]!,
      )!;
      const [old, now] = [Number(less ?? 1), Number(more ?? 1)];
      counts.push([old, now]);
      // Of no lines the number says behind which one the place is.
      hunks.push({
        oldFrom: old === 0 ? Number(from) : Number(from) - 1,
        newFrom: now === 0 ? Number(to) : Number(to) - 1,
        before: [],
        after: [],
        added: [],
        tail: 0,
      });
    }
    if (part === "del" || part === "context") hunk?.before.push(text);
    if (part === "add" || part === "context") hunk?.after.push(text);
    if (part === "add") {
      if (before === "add") hunk?.added.at(-1)?.push(text);
      else hunk?.added.push([text]);
    }
    if (part !== "end") before = part;
    if (hunk !== undefined && part !== "end") hunk.tail = part === "context" ? hunk.tail + 1 : 0;
  }
  const isWhole = hunks.every(
    (hunk, at) => hunk.before.length === counts[at]![0] && hunk.after.length === counts[at]![1],
  );
  return hunks.length > 0 && isWhole ? hunks : undefined;
}

/** `isStrict`: a change near the end of the file says where it ends, too. */
const stands = (
  file: readonly string[],
  from: number,
  lines: readonly string[],
  endsHere: boolean,
): boolean =>
  (endsHere ? from + lines.length === file.length : from + lines.length <= file.length) &&
  lines.every((line, at) => file[from + at] === line);

/** Whether the file can be what the step left behind, or what it found. */
const isAfter = (file: readonly string[], hunks: readonly Hunk[], isStrict = false): boolean =>
  hunks.every(({ newFrom, after, tail }) =>
    stands(file, newFrom, after, isStrict && tail < AROUND),
  );
const isBefore = (file: readonly string[], hunks: readonly Hunk[], isStrict = false): boolean =>
  hunks.every(({ oldFrom, before, tail }) =>
    stands(file, oldFrom, before, isStrict && tail < AROUND),
  );

/**
 * Whether the step is in this file; undefined when that is not known. `/undo` can have taken back any of them, and the work
 * went on without it.
 */
function isIn(file: readonly string[], step: readonly Hunk[]): boolean | undefined {
  // Not every tool says as many lines around a change; then the end of the file proves nothing.
  for (const isStrict of [true, false]) {
    if (isAfter(file, step, isStrict)) return true;
    if (isBefore(file, step, isStrict)) return false;
  }
  return undefined;
}

function takenBack(file: readonly string[], hunks: readonly Hunk[]): readonly string[] {
  const lines = [...file];
  for (const { newFrom, before, after } of [...hunks].reverse())
    lines.splice(newFrom, after.length, ...before);
  return lines;
}

const NO_LINES = { diff: "", hasNumbers: true, added: 0, removed: 0 } as const;

function linesNow(
  file: string,
  work: WorkedFile,
  output: (row: StepRow) => string | undefined,
): FileLines | undefined | "as before" {
  const parts = work.steps.map((step) => partOf(step, output));
  const known = parts.filter((part) => part !== undefined);
  const hunks = parts.map((part) => (part === undefined ? undefined : hunksOf(part)));
  const now = linesOf(file);
  if (known.length === 0)
    return work.isNew && now?.length === 0 ? { ...NO_LINES, why: "It is empty." } : undefined;
  const before = now === undefined || work.isCut ? undefined : beforeAll(now, hunks);
  const diff = before === undefined ? undefined : between(work.name, before, now!);
  if (diff === "") return "as before";
  if (diff !== undefined) return { diff, hasNumbers: true, ...countsOf(diff) };
  // Somebody else has written to it. What stands nowhere any more is not shown and not counted, and what was done twice once.
  const seen = new Set<string>();
  const standing = parts.filter((part, at) => {
    const step = hunks[at];
    if (part === undefined || (now !== undefined && !standsSomewhere(now, step))) return false;
    const lines = JSON.stringify(
      step?.map(({ before, after, added }) => (added.length > 0 ? added : [before, after])) ?? part,
    );
    if (seen.has(lines)) return false;
    seen.add(lines);
    return true;
  });
  if (standing.length === 0)
    return { ...NO_LINES, why: "What Omega changed in it is not there any more." };
  const [first, ...more] = standing as readonly string[];
  const asWritten = [first!, ...more.map((part) => part.slice(part.search(/^@@ /mu)))]
    .map((part) => part.replace(/\n+$/u, ""))
    .join("\n");
  const why =
    now === undefined
      ? "It is too long for line numbers here."
      : "Something else has written to it since, so its lines have no numbers.";
  return { diff: asWritten, hasNumbers: false, why, ...countsOf(asWritten) };
}

/** The file as it was before all steps. Undefined when one of them does not fit: then somebody else has written, too. */
function beforeAll(
  now: readonly string[],
  steps: readonly (readonly Hunk[] | undefined)[],
): readonly string[] | undefined {
  let file = now;
  for (const hunks of [...steps].reverse()) {
    const stands = hunks === undefined ? undefined : isIn(file, hunks);
    if (stands === undefined) return undefined;
    if (stands) file = takenBack(file, hunks!);
  }
  return file;
}

/** Whether what a step did is still there, wherever it stands now. */
function standsSomewhere(file: readonly string[], hunks: readonly Hunk[] | undefined): boolean {
  const inFile = (lines: readonly string[]): boolean =>
    `\n${file.join("\n")}\n`.includes(`\n${lines.join("\n")}\n`);
  return (
    hunks?.every(({ added, before, after }) =>
      added.length > 0 ? added.every(inFile) : inFile(after) && !inFile(before),
    ) === true
  );
}

function countsOf(diff: string): { readonly added: number; readonly removed: number } {
  const { totalAdded: added, totalRemoved: removed } = summarizeDiff(diff);
  return { added, removed };
}

/** The lines of a file as the steps know them: cleaned for the screen. */
function linesOf(file: string): readonly string[] | undefined {
  try {
    if (statSync(file).size > LONG_FILE_BYTES) return undefined;
    const text = readFileSync(file, "utf8");
    if (text.includes("\0")) return undefined;
    // The sign in front keeps a file of JSON as it is written: alone it would come back in another form.
    return linesIn(safeTuiText(`+\n${text}`)).slice(1);
  } catch {
    return undefined;
  }
}

function linesIn(text: string): readonly string[] {
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

/** Only what lies between the equal ends is compared. Undefined when that is too much. */
function between(
  name: string,
  before: readonly string[],
  now: readonly string[],
): string | undefined {
  const most = Math.min(before.length, now.length);
  let head = 0;
  while (head < most && before[head] === now[head]) head += 1;
  if (head === before.length && head === now.length) return "";
  let tail = 0;
  while (tail < most - head && before.at(-1 - tail) === now.at(-1 - tail)) tail += 1;
  const from = Math.max(0, head - AROUND);
  const end = Math.max(0, tail - AROUND);
  const text = (lines: readonly string[]): string =>
    lines
      .slice(from, lines.length - end)
      .map((line) => `${line}\n`)
      .join("");
  const diff = unifiedDiff(name, text(before), text(now));
  if (diff === "") return undefined;
  const lines = diff.split("\n");
  const parts = partsOfDiff(lines);
  return lines
    .map((line, at) =>
      parts[at] !== "hunk"
        ? line
        : line.replace(
            /^@@ -(\d+),(\d+) \+(\d+),/u,
            (_all, old: string, many: string, next: string) =>
              `@@ -${Number(old) + from},${many} +${Number(next) + from},`,
          ),
    )
    .join("\n");
}
