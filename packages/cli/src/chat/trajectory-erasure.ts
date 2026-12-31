/**
 * Takes rows out of the files of past turns (`trajectories.jsonl`), which hold the text of a chat's turns, for `omega memory erase`
 * and `/delete`. Whose a row is the caller says (chat-words-left.ts). Many chats append to such a file and none takes a lock, so
 * what one appends while the file is replaced is moved to the new one.
 */
import { randomUUID } from "node:crypto";
import {
  appendFileSync,
  closeSync,
  linkSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
} from "node:fs";
import path from "node:path";
import { renameSyncWithRetry, withFileLockSync, writeFileAtomicSync } from "@omega/core";
import { ownField } from "../own-fields.js";
import { type Said, saidIn } from "./damaged-lines.js";
import {
  chatKey,
  forgetTurns,
  markedChat,
  type NamesTurn,
  noteErasedTurns,
} from "./deleted-chat-turns.js";
import {
  defaultTrajectDbStorePath,
  recordsOfFolder,
  storedFolderIsClear,
  trajectoryUserId,
} from "./trajectdb-bridge.js";

export type TurnRow = Record<string, unknown>;

export interface ErasedRows {
  readonly goes: (row: TurnRow) => boolean;
  /** Whether a damaged line can be a row that goes, by what can still be read in it. */
  readonly mayGo: (said: Said) => boolean;
}

/** A row that was taken out, and the file it was in. */
export interface TakenRow {
  readonly id: string;
  readonly file: string;
  readonly line: string;
}

/** A file that could not be read or changed. `code` is the system's, such as `EROFS`. */
export interface FailedFile {
  readonly file: string;
  readonly code: string;
}

export interface RowsErased {
  readonly erased: number;
  /** Of the erased rows: their ids, and the requests they had. */
  readonly ids: readonly string[];
  readonly goals: readonly string[];
  readonly failed: readonly FailedFile[];
  /** The rows themselves, for an erase that can be taken back. */
  readonly taken?: readonly TakenRow[];
}

class FileError extends Error {
  constructor(
    readonly file: string,
    readonly code: string,
  ) {
    super(`a file of past turns cannot be read or changed (${code})`);
  }
}

/** Erases the rows that go from each of `files`, and from what a stopped erase left beside it. One that fails does not stop the rest. */
export function eraseTurnRows(files: readonly string[], rows: ErasedRows): RowsErased {
  const failed: FailedFile[] = [],
    gone: string[] = [],
    taken: TakenRow[] = [];
  for (const file of new Set(files.map(behindLink))) {
    // The file and what is left of it have most rows twice.
    const ofFile = new Set<string>();
    const noted = (name: string, work: () => readonly string[]): void => {
      try {
        for (const line of work()) ofFile.add(line);
      } catch (error) {
        failed.push(
          error instanceof FileError
            ? { file: error.file, code: error.code }
            : { file: name, code: codeOf(error) },
        );
      }
    };
    noted(file, () => eraseIn(file, rows));
    noted(path.dirname(file), () => {
      for (const name of leftovers(file)) noted(name, () => eraseInLeftover(name, file, rows));
      return [];
    });
    gone.push(...ofFile);
    for (const line of ofFile) {
      const id = ownField(rowOf(line) ?? {}, "id");
      if (typeof id === "string") taken.push({ id, file, line });
    }
  }
  const values = (field: string): string[] =>
    gone.flatMap((line) => {
      const value = ownField(rowOf(line) ?? {}, field);
      return typeof value === "string" ? [value] : [];
    });
  return { erased: gone.length, ids: values("id"), goals: values("goal"), failed, taken };
}

function codeOf(error: unknown): string {
  const { code, message } = error as NodeJS.ErrnoException;
  return code ?? (message.startsWith("Timed out") ? "in use" : "unknown");
}

/** A chat writes through a symbolic link, so an erase must reach the file behind it. */
function behindLink(file: string): string {
  try {
    return realpathSync(file);
  } catch {
    return path.resolve(file);
  }
}

function rowOf(line: string): TurnRow | undefined {
  try {
    const row: unknown = JSON.parse(line);
    return row !== null && typeof row === "object" ? (row as TurnRow) : {};
  } catch {
    return undefined; // damaged
  }
}

interface Sifted {
  readonly gone: readonly string[];
  readonly kept: readonly string[];
}

