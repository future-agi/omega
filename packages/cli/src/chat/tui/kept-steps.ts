/**
 * The steps of a chat on the disk, so that "All steps of this chat" and the row under each answer are there again when the
 * chat is opened another day. They stand in the chat's own folder, beside its long outputs and its teams, and go with it.
 * Each process that works in a chat has two files of its own there: the list, one line for each step, and what the steps
 * printed. An older version does not know the names of these files and leaves them alone.
 *
 * Nothing here may stop a chat: what cannot be written is not kept, and what cannot be read is left out. How much is read is
 * fixed, so a chat with 10,000 steps opens like one with ten.
 */
import { isWorkFacts, type WorkFacts } from "./work-flow.js";
import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  readSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { lstat, readdir, unlink } from "node:fs/promises";
import path from "node:path";
import { heldSecretValuesNow, sameSecretValues } from "../../connect/known-secret-values.js";
import { regExpExec } from "../../own-fields.js";
import { withoutStepCount } from "../turn-work-done.js";
import { safeTuiText, withoutPiecesAtCuts } from "./error-safety.js";
import { KEPT_FAILED_STEPS, KEPT_STEPS, type StepRow } from "./step-source.js";
import { isFileWork, type StepEnd, type StepKind, type StepState } from "./step-words.js";
import { cleanedLine, type TeamLogPlace } from "./team-log.js";
import { isInsideDirectory, isToolOutputFilePath } from "./tool-output-artifacts.js";
import type { TuiMessage } from "./types.js";

/** What a step did with files: enough to know afterwards which file is new and which is changed. */
export interface StepWork {
  readonly kind: StepKind;
  readonly end: Pick<
    StepEnd,
    "files" | "created" | "changes" | "moved" | "added" | "removed" | "unchanged"
  >;
}

export function workOf(kind: StepKind, end: StepEnd): StepWork | undefined {
  if (end.state !== "ok" || !(isFileWork(kind) || kind === "read")) return undefined;
  const { state: _, result: __, tail: ___, lines: ____, outside: _____, ...rest } = end;
  return { kind, end: rest };
}

/** The rows that stay in the chat below an answer, and what they stand below. */
export interface KeptRows {
  readonly rows: readonly Pick<TuiMessage, "text" | "files" | "work">[];
  readonly run: number;
  readonly at: number;
  /** The number of the message in the chat. */
  readonly message: number;
  /** Marks of the message and its answer: they stand in the chat anyway, here they prove that it is still the same one. */
  readonly asked: string;
  readonly answer: string;
  /** It came after the row about the work: a server was stopped. */
  readonly isLine?: boolean;
  /** Files that helpers made or changed: no step names them. */
  readonly made?: readonly { readonly name: string; readonly isNew: boolean }[];
}

export type KeptEntry =
  | {
      readonly kind: "step";
      readonly row: StepRow;
      /** Steps that had failed before this one, in the whole chat. */
      readonly failed: number;
      readonly work?: StepWork;
    }
  | { readonly kind: "rows"; readonly rows: KeptRows };

export interface KeptChat {
  /** Oldest first. */
  readonly entries: readonly KeptEntry[];
  /** The chat had messages before its first list, or has no list at all. */
  readonly isOlder: boolean;
}

/** Bytes: one list, and what the steps of one list printed; then the next two files begin. */
const LIST_BYTES = 4 * 1024 * 1024;
const PRINTED_BYTES = 8 * 1024 * 1024;
/** Bytes of a chat, and of all chats of a project. The oldest outputs go first, a list only when no output is left. */
const CHAT_BYTES = 32 * 1024 * 1024;
export const ALL_CHATS_BYTES = 256 * 1024 * 1024;
/** So much of the lists is read when a chat is opened: about 4,000 steps, some milliseconds. */
const READ_BYTES = 2 * 1024 * 1024;
/** Of a step, in its line. The whole output is beside it. */
const TAIL_CHARS = 300;
const OUTPUT_CHARS = 64 * 1024;
const FLUSH_MS = 250;
/** A chat can be a copy of a copy: so many of them are followed back. */
const COPIES = 5;

const LIST_NAME = /^list-(\d{1,16})-([0-9a-f]{8})\.jsonl$/u;
const ANY_NAME = /^(?:list-\d{1,16}-[0-9a-f]{8}\.jsonl|printed-\d{1,16}-[0-9a-f]{8}\.txt)$/u;
const FOLDER_NAME = /^[A-Za-z0-9._-]{1,120}$/u;
const printedOf = (list: string): string =>
  list.replace(/list-([^/\\]*)\.jsonl$/u, "printed-$1.txt");

type Kept = Omit<StepRow, "seq" | "output" | "outputPath" | "outputAt" | "outputLost" | "facts">;
type Line =
  /** `from`: the chat went on as a copy of this one. `older`: there were messages before the first list. */
  | {
      readonly k: "begin";
      readonly v: 1;
      readonly at: number;
      readonly older?: true;
      /** `messages`: so many of its messages came along. */
      readonly from?: { readonly chat: string; readonly until: number; readonly messages?: number };
    }
  | {
      readonly k: "step";
      readonly row: Kept;
      readonly failed: number;
      readonly lines?: number;
      /** Where its output stands in the other file: from this byte on, so many bytes. */
      readonly out?: readonly [from: number, bytes: number];
      /** A long output has a file of its own. */
      readonly long?: string;
      readonly lost?: true;
      readonly work?: StepWork;
    }
  | ({ readonly k: "rows" } & KeptRows);

interface OwnFiles {
  readonly list: string;
  readonly folder: string;
  listBytes: number;
  printedBytes: number;
}

export interface KeptSteps {
  /** A step that has ended, or something that was said between two steps. */
  readonly step: (row: StepRow, failed: number, work?: StepWork) => void;
  readonly rows: (rows: Omit<KeptRows, "asked" | "answer">, asked: string, answer: string) => void;
  /** The steps of the chat that is open now, from the disk. `messages`: so many stand in it, when it went back. */
  readonly load: (messages?: number) => KeptChat | undefined;
  /** Another chat is opened: what comes next belongs to it. */
  readonly leave: () => void;
  readonly flush: () => void;
  /** The program ends. */
  readonly close: () => void;
}

/** The place where the open chat keeps its files; undefined while there is no chat that is kept. */
export type StepPlace = () => TeamLogPlace | undefined;

export const markOf = (text: string): string =>
  createHash("sha256").update(text.replace(/\s+/gu, " ").trim()).digest("hex").slice(0, 16);