function sift(bytes: Buffer, { goes }: ErasedRows): Sifted {
  const gone: string[] = [],
    kept: string[] = [];
  for (const line of bytes.toString("utf8").split("\n")) {
    if (line.trim() === "") continue;
    const row = rowOf(line);
    (row !== undefined && goes(row) ? gone : kept).push(line);
  }
  return { gone, kept };
}

/**
 * `kept` without the lines that mark an erased chat as deleted (deleted-chat-turns.ts): they name the chat, its folder and its user.
 * One stays while a turn of that chat does: without the line, a new chat would recall the turn.
 */
function withoutMarks(kept: readonly string[], { goes }: ErasedRows): readonly string[] {
  const marks = new Map<string, string | undefined>(),
    turns = new Set<string | undefined>();
  for (const line of kept) {
    const row = rowOf(line),
      chat = markedChat(row);
    if (chat === undefined) turns.add(chatKey(row));
    else if (goes(chat)) marks.set(line, chatKey(chat));
  }
  return marks.size === 0
    ? kept
    : kept.filter((line) => !marks.has(line) || turns.has(marks.get(line)));
}

/** What `work` finds in the open file; `none` for a missing one. */
function onFile<T>(file: string, none: T, work: (fd: number) => T): T {
  let fd: number | undefined;
  try {
    // A link can lead to a pipe or a device, and reading one of these may never end.
    const stats = statSync(file, { throwIfNoEntry: false });
    if (stats === undefined) return none;
    if (!stats.isFile()) throw new FileError(file, "not a file");
    fd = openSync(file, "r");
    return work(fd);
  } catch (error) {
    if (error instanceof FileError) throw error;
    if (fd === undefined && codeOf(error) === "ENOENT") return none;
    throw new FileError(file, codeOf(error));
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** How long a chat that opened the file before it was replaced gets to finish its one short write. */
const SETTLE_MS = 20;

/** The rows that went. The lock is for another erase: with two at once, the second would write back what the first took out. */
function eraseIn(file: string, rows: ErasedRows): readonly string[] {
  const hasWork = (bytes: Buffer): boolean => {
    const { gone, kept } = sift(bytes, rows);
    return gone.length > 0 || withoutMarks(kept, rows).length < kept.length;
  };
  if (!onFile(file, false, (fd) => hasWork(readFileSync(fd)))) return [];
  return withFileLockSync(
    `${file}.lock`,
    () =>
      onFile<readonly string[]>(file, [], (fd) => {
        const read = readFileSync(fd),
          whole = read.lastIndexOf(0x0a) + 1,
          first = sift(read.subarray(0, whole), rows),
          kept = withoutMarks(first.kept, rows);
        if (!hasWork(read)) return [];
        if (kept.length === 0) rmSync(file, { force: true });
        else replaceOpenFile(file, `${kept.join("\n")}\n`);
        // What follows the last whole line, and what a chat has appended to the replaced file since, which is still open here.
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, SETTLE_MS);
        const rest = sift(Buffer.concat([read.subarray(whole), readFileSync(fd)]), rows);
        if (rest.kept.length > 0)
          appendFileSync(file, `${rest.kept.join("\n")}\n`, { encoding: "utf8", mode: 0o600 });
        return [...first.gone, ...rest.gone];
      }),
    { timeoutMs: 5_000 },
  );
}

/** Remove a file that another program may have open: Node tries again only with `recursive`. */
function removeFile(file: string): void {
  rmSync(file, { force: true, recursive: true, maxRetries: 5, retryDelay: 50 });
}

/**
 * `text` takes the place of what is in `file`, which the caller holds open. Windows refuses to rename another file over an open one,
 * but lets the open one be moved: there it goes aside, the new text gets its name, and it is removed. The new text is written
 * before anything moves, and never replaces a file that another chat has made meanwhile: that chat's rows stay in it. From the
 * move on, an error names the file aside, which still has every row. What a stop on the way leaves is a {@link LEFTOVER}.
 */
export function replaceOpenFile(file: string, text: string, platform = process.platform): void {
  if (platform !== "win32") return writeFileAtomicSync(file, text);
  const old = `${file}.${randomUUID()}.old`,
    next = `${old}.new`;
  writeFileAtomicSync(next, text);
  try {
    renameSyncWithRetry(file, old);
  } catch (error) {
    removeFile(next);
    throw error;
  }
  try {
    try {
      linkSync(next, file); // refuses a name that is taken
    } catch {
      appendFileSync(file, text, { encoding: "utf8", mode: 0o600 });
    }
    removeFile(next);
    removeFile(old);
  } catch (error) {
    throw new FileError(old, codeOf(error));
  }
}

/** The end of the names {@link replaceOpenFile} gives the old file and the new text while it works. */
const LEFTOVER =
  /\.[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.old(?:\.new)?$/u;

/** What a replacement that was stopped halfway, or could not remove the old file, left beside `file`: rows are in it. */
export function leftovers(file: string): string[] {
  const folder = path.dirname(file);
  try {
    return readdirSync(folder, { withFileTypes: true })
      .filter(
        ({ name }) => LEFTOVER.test(name) && name.replace(LEFTOVER, "") === path.basename(file),
      )
      .filter((entry) => entry.isFile())
      .map(({ name }) => path.join(folder, name));
  } catch (error) {
    if (["ENOENT", "ENOTDIR"].includes(codeOf(error))) return [];
    throw error;
  }
}

/**
 * Erases the rows of the leftover `name` that go. Those that stay may be nowhere else, so they stay in it; when `file` has them all,
 * the leftover is removed. No chat adds rows to it, so it is closed before it is replaced, which Windows needs.
 */
function eraseInLeftover(name: string, file: string, rows: ErasedRows): readonly string[] {
  const { gone, kept: all } = onFile<Sifted>(name, { gone: [], kept: [] }, (fd) =>
      sift(readFileSync(fd), rows),
    ),
    kept = withoutMarks(all, rows);
  if (gone.length === 0 && kept.length === all.length) return [];
  const live = new Set(
    onFile<readonly string[]>(file, [], (fd) => sift(readFileSync(fd), rows).kept),
  );
  if (kept.every((line) => live.has(line))) removeFile(name);
  else writeFileAtomicSync(name, `${kept.join("\n")}\n`);
  return gone;
}

/** Whether what can be read of a damaged line says that it can be one of the rows that go. */
export const mayBeErased = (line: string, { mayGo }: ErasedRows): boolean => mayGo(saidIn(line));

/** The erased facts of one person. */
export interface ErasedFacts {
  /** The person as memory names them; undefined for facts of a chat without a user. */
  readonly userId: string | undefined;
  /** Whether a turn has one of the facts in its words. */
  readonly isTurn: NamesTurn;
}

interface FactPlaces {
  /** The folder whose memory had the facts; undefined when it is not known. */
  readonly workspaceRoot: string | undefined;
  readonly env: NodeJS.ProcessEnv;
  /** Files with records of past turns, besides the default ones. */
  readonly files: readonly string[];
  /** The rows that the same erase takes anyway: they are not counted here. */
  readonly goesAnyway: (row: TurnRow) => boolean;
}

/** A file that cannot be read, or, with `lines`, one with damaged lines that can still have the words of a fact. */
export interface UnreadFactFile extends FailedFile {
  readonly lines?: readonly number[];
}

/** The past turns that have an erased fact in their words. */
export interface TurnsWithFacts {
  /** How many {@link erase} would take out. */
  readonly matched: number;
  /** Those of the same person that stay: they are of another folder, or nobody can tell of which. */
  readonly elsewhere: number;
  /** Those of `elsewhere` that can be of this folder and person: how they are stored does not tell. */
  readonly unsure: number;
  /** The turns that {@link erase} would take out, by their ids: one can be in two files. */
  readonly ids: ReadonlySet<string>;
  /** An erase leaves these as they are. */
  readonly unread: readonly UnreadFactFile[];
  erase(): RowsErased;
}

/**
 * The turns of the project whose words have an erased fact: "Please remember that ..." is a past turn as well, and its record would
 * keep the fact. Only those of the person whose fact it was go, and only those of the folder whose memory had it: another project
 * can have been told the same.
 */
export function findTurnsWithFacts(
  facts: readonly ErasedFacts[],
  { workspaceRoot, env, files: more, goesAnyway }: FactPlaces,
): TurnsWithFacts {
  if (facts.length === 0)
    return {
      ...{ matched: 0, elsewhere: 0, unsure: 0, ids: new Set<string>(), unread: [] },
      erase: () => ({ erased: 0, ids: [], goals: [], failed: [] }),
    };
  const people = facts.map(({ userId, isTurn }) => ({
    isTurn,
    id: userId === undefined ? undefined : trajectoryUserId(userId),
    // The store masks a name that looks like a key: other people's are masked alike.
    isSure: userId === undefined || !userId.includes("[redacted"),
  }));
  const standard = defaultTrajectDbStorePath(env),
    own = people.flatMap(({ id }) =>
      id === undefined ? [] : [defaultTrajectDbStorePath(env, id)],
    ),
    files = [...new Set([standard, ...more, ...own].map(behindLink))];
  const isOfFolder =
    workspaceRoot === undefined || !storedFolderIsClear(workspaceRoot, env)
      ? undefined
      : recordsOfFolder(workspaceRoot, env);
  const whose = (row: TurnRow): "goes" | "stays" | "unsure" | undefined => {
    if (typeof ownField(row, "id") !== "string") return undefined; // a mark
    const turn = turnOf(row),
      its = people.filter(({ id, isTurn }) => id === ownField(row, "userId") && isTurn(turn));
    if (its.length === 0) return undefined;
    const workspace = ownField(row, "workspace"),
      isHere = typeof workspace === "string" && isOfFolder?.({ workspace }) === true;
    if (isOfFolder === undefined || typeof workspace !== "string") return "unsure";
    return !isHere ? "stays" : its.some(({ isSure }) => isSure) ? "goes" : "unsure";
  };
  /** Whether a damaged line can be such a turn: by its words, unless it still names another person. */
  const mayHaveFact = (line: string): boolean => {
    const said = saidIn(line);
    return people.some(
      ({ id, isTurn }) =>
        said("userId", new Set([id])) !== false &&
        isTurn({ goal: line, lessons: [], toolsUsed: [] }),
    );
  };
  const rows: ErasedRows = { goes: (row) => whose(row) === "goes", mayGo: () => false };
  const ids = new Set<string>();
  let matched = 0,
    elsewhere = 0,
    unsure = 0;
  const unread: UnreadFactFile[] = [];
  for (const file of files) {
    // What a stopped erase left beside the file has most rows twice.
    const going = new Set<string>(),
      staying = new Set<string>(),
      unclear = new Set<string>();
    for (const name of [file, ...leftoversOf(file, unread)]) {
      const damaged: number[] = [];
      for (const [index, line] of linesOf(name, unread).entries()) {
        if (line.trim() === "") continue;
        const row = rowOf(line);
        if (row === undefined) {
          if (mayHaveFact(line)) damaged.push(index + 1);
          continue;
        }
        const kind = goesAnyway(row) ? undefined : whose(row);
        if (kind === "goes") {
          going.add(line);
          ids.add(String(ownField(row, "id")));
        } else if (kind === "stays") staying.add(line);
        else if (kind === "unsure") unclear.add(line);
      }
      if (damaged.length > 0) unread.push({ file: name, code: "damaged line", lines: damaged });
    }
    matched += going.size;
    elsewhere += staying.size + unclear.size;
    unsure += unclear.size;
  }
  return {
    matched,
    elsewhere,
    unsure,
    ids,
    unread,
    erase: () => {
      const erased = eraseTurnRows(files, rows),
        failed = [...erased.failed];
      const orFailed = (work: () => void): void => {
        try {
          work();
        } catch (error) {
          failed.push({ file: standard, code: codeOf(error) });
        }
      };
      // A server can still have copies of those that went; no chat is given one, nor a turn that could not be taken out.
      orFailed(() => noteErasedTurns(standard, erased.ids));
      if (erased.failed.length > 0)
        orFailed(() =>
          forgetTurns(files, (turn) =>
            people.some(({ id, isTurn }) => id === ownField(turn, "userId") && isTurn(turn)),
          ),
        );
      return { ...erased, failed };
    },
  };
}

/** What a row has in words. */
function turnOf(row: TurnRow): Parameters<NamesTurn>[0] {
  const texts = (name: string): readonly string[] => {
    const value = ownField(row, name);
    return Array.isArray(value)
      ? value.filter((one): one is string => typeof one === "string")
      : [];
  };
  const goal = ownField(row, "goal");
  return {
    goal: typeof goal === "string" ? goal : "",
    lessons: texts("lessons"),
    toolsUsed: texts("toolsUsed"),
  };
}

function linesOf(file: string, unread: FailedFile[]): readonly string[] {
  try {
    return onFile<readonly string[]>(file, [], (fd) => readFileSync(fd, "utf8").split("\n"));
  } catch (error) {
    unread.push({ file, code: error instanceof FileError ? error.code : codeOf(error) });
    return [];
  }
}

function leftoversOf(file: string, unread: FailedFile[]): readonly string[] {
  try {
    return leftovers(file);
  } catch (error) {
    unread.push({ file: path.dirname(file), code: codeOf(error) });
    return [];
  }
}