export function createKeptSteps(
  where: StepPlace,
  /** Whether the chat had messages before this process that no list knows of. */
  isOlder: () => boolean = () => false,
  allBytes = ALL_CHATS_BYTES,
): KeptSteps {
  let files: OwnFiles | undefined;
  /** The folder of the chat whose steps are in the list on the screen. */
  let folder: string | undefined;
  let lines: string[] = [];
  let printed: Buffer[] = [];
  let printedBytes = 0;
  /** Said since the last step, or since the chat was changed: written with the next step, if one comes. */
  let early: (() => void)[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  let held: readonly string[] | undefined;
  let hasFailed = false;
  let isTold = false;
  let hasLooked = false;

  const forget = (): void => {
    clearTimeout(timer);
    timer = undefined;
    files = undefined;
    lines = [];
    printed = [];
    printedBytes = 0;
    early = [];
  };
  /** `/fork` and `/rewind` go on in a copy of the chat. The copy names the chat that holds the steps from before. */
  const followCopy = (messages?: number): void => {
    const place = where();
    if (place !== undefined && folder !== undefined && folder !== place.directory())
      begin(place, messages);
  };
  const later = (): void => {
    timer ??= setTimeout(flush, FLUSH_MS);
    timer.unref?.();
  };
  const addLine = (place: TeamLogPlace, line: Line): void => {
    const masked = maskedLine(place, line);
    if (masked === undefined) return;
    // A key that becomes known from here on can stand in the line.
    held ??= heldSecretValuesNow();
    lines.push(masked);
    later();
  };

  /** The files for the chat that is open now. The first step of a process begins them. */
  const begin = (place: TeamLogPlace, messages?: number): OwnFiles => {
    const now = place.directory();
    if (files !== undefined && files.folder !== now) flush();
    if (
      files === undefined ||
      files.folder !== now ||
      files.listBytes > LIST_BYTES ||
      files.printedBytes + printedBytes > PRINTED_BYTES
    ) {
      flush();
      const isCopy = folder !== undefined && folder !== now;
      const isNew = files === undefined || files.folder !== now;
      const name = `list-${Date.now()}-${randomUUID().slice(0, 8)}.jsonl`;
      files = { list: path.join(now, name), folder: now, listBytes: 0, printedBytes: 0 };
      addLine(place, {
        k: "begin",
        v: 1,
        at: Date.now(),
        ...(isNew && isOlder() ? { older: true as const } : {}),
        ...(isCopy
          ? {
              from: {
                chat: path.basename(folder!),
                until: Date.now(),
                ...(messages === undefined ? {} : { messages }),
              },
            }
          : {}),
      });
      folder = now;
      if (!isTold)
        place.onDeleted?.(() => {
          forget();
          folder = undefined;
        });
      isTold = true;
    }
    return files;
  };

  const flush = (): void => {
    clearTimeout(timer);
    timer = undefined;
    const own = files;
    if (own === undefined || lines.length === 0) return;
    const text = Buffer.from(`${lines.join("\n")}\n`, "utf8");
    const outputs = Buffer.concat(printed);
    lines = [];
    printed = [];
    printedBytes = 0;
    if (hasFailed) return;
    try {
      const now = heldSecretValuesNow();
      const isFirst = own.listBytes === 0;
      if (isFirst) makeFolder(own.folder);
      if (held === undefined || sameSecretValues(now, held)) {
        // The output first: no line ever speaks of one that is not there.
        if (outputs.length > 0) {
          append(printedOf(own.list), outputs, own.printedBytes === 0);
          own.printedBytes += outputs.length;
        }
        append(own.list, text, isFirst);
        own.listBytes += text.length;
      } else maskAgain(own, text.toString("utf8"), where());
      held = now;
      if (isFirst) {
        makeRoom(own.folder);
        if (!hasLooked) lookAtAllChats(path.dirname(own.folder), allBytes);
        hasLooked = true;
      }
    } catch (error) {
      // Another window has deleted the chat: its files do not come back. A full disk, or one that is read only: nothing is kept.
      if ((error as NodeJS.ErrnoException).code === "ENOENT") files = undefined;
      else hasFailed = true;
    }
  };

  const write = (row: StepRow, failed: number, work: StepWork | undefined): void => {
    const place = where();
    if (place === undefined || hasFailed) return;
    const own = begin(place);
    const { seq: _, output, outputPath, outputLost, outputAt: __, facts, ...rest } = row;
    const whole =
      output === undefined || output.length > OUTPUT_CHARS ? undefined : maskedText(place, output);
    let out: readonly [number, number] | undefined;
    if (outputPath === undefined && whole !== undefined) {
      const bytes = Buffer.from(whole, "utf8");
      out = [own.printedBytes + printedBytes, bytes.length];
      printed.push(bytes);
      printedBytes += bytes.length;
    }
    // The end of a long output is said by its facts alone, and those stay behind.
    const tail = rest.tail.length > 0 ? rest.tail : (facts?.end ?? []);
    const long =
      outputPath === undefined ? undefined : path.relative(path.dirname(own.folder), outputPath);
    addLine(place, {
      k: "step",
      row: { ...rest, tail },
      failed,
      ...(facts === undefined ? {} : { lines: facts.lines }),
      ...(out === undefined ? {} : { out }),
      ...(long === undefined ? {} : { long }),
      ...((output !== undefined && out === undefined && long === undefined) || outputLost === true
        ? { lost: true as const }
        : {}),
      ...(work === undefined ? {} : { work }),
    });
  };
  const withEarly = (then: () => void): void => {
    const before = early;
    early = [];
    for (const one of before) one();
    then();
  };

  return {
    step: (row, failed, work) => {
      if (row.n !== undefined) withEarly(() => write(row, failed, work));
      else if (early.length < 100) early.push(() => write(row, failed, work));
    },
    rows: (rows, asked, answer) =>
      withEarly(() => {
        const place = where();
        if (place === undefined || hasFailed) return;
        begin(place);
        addLine(place, { k: "rows", ...rows, asked: markOf(asked), answer: markOf(answer) });
      }),
    load: (messages) => {
      followCopy(messages);
      flush();
      const place = where();
      if (place === undefined) return undefined;
      folder = place.directory();
      return readChat(folder);
    },
    leave: () => {
      flush();
      forget();
      folder = undefined;
    },
    flush,
    close: () => {
      followCopy();
      flush();
    },
  };
}

/** Every text of a line without its keys, also without the piece of one that a cut has left. Then what is too long is cut. */
function maskedLine(place: TeamLogPlace, line: Line): string | undefined {
  try {
    const masked = place.mask(
      JSON.stringify(line, (_, value: unknown) =>
        typeof value === "string" ? withoutPiecesAtCuts(value) : value,
      ),
    );
    if (masked === undefined || line.k !== "step") return masked;
    const kept = JSON.parse(masked) as typeof line;
    const tail = kept.row.tail.map((one) => one.slice(0, TAIL_CHARS));
    return JSON.stringify({ ...kept, row: { ...kept.row, tail } });
  } catch {
    return undefined;
  }
}

function maskedText(place: TeamLogPlace, text: string): string | undefined {
  const masked = place.mask(JSON.stringify(text));
  return masked === undefined ? undefined : (JSON.parse(masked) as string);
}

// ── writing ─────────────────────────────────────────────────────────────────────────────────────────────────────────────

/** Readable by the person alone. A file that is gone does not come back, and nothing is written through a link. */
function append(file: string, text: Buffer, isNew: boolean): void {
  const how = isNew ? constants.O_CREAT | constants.O_EXCL : 0;
  const open = openSync(
    file,
    constants.O_WRONLY | constants.O_APPEND | (constants.O_NOFOLLOW ?? 0) | how,
    0o600,
  );
  try {
    if (writeSync(open, text) < text.length) throw new Error("the disk is full");
  } finally {
    closeSync(open);
  }
}

/** A project that was checked out can bring a link, and it would lead somewhere else. */
const isOwnFolder = (folder: string): boolean =>
  [path.dirname(path.dirname(folder)), path.dirname(folder), folder].every(
    (one) => lstatSync(one, { throwIfNoEntry: false })?.isSymbolicLink() !== true,
  );

function makeFolder(folder: string): void {
  if (!isOwnFolder(folder)) throw new Error("the folder is a link");
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  chmodSync(folder, 0o700);
}

/**
 * A key became known since the last writing, and it can stand in what was written before: the list is written once more with
 * the keys of now, and `more` with it. Where the key stood in an output nobody knows, so the outputs go.
 */
function maskAgain(own: OwnFiles, more: string, place: TeamLogPlace | undefined): void {
  const printed = printedOf(own.list);
  if (lstatSync(printed, { throwIfNoEntry: false }) !== undefined) unlinkSync(printed);
  own.printedBytes = 0;
  const before = own.listBytes === 0 ? "" : readFileSync(own.list, "utf8");
  const lines = `${before}${more}`.split("\n").flatMap((line) => {
    if (line === "") return [];
    const { out, ...rest } = JSON.parse(line) as Line & { readonly out?: unknown };
    const text =
      place && maskedLine(place, (out === undefined ? rest : { ...rest, lost: true }) as Line);
    return text === undefined ? [] : [text];
  });
  if (own.listBytes > 0) unlinkSync(own.list);
  const text = Buffer.from(`${lines.join("\n")}\n`, "utf8");
  append(own.list, text, true);
  own.listBytes = text.length;
}

interface FileOnDisk {
  readonly file: string;
  readonly begun: number;
  readonly bytes: number;
}

const isPrinted = ({ file }: FileOnDisk): boolean => path.basename(file).startsWith("printed-");
/** What goes first: outputs before lists, the oldest first. */
const byWorth = (a: FileOnDisk, b: FileOnDisk): number =>
  Number(isPrinted(b)) - Number(isPrinted(a)) || a.begun - b.begun;

function filesIn(folder: string): readonly FileOnDisk[] {
  return readdirSync(folder)
    .filter((name) => regExpExec(ANY_NAME, name) !== null)
    .flatMap((name) => {
      const file = path.join(folder, name);
      const info = lstatSync(file, { throwIfNoEntry: false });
      return info?.isFile() === true
        ? [{ file, begun: Number(name.split("-")[1]), bytes: info.size }]
        : [];
    });
}

const goesOver = (files: readonly FileOnDisk[], most: number): readonly FileOnDisk[] => {
  let bytes = files.reduce((sum, one) => sum + one.bytes, 0);
  return [...files].sort(byWorth).filter((one) => {
    if (bytes <= most) return false;
    bytes -= one.bytes;
    return true;
  });
};

function makeRoom(folder: string): void {
  for (const { file } of goesOver(filesIn(folder), CHAT_BYTES)) unlinkSync(file);
}

/** All chats together have a bound, too. Looked at once in a process, in its own time. */
function lookAtAllChats(root: string, most: number): void {
  const look = async (): Promise<void> => {
    const files: FileOnDisk[] = [];
    for (const chat of await readdir(root, { withFileTypes: true })) {
      if (!chat.isDirectory()) continue;
      const folder = path.join(root, chat.name);
      for (const name of await readdir(folder).catch(() => [])) {
        if (regExpExec(ANY_NAME, name) === null) continue;
        const file = path.join(folder, name);
        const info = await lstat(file).catch(() => undefined);
        if (info?.isFile() === true)
          files.push({ file, begun: Number(name.split("-")[1]), bytes: info.size });
      }
    }
    for (const { file } of goesOver(files, most)) await unlink(file).catch(() => undefined);
  };
  setTimeout(() => void look().catch(() => undefined), 2_000).unref?.();
}

// ── reading ─────────────────────────────────────────────────────────────────────────────────────────────────────────────

function readChat(folder: string): KeptChat {
  const room = { bytes: READ_BYTES, steps: KEPT_STEPS + KEPT_FAILED_STEPS };
  // Without a list nothing is known of its messages: an earlier version kept none.
  return readFolder(folder, WHOLE, room, COPIES) ?? { entries: [], isOlder: true };
}

interface Room {
  bytes: number;
  steps: number;
}

/** What of a chat belongs to its copy: the steps until then, and the rows below the messages that came along. */
interface Part {
  readonly until: number;
  readonly messages: number;
}
const WHOLE: Part = { until: Infinity, messages: Infinity };

/** From the newest list back, as far as there is room. */
function readFolder(folder: string, part: Part, room: Room, copies: number): KeptChat | undefined {
  let lists: readonly FileOnDisk[];
  try {
    if (!isOwnFolder(folder) || lstatSync(folder, { throwIfNoEntry: false }) === undefined)
      return undefined;
    lists = filesIn(folder).filter((one) => !isPrinted(one));
  } catch {
    return undefined;
  }
  const read: { readonly begun: number; readonly entries: readonly KeptEntry[] }[] = [];
  let isOlder = false;
  for (const { file, begun } of [...lists].sort((a, b) => b.begun - a.begun)) {
    if (begun > part.until) continue;
    if (room.bytes <= 0 || room.steps <= 0) return { entries: inOrder(read), isOlder: false };
    try {
      const { first, isWhole, entries } = readList(file, part, room);
      read.push({ begun, entries });
      if (first?.older === true) isOlder = true;
      if (!isWhole) return { entries: inOrder(read), isOlder: false };
      if (
        first?.from !== undefined &&
        copies > 0 &&
        regExpExec(FOLDER_NAME, first.from.chat) !== null
      ) {
        const chat = path.join(path.dirname(folder), path.basename(first.from.chat));
        const { until, messages = Infinity } = first.from;
        const own = { until, messages: Math.min(messages, part.messages) };
        const before = readFolder(chat, own, room, copies - 1);
        return {
          entries: [...(before?.entries ?? []), ...inOrder(read)],
          isOlder: before === undefined || before.isOlder,
        };
      }
    } catch {
      // The next one may be readable.
    }
  }
  return read.length === 0 ? undefined : { entries: inOrder(read), isOlder };
}

const timeOf = (entry: KeptEntry): number => (entry.kind === "step" ? entry.row.at : entry.rows.at);

/** Two windows can have worked in one chat at the same time. */
function inOrder(
  read: readonly { readonly begun: number; readonly entries: readonly KeptEntry[] }[],
): readonly KeptEntry[] {
  return [...read]
    .sort((a, b) => a.begun - b.begun)
    .flatMap(({ entries }) => entries)
    .sort((a, b) => timeOf(a) - timeOf(b));
}

/** Runs are counted anew in each process; so that two of them are never one, each list has numbers of its own. */
const RUNS_APART = 1_000_000;

function readList(
  file: string,
  { until, messages }: Part,
  room: Room,
): {
  readonly first: Extract<Line, { readonly k: "begin" }> | undefined;
  readonly isWhole: boolean;
  readonly entries: readonly KeptEntry[];
} {
  const open = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const { size } = fstatSync(open);
    const bytes = Math.min(size, room.bytes);
    const text = Buffer.allocUnsafe(bytes);
    const got = readSync(open, text, 0, bytes, size - bytes);
    const all = text.toString("utf8", 0, got).split("\n");
    // The first line of a part has lost its beginning.
    if (bytes < size) all.shift();
    room.bytes -= bytes;
    const head = Buffer.allocUnsafe(1_024);
    const [line] = head.toString("utf8", 0, readSync(open, head, 0, head.length, 0)).split("\n");
    const begin = lineOf(line ?? "");
    const base = Number(regExpExec(LIST_NAME, path.basename(file))?.[1] ?? 0) % 1_000_000_000;
    const entries: KeptEntry[] = [];
    for (let at = all.length - 1; at >= 0 && room.steps > 0; at -= 1) {
      const entry = entryOf(lineOf(all[at]!), file, base * RUNS_APART);
      if (entry === undefined || timeOf(entry) > until) continue;
      if (entry.kind === "rows" && entry.rows.message > messages) continue;
      if (entry.kind === "step" && entry.row.n !== undefined) room.steps -= 1;
      entries.push(entry);
    }
    return {
      first: begin?.k === "begin" ? begin : undefined,
      isWhole: bytes === size && room.steps > 0,
      entries: entries.reverse(),
    };
  } finally {
    closeSync(open);
  }
}

/** Every text is cleaned again: a project from somebody else can bring such a file. */
function lineOf(text: string): Line | undefined {
  if (text === "") return undefined;
  try {
    const line = cleanedLine(text) as Line | null;
    return typeof line === "object" && line !== null ? line : undefined;
  } catch {
    return undefined;
  }
}

const STATES: ReadonlySet<StepState | "text"> = new Set([
  "ok",
  "failed",
  "unclear",
  "notRun",
  "cut",
  "text",
]);
const isText = (value: unknown): value is string => typeof value === "string";
const isCount = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) >= 0;
const areTexts = (value: unknown): value is readonly string[] =>
  Array.isArray(value) && value.every(isText);

function entryOf(line: Line | undefined, list: string, base: number): KeptEntry | undefined {
  if (line?.k === "rows") {
    const { rows, run, at, message, asked, answer, isLine, made } = line;
    const isRight =
      isCount(run) &&
      isCount(at) &&
      isCount(message) &&
      isText(asked) &&
      isText(answer) &&
      Array.isArray(rows) &&
      rows.every(
        (row) =>
          isText(row?.text) &&
          (row.files === undefined || areFiles(row.files)) &&
          (row.work === undefined || isWorkFacts(row.work)),
      ) &&
      (made === undefined || (Array.isArray(made) && made.every((file) => isText(file?.name))));
    if (!isRight) return undefined;
    return {
      kind: "rows",
      rows: {
        rows,
        run: base + run,
        at,
        message,
        asked,
        answer,
        ...(isLine === true ? { isLine } : {}),
        ...(made === undefined ? {} : { made }),
      },
    };
  }
  if (line?.k !== "step" || typeof line.row !== "object" || line.row === null) return undefined;
  const { row, failed, out, long, lost, lines, work } = line;
  const isRight =
    isCount(row.run) &&
    isCount(row.at) &&
    (row.n === undefined || isCount(row.n)) &&
    isText(row.word) &&
    isText(row.what) &&
    STATES.has(row.state as StepState) &&
    areTexts(row.right) &&
    areTexts(row.tail) &&
    [row.tool, row.summary, row.verdict].every((text) => text === undefined || isText(text)) &&
    isCount(failed);
  if (!isRight) return undefined;
  const root = path.dirname(path.dirname(list));
  const whole = isText(long) ? path.join(root, long) : undefined;
  const isLong =
    whole !== undefined && isInsideDirectory(root, whole) && isToolOutputFilePath(whole);
  const isBeside =
    Array.isArray(out) && isCount(out[0]) && isCount(out[1]) && out[1] <= 4 * OUTPUT_CHARS;
  return {
    kind: "step",
    failed,
    row: {
      ...row,
      seq: 0,
      run: base + row.run,
      ...(isCount(lines) ? { facts: { lines, end: row.tail } } : {}),
      ...(isLong ? { outputPath: whole } : {}),
      ...(isBeside ? { outputAt: { file: printedOf(list), from: out[0], bytes: out[1] } } : {}),
      ...(lost === true || (whole !== undefined && !isLong) ? { outputLost: true } : {}),
    },
    ...(isWork(work) ? { work } : {}),
  };
}

const areFiles = (files: unknown): boolean =>
  Array.isArray(files) && files.every((file) => isText(file?.name) && isText(file?.path));

function isWork(work: StepWork | undefined): work is StepWork {
  const end = work?.end;
  return (
    isText(work?.kind) &&
    typeof end === "object" &&
    end !== null &&
    areTexts(end.files) &&
    (end.created === undefined || areTexts(end.created)) &&
    (end.moved === undefined || (areTexts(end.moved) && end.moved.length === 2)) &&
    (end.changes === undefined ||
      (Array.isArray(end.changes) &&
        end.changes.every(
          (one) => isText(one?.path) && isCount(one.added) && isCount(one.removed),
        )))
  );
}

/**
 * The rows of a chat that is opened again, with those about its work above the answers they belong to. `newest`: the number
 * of the last message among them. The number says which message it was and the marks that it still is the same one: people
 * write the same words again and again, and "Done." is an answer to all of them. Two windows on one chat count each for
 * itself; a row whose number stands for another message goes below the newest one with its words that has none yet.
 */
export function withKeptRows(
  messages: readonly TuiMessage[],
  newest: number,
  kept: readonly KeptRows[],
): readonly TuiMessage[] {
  const turns = turnsOf(messages, newest);
  const byNumber = new Map(turns.map((turn) => [turn.number, turn]));
  const others: KeptRows[] = [];
  // The newest first: a message that was tried again has the answer of the last time.
  for (const one of [...kept].reverse()) {
    const turn = byNumber.get(one.message);
    if (turn?.asked !== one.asked) others.push(one);
    else if (one.isLine === true) turn.lines.unshift(one);
    else if (turn.work === undefined && isAnswered(turn, one)) turn.work = one;
  }
  for (const one of others) {
    const turn = turns
      .filter(
        (own) =>
          own.asked === one.asked &&
          isAnswered(own, one) &&
          (one.isLine === true || own.work === undefined),
      )
      .at(-1);
    if (turn === undefined) continue;
    if (one.isLine === true) turn.lines.unshift(one);
    else turn.work = one;
  }
  let lines = 0;
  const drawn = ({ run, isLine, rows }: KeptRows): readonly TuiMessage[] =>
    rows.map(({ text, files, work }) => ({
      id: isLine === true ? `run-kept-${(lines += 1)}` : `run-closed-${run}`,
      role: "system",
      text: safeTuiText(text),
      ...(files === undefined ? {} : { files }),
      // In the open chat the runs have other numbers than on the disk.
      ...(work === undefined ? {} : { work: { ...safeWork(work), run } }),
    }));
  return turns.flatMap(({ rows, work, lines: more }) => {
    if (work === undefined) return [...rows, ...more.flatMap(drawn)];
    // The work came before the answer, and there it stands.
    const answer = rows.map(({ role }) => role).lastIndexOf("assistant");
    const at = answer < 0 ? rows.length : answer;
    const counted = rows.map(withoutCount);
    return [...counted.slice(0, at), ...drawn(work), ...counted.slice(at), ...more.flatMap(drawn)];
  });
}

/** The words in it can come from a file that somebody else has written to. */
function safeWork(work: WorkFacts): WorkFacts {
  const safe = Object.entries(work).map(([name, value]: [string, unknown]) => [
    name,
    typeof value === "string" ? safeTuiText(value) : Array.isArray(value) ? value.map((one: string) => safeTuiText(one)) : value,
  ]);
  return Object.fromEntries(safe) as WorkFacts;
}

/** The row about the work beside it says how many steps there were. */
const withoutCount = (row: TuiMessage): TuiMessage =>
  row.role === "system" ? { ...row, text: withoutStepCount(row.text) } : row;

/** A message with all that stands below it, or what comes before the first one. */
interface Turn {
  readonly rows: readonly TuiMessage[];
  /** Undefined when no message begins it. */
  readonly number: number | undefined;
  readonly asked: string | undefined;
  readonly answers: ReadonlySet<string>;
  work: KeptRows | undefined;
  readonly lines: KeptRows[];
}

function turnsOf(messages: readonly TuiMessage[], newest: number): readonly Turn[] {
  const parts: TuiMessage[][] = [];
  for (const row of messages) {
    if (row.role === "user" || row.compactionSummary !== undefined || parts.length === 0)
      parts.push([]);
    parts.at(-1)!.push(row);
  }
  let number = newest;
  return parts
    .reverse()
    .map((rows): Turn => {
      const first = rows[0]!;
      const isMessage = first.role === "user";
      const own = isMessage ? number : undefined;
      number -= isMessage ? 1 : (first.compactionSummary?.turns ?? 0);
      return {
        rows,
        number: own,
        asked: isMessage ? markOf(first.text) : undefined,
        answers: new Set(
          rows.filter(({ role }) => role === "assistant").map(({ text }) => markOf(text)),
        ),
        work: undefined,
        lines: [],
      };
    })
    .reverse();
}

const NOTHING = markOf("");
/** A message that was stopped may have no answer, or the half of one. */
const isAnswered = ({ answers }: Turn, { answer }: KeptRows): boolean =>
  answer === NOTHING || answers.has(answer);

/** What a step printed, out of the file beside its list; undefined when it is no longer kept. */
export function readPrinted({
  file,
  from,
  bytes,
}: NonNullable<StepRow["outputAt"]>): string | undefined {
  try {
    const open = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const text = Buffer.allocUnsafe(bytes);
      if (readSync(open, text, 0, bytes, from) < bytes) return undefined;
      return text.toString("utf8");
    } finally {
      closeSync(open);
    }
  } catch {
    return undefined;
  }
}
