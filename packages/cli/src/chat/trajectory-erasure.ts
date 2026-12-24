/**
 * The local trajectories `omega memory erase` and `/delete` erase: the rows a chat wrote, which hold
 * the text of its turns. A user's rows are in a file of their own or, with `--memory-store` or a configured store path, in one
 * file several users share, and then only the rows that name the user go.
 */
import type { DurableRunRecord, DurableRunStore } from "@omega/core";
import {
  appendFileSync,
  closeSync,
  linkSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import path from "node:path";
import { renameSyncWithRetry, writeFileAtomicSync } from "@omega/core";
import { ownField } from "../own-fields.js";
import { loadChatConfig } from "./config.js";
import { storableSessionName } from "./session-name.js";
import {
  deletedTurnRecordsFile,
  noteTurnsLeft,
  sessionsWithTurnsLeft,
  type RowSession,
} from "./deleted-turn-records.js";
import { CHAT_SESSION_USER_METADATA_KEY, sessionUserMatches } from "./chat-user-id.js";
import { listLiveSessions } from "./live-sessions.js";
import { projectKeyOfRef, sessionIsOfProject } from "./session-project.js";
import {
  defaultTrajectDbStorePath,
  earlierTrajectoryUserId,
  notedTrajectoryServers,
  trajectoryServerAddress,
  trajectorySessionId,
  trajectoryUserId,
  trajectoryWorkspace,
} from "./trajectdb-bridge.js";

/** How many rows of a user there are, or were erased. */
export interface TrajectoryRows {
  readonly rows: number;
  /**
   * The rows an earlier release stored under the masked form of the user's id. Other users whose ids are masked share that name
   * and nothing in a row says whose it is, so these are not in `rows`, and an erase keeps them.
   */
  readonly masked: number;
}

/** The trajectories of one user: what is there now, and the erase, which reads the files again and names those it cannot change. */
export interface UserTrajectories extends TrajectoryRows {
  /** The files that cannot be read, when the caller goes on without them; the erase names them in `failed` too. */
  readonly unread?: readonly TrajectoryFileError[];
  erase(): TrajectoryRows & { readonly failed: readonly TrajectoryFileError[] };
}

/** A trajectory file that cannot be read or changed. `code` is the system's, such as `EISDIR`. */
export class TrajectoryFileError extends Error {
  constructor(
    readonly file: string,
    readonly code: string,
  ) {
    super(`a trajectory file cannot be read or changed (${code})`);
    this.name = "TrajectoryFileError";
  }
}

interface TrajectoryPlaces {
  /** The memory store, or each store of the erase. */
  readonly memoryStorePath: string | readonly string[];
  readonly workspaceRoot: string;
  readonly env: NodeJS.ProcessEnv;
}

/** The files several users may share: the default one, the one beside the memory store and the configured one. */
function sharedFiles({ memoryStorePath, workspaceRoot, env }: TrajectoryPlaces): string[] {
  let configured: string | undefined;
  try {
    configured = loadChatConfig(workspaceRoot, env).trajectdb?.storePath;
  } catch {
    /* a config that cannot be read names no file */
  }
  return [
    defaultTrajectDbStorePath(env),
    ...[memoryStorePath]
      .flat()
      .map((store) => path.join(path.dirname(path.resolve(store)), "trajectories.jsonl")),
    ...(configured !== undefined ? [configured] : []),
  ];
}

/** A saved chat session that is erased, as its record names it. */
export interface ErasedChatSession {
  readonly sessionId: string;
  readonly userId: string | undefined;
  /** What `sessionProjectRef` says of the record; undefined also when that name is masked. */
  readonly project?: string | undefined;
  /** Whether a row of this session's name that names no project may be another one's: of a session that stays, or of an open chat. */
  readonly shared?: boolean;
  /** Whether a session of the same project, name and user stays, or may: then no row of this session goes. */
  readonly held?: boolean;
}

/** A user name that looks like a key, as a row has it: the session store keeps such a name masked, so the two cannot be compared. */
const HASHED_USER = /^user-[0-9a-f]{24}$/u;

/**
 * How many trajectories there still are of these chat sessions. An erase by session or project leaves them, and counts them by
 * session and user, without those that name another project: an older row names none, so rows of another project's session with
 * the same id are counted too. So are the user's rows with a masked id, when a session that an earlier release saved with one is
 * erased, and those of any user whose name looks like a key, when the erased session has such a user.
 */
export function countSessionTrajectories(
  sessions: readonly ErasedChatSession[],
  places: TrajectoryPlaces,
): number {
  if (sessions.length === 0) return 0;
  const key = (...ids: readonly unknown[]): string =>
    ids
      .map((id) =>
        typeof id === "string" ? `=${id}` : id === undefined || id === null ? "-" : "?",
      )
      .join("\u0000");
  const users = [
    ...new Set(
      sessions.flatMap(({ userId }) => (userId === undefined ? [] : [trajectoryUserId(userId)])),
    ),
  ];
  const wanted = new Map<string, (string | undefined)[]>(),
    ofMaskedUser = new Map<string, (string | undefined)[]>();
  const add = (to: typeof wanted, name: string, project: string | undefined): void =>
    void to.set(name, [...(to.get(name) ?? []), project]);
  for (const { sessionId, userId, project } of sessions) {
    add(
      wanted,
      key(sessionId, userId === undefined ? undefined : trajectoryUserId(userId)),
      project,
    );
    if (userId !== undefined && isMaskedInStore(userId)) add(ofMaskedUser, sessionId, project);
  }
  const ofRenamed = new Set(
    sessions
      .filter(({ sessionId }) => STANDS_FOR_MASKED.test(sessionId))
      .map(({ userId }) => key(userId === undefined ? undefined : trajectoryUserId(userId))),
  );
  const files = distinct([
    ...sharedFiles(places),
    ...users.map((own) => defaultTrajectDbStorePath(places.env, own)),
    ...(ofMaskedUser.size > 0 ? userFiles(places.env) : []),
  ]);
  const isLeft: RowRule = (row) => {
    const name = row("sessionId"),
      user = row("userId");
    const mayBeOf = (projects: readonly (string | undefined)[] | undefined): boolean =>
      projects?.some((project) => rowProject(row, project) !== "other") === true;
    return (
      mayBeOf(wanted.get(key(name, user))) ||
      (typeof name === "string" &&
        typeof user === "string" &&
        HASHED_USER.test(user) &&
        mayBeOf(ofMaskedUser.get(name))) ||
      (typeof name === "string" && ofRenamed.has(key(user)) && isMaskedName(name))
    );
  };
  return files.reduce((sum, file) => sum + countRows(file, isLeft), 0);
}

/** Whether the session store masked this name of a user or a project. Which one it was is not known any more. */
export function isMaskedInStore(name: string): boolean {
  return name.includes("[redacted");
}

/** The own files of all users. */
function userFiles(env: NodeJS.ProcessEnv): string[] {
  const folder = path.dirname(defaultTrajectDbStorePath(env, "any"));
  try {
    return readdirSync(folder)
      .filter((name) => name.endsWith(".jsonl"))
      .map((name) => path.join(folder, name));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw new TrajectoryFileError(folder, (error as NodeJS.ErrnoException).code ?? "unknown");
  }
}

/** The trajectories of `userId`: in the user's own file, the shared default, the one beside the memory store and the configured one. */
export function findUserTrajectories(
  userId: string,
  places: TrajectoryPlaces,
  options: { readonly skipUnreadable?: boolean } = {},
): UserTrajectories {
  const { env } = places,
    own = trajectoryUserId(userId),
    earlier = earlierTrajectoryUserId(userId);
  const files = [
    defaultTrajectDbStorePath(env, own),
    defaultTrajectDbStorePath(env, earlier),
    ...sharedFiles(places),
  ];
  type Work = (file: string, goes: RowRule) => number;
  const rowsOf = (name: string, work: Work): number =>
    distinct(files).reduce((sum, file) => sum + work(file, (row) => row("userId") === name), 0);
  const maskedRows = (count: Work): number => (earlier === own ? 0 : rowsOf(earlier, count));
  const unread: TrajectoryFileError[] = [];
  const count: Work = (file, goes) =>
    options.skipUnreadable === true
      ? orNoted(unread, () => countRows(file, goes))
      : countRows(file, goes);
  return {
    rows: rowsOf(own, count),
    masked: maskedRows(count),
    unread,
    erase() {
      const failed: TrajectoryFileError[] = [];
      const orFailed =
        (work: Work): Work =>
        (file, goes) =>
          orNoted(failed, () => work(file, goes));
      const rows = rowsOf(own, orFailed(eraseRows)),
        masked = maskedRows(orFailed(countRows));
      return { rows, masked, failed };
    },
  };
}

/**
 * Erase the trajectories of deleted chat sessions, which hold the text of their turns: from `file`, where the chat records them,
 * and from the default files, which a chat with another store path may have copied rows from. These files hold the rows of every
 * project, and a session id is unique neither across projects nor across users, so only rows of the same project folder and the
 * same user (or of no user) go. A row whose session, user or folder name is masked or cut may be another session's: it stays
 * and is counted in `unclear`. A row that names the session and another folder stays too, and is counted in `elsewhere`: it is another
 * project's, or this one's from before its folder was moved. `stays` gets the name of each session that has, or may have, such rows.
 */
export function eraseSessionTrajectories(
  sessions: readonly RowSession[],
  options: {
    readonly file: string;
    readonly workspaceRoot: string;
    readonly userId: string | undefined;
    readonly env: NodeJS.ProcessEnv;
    readonly stays?: (name: string) => void;
    /** The project of the deleted sessions: rows that name another one stay, and are not counted. */
    readonly projectId?: string;
    /** Whether another session can have rows of this name in this folder too: those that name no project stay, and are counted in `unclear`. */
    readonly isShared?: (name: string) => boolean;
  },
): { readonly erased: number; readonly unclear: number; readonly elsewhere?: number } {
  const { file, workspaceRoot, userId, env, stays, projectId } = options,
    ids = new Set<unknown>(sessions.filter(({ own }) => own).map(({ name }) => name)),
    stored = new Set<unknown>(sessions.map(({ name }) => name)),
    shared = new Set<unknown>(
      sessions.map(({ name }) => name).filter((name) => options.isShared?.(name) === true),
    ),
    renamed = sessions.map(({ name }) => name).filter((name) => STANDS_FOR_MASKED.test(name)),
    workspace = trajectoryWorkspace(workspaceRoot),
    clearFolder = storedFolderIsClear(workspaceRoot, env),
    own = userId === undefined ? undefined : trajectoryUserId(userId),
    earlier = userId === undefined ? undefined : earlierTrajectoryUserId(userId);
  const files = [
    file,
    defaultTrajectDbStorePath(env),
    ...(own !== undefined ? [defaultTrajectDbStorePath(env, own)] : []),
    ...(earlier !== undefined ? [defaultTrajectDbStorePath(env, earlier)] : []),
  ];
  const goes: RowRule = (row) =>
    clearFolder &&
    ids.has(row("sessionId")) &&
    (rowProject(row, projectId) === "this" ||
      (rowProject(row, projectId) === "unsaid" && !shared.has(row("sessionId")))) &&
    row("workspace") === workspace &&
    row("userId") === own;
  /**
   * The deleted sessions a row may be of. An earlier release stored a name that looks like a key masked, in the session, in the
   * row or in the session alone.
   */
  const namesOf = (name: unknown): readonly string[] => [
    ...(typeof name === "string" && stored.has(name) ? [name] : []),
    ...(typeof name === "string" && renamed.length > 0 && isMaskedName(name) ? renamed : []),
  ];
  const mayBeOurs: RowRule = (row) =>
    namesOf(row("sessionId")).length > 0 &&
    rowProject(row, projectId) !== "other" &&
    row("workspace") === workspace &&
    (row("userId") === own || row("userId") === earlier);
  const sum = (work: (item: string) => number): number =>
    distinct(files).reduce((total, item) => total + work(item), 0);
  const erased = sum((item) => eraseRows(item, goes));
  const ofAnotherFolder: RowRule = (row) =>
    ids.has(row("sessionId")) && row("workspace") !== workspace && row("userId") === own;
  const noted =
    (rule: RowRule): RowRule =>
    (row) => {
      if (!rule(row)) return false;
      for (const name of namesOf(row("sessionId"))) stays?.(name);
      return true;
    };
  const unclear = sum((item) => countRows(item, noted(mayBeOurs))),
    elsewhere = sum((item) => countRows(item, noted(ofAnotherFolder)));
  return { erased, unclear, ...(elsewhere > 0 ? { elsewhere } : {}) };
}

/** Whether the session store keeps `name` masked, or did. */
function isMaskedName(name: string): boolean {
  return name.includes("[redacted") || storableSessionName(name) !== name;
}

/** What a session whose name looks like a key goes by: the hash of the name, or the id of a record that was saved with it masked. */
const STANDS_FOR_MASKED = /^(?:session-[0-9a-f]{32}$|durable_run_)/u;

/** A session by the name its rows have: masked when it looks like a key, cut when it is very long. */
export function rowSession(sessionId: string): RowSession {
  const name = trajectorySessionId(sessionId);
  return { name, own: name === sessionId };
}

/**
 * Whether the name a row stores for `workspaceRoot` stands for that folder alone. It does when the folder is stored as it is, or
 * when only the user's own home folder in it became `~`. A folder in another home becomes `~` too, and one that looks like a key
 * or is very long is masked or cut: other folders can share such a name.
 */
function storedFolderIsClear(workspaceRoot: string, env: NodeJS.ProcessEnv): boolean {
  const stored = trajectoryWorkspace(workspaceRoot);
  if (stored === workspaceRoot) return true;
  const homes = [env.HOME, env.USERPROFILE, homedir()].flatMap((home) =>
    home === undefined || home === "" ? [] : [path.resolve(home), realFolder(home)],
  );
  return homes.some((home) => {
    const shown = trajectoryWorkspace(home);
    return (
      !shown.includes("[redacted") &&
      (workspaceRoot === home || workspaceRoot.startsWith(`${home}${path.sep}`)) &&
      stored === `${shown}${workspaceRoot.slice(home.length)}`
    );
  });
}

function realFolder(folder: string): string {
  try {
    return realpathSync(folder);
  } catch {
    return path.resolve(folder); // a home folder that is not there
  }
}

/** What `/delete` says about the records of the past turns: how many are gone, how many may be this session's, or why they are still there. */
export interface TurnRecordErasure {
  readonly turnRecordsErased: number;
  readonly turnRecordsUnclear?: number;
  /** Rows that name a deleted session and another folder. */
  readonly turnRecordsElsewhere?: number;
  /** Rows an earlier delete left that name a session another running chat has open now. */
  readonly turnRecordsOpen?: number;
  readonly turnRecordsKept?: string;
}

/**
 * The names of the sessions of `userId` that other projects have saved, and of the chats other processes have open in this folder.
 * Two projects of one folder can each have a session of the same name, and a row of an earlier release names no project. An open chat may have no saved
 * record yet, and the list of open chats names no project and no user. Undefined when the saved sessions or that list cannot be read. A saved
 * session that is gone is not known here: deleted, pruned, or damaged, which the store moves to a `.corrupt-` file and does not
 * list. Its rows go with those of a deleted session of the same name. Of a chat with a `--session-store` of its own, and of one
 * started with `-p` or `--json`, which is not in the list of open chats, only a record in this store is known.
 */
export async function otherSessionNames(options: {
  readonly store: Pick<DurableRunStore, "list">;
  readonly projectId: string;
  readonly userId: string | undefined;
  readonly workspaceRoot: string;
  readonly env: NodeJS.ProcessEnv;
}): Promise<ReadonlySet<string> | undefined> {
  const { store, projectId, userId, env } = options;
  const textOf = (record: DurableRunRecord, key: string): string | undefined => {
    const value = ownField(record.metadata ?? {}, key);
    return typeof value === "string" ? value : undefined;
  };
  // The store masks a user name that looks like a key: such a session can be of any user.
  const mayBeOfUser = (name: string | undefined): boolean =>
    sessionUserMatches(name, userId) || name?.includes("[redacted") === true;
  try {
    const open = openSessionNames(options.workspaceRoot, env);
    if (open.unread !== undefined) return undefined;
    const saved = (await store.list()).filter(
      (record) =>
        !sessionIsOfProject(record, projectId) &&
        mayBeOfUser(textOf(record, CHAT_SESSION_USER_METADATA_KEY)),
    );
    return new Set([
      ...saved.flatMap((record) => textOf(record, "chatSessionId") ?? []),
      ...open.names,
    ]);
  } catch {
    return undefined;
  }
}

/** The list of open chats, or an entry of it, that cannot be read. */
export interface UnreadOpenChats {
  readonly file: string;
  readonly code: string;
}

/**
 * The names of the chats other processes have open in this folder. The list of open chats names no project and no user. With `unread`
 * the list is not whole, and a chat of any name may be open.
 */
export function openSessionNames(
  workspaceRoot: string,
  env: NodeJS.ProcessEnv,
): { readonly names: string[]; readonly unread?: UnreadOpenChats } {
  const folder = realFolder(workspaceRoot);
  let unread: UnreadOpenChats | undefined;
  const names = listLiveSessions({
    env,
    prune: false,
    // What this process itself has open its caller knows.
    onUnread: (file, code) => {
      if (path.basename(file) !== `${process.pid}.json`) unread ??= { file, code };
    },
  })
    .filter((open) => open.pid !== process.pid && realFolder(open.workspace) === folder)
    .map((open) => open.sessionId);
  return { names, ...(unread !== undefined ? { unread } : {}) };
}

/**
 * {@link eraseSessionTrajectories} for `/delete`, which empties the transcript also when a file of the records cannot be read or
 * changed. The sessions that keep records are noted, and with `all` those an earlier delete noted are looked for again. One that
 * is in `openSessions` is not: a chat that is open under the name has rows of its own by now. Its rows are counted and its note stays.
 */
export function eraseTurnRecords(
  sessionIds: readonly string[],
  options: {
    readonly file: string;
    readonly workspaceRoot: string;
    readonly userId: string | undefined;
    readonly projectId: string;
    readonly env: NodeJS.ProcessEnv;
    readonly all?: boolean;
    /** The sessions other running chats have open. */
    readonly openSessions?: ReadonlySet<string>;
    /** {@link otherSessionNames}: the rows of a session whose name is among them can be of either, so they stay, counted as unclear. */
    readonly otherSessions: ReadonlySet<string> | undefined;
  },
): TurnRecordErasure {
  const { workspaceRoot, userId, env } = options,
    notes = deletedTurnRecordsFile(workspaceRoot, env),
    user = userId === undefined ? undefined : trajectoryUserId(userId),
    owner = { userId: user, projectId: options.projectId },
    deleted = sessionIds.map(rowSession),
    noted = options.all === true ? sessionsWithTurnsLeft(notes, owner) : [],
    openNames = new Set([...(options.openSessions ?? [])].map((id) => rowSession(id).name)),
    isOpen = ({ name }: RowSession): boolean =>
      openNames.has(name) && !deleted.some((session) => session.name === name),
    sessions = [...deleted, ...noted.filter((session) => !isOpen(session))],
    otherNames =
      options.otherSessions && new Set([...options.otherSessions].map((id) => rowSession(id).name)),
    isShared = (name: string): boolean => otherNames === undefined || otherNames.has(name),
    left = new Set<string>();
  try {
    const {
      erased,
      unclear,
      elsewhere = 0,
    } = eraseSessionTrajectories(sessions, {
      ...options,
      stays: (name) => left.add(name),
      isShared,
    });
    noteTurnsLeft(notes, owner, sessions, left);
    const open = countRowsOf(noted.filter(isOpen), user, [
      options.file,
      defaultTrajectDbStorePath(env),
      ...(user !== undefined ? [defaultTrajectDbStorePath(env, user)] : []),
    ]);
    return {
      turnRecordsErased: erased,
      ...(unclear > 0 ? { turnRecordsUnclear: unclear } : {}),
      ...(elsewhere > 0 ? { turnRecordsElsewhere: elsewhere } : {}),
      ...(open > 0 ? { turnRecordsOpen: open } : {}),
    };
  } catch (error) {
    if (!(error instanceof TrajectoryFileError)) throw error;
    noteTurnsLeft(notes, owner, sessions, new Set(sessions.map(({ name }) => name)));
    return { turnRecordsErased: 0, turnRecordsKept: error.code };
  }
}

/** How many rows of `files` name one of `sessions` and the user, in any folder. */
function countRowsOf(
  sessions: readonly RowSession[],
  user: string | undefined,
  files: readonly string[],
): number {
  if (sessions.length === 0) return 0;
  const names = new Set<unknown>(sessions.map(({ name }) => name));
  return distinct(files).reduce(
    (sum, file) =>
      sum + countRows(file, (row) => names.has(row("sessionId")) && row("userId") === user),
    0,
  );
}

/** Whether a row goes, by its fields; a line that is no JSON object has none. */
type Row = (key: "sessionId" | "userId" | "workspace" | "projectKey") => unknown;
type RowRule = (row: Row) => boolean;

/**
 * Whose a row is, by the hash of the project it names. `project` is the id of a project, or what names it in a saved session
 * (`sessionProjectRef`). "unsaid" for a row of a release that did not write the hash, and when `project` is not known. Folders of
 * the same name share a project id, so the folder, the session and the user of the row have to be compared too.
 */
export function rowProject(row: Row, project: string | undefined): "this" | "other" | "unsaid" {
  const key = row("projectKey");
  if (project === undefined || typeof key !== "string" || !/^project-key:[0-9a-f]{64}$/u.test(key))
    return "unsaid";
  return key === projectKeyOfRef(project) ? "this" : "other";
}

/** The files themselves, each once. A chat writes through a symbolic link, so an erase must reach the file behind it. */
function distinct(files: readonly string[]): string[] {
  return [...new Set(files.map((file) => behindLink(path.resolve(file))))];
}

function behindLink(file: string): string {
  try {
    return lstatSync(file).isSymbolicLink() ? realpathSync(file) : file;
  } catch {
    return file; // a missing file, or a link to nothing: opening it says so
  }
}

function lineGoes(line: string, goes: RowRule): boolean {
  let row: unknown;
  try {
    row = JSON.parse(line);
  } catch {
    return false;
  }
  return (
    row !== null &&
    typeof row === "object" &&
    goes((key) => ownField(row as Partial<Record<Parameters<Row>[0], unknown>>, key))
  );
}

/** The lines of `bytes` that stay, and how many go. */
function sift(
  bytes: Buffer,
  goes: RowRule,
): { readonly gone: number; readonly kept: readonly string[] } {
  const lines = bytes
      .toString("utf8")
      .split("\n")
      .filter((line) => line.trim().length > 0),
    kept = lines.filter((line) => !lineGoes(line, goes));
  return { gone: lines.length - kept.length, kept };
}

/** Run `work` on the open file; a missing one has no rows. */
function onFile(file: string, work: (fd: number) => number): number {
  let fd: number | undefined;
  try {
    fd = openSync(file, "r");
    return work(fd);
  } catch (error) {
    if (error instanceof TrajectoryFileError) throw error;
    const code: unknown =
      error instanceof Error ? ownField(error as NodeJS.ErrnoException, "code") : undefined;
    if (fd === undefined && code === "ENOENT") return 0;
    throw typeof code === "string" ? new TrajectoryFileError(file, code) : error;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** How long a chat that opened the file before it was replaced gets to finish its one short write. */
const SETTLE_MS = 20;

function countRows(file: string, goes: RowRule): number {
  return onFile(file, (fd) => sift(readFileSync(fd), goes).gone);
}

/**
 * `text` takes the place of what is in `file`, which the caller holds open. Windows refuses to rename another file over an open
 * one, but lets the open one be moved: there it goes aside, the new text gets its name, and it is removed. The new text is
 * written before anything moves, and never replaces a file that another chat has made meanwhile: that chat's rows stay in it.
 * From the move on, an error names the file aside, which still has every row.
 */
export function replaceOpenFile(file: string, text: string, platform = process.platform): void {
  if (platform !== "win32") return writeFileAtomicSync(file, text);
  const old = `${file}.${randomUUID()}.old`,
    next = `${old}.new`;
  // Node tries a removal again only with `recursive`.
  const remove = (name: string): void =>
    rmSync(name, { force: true, recursive: true, maxRetries: 5, retryDelay: 50 });
  writeFileAtomicSync(next, text);
  try {
    renameSyncWithRetry(file, old);
  } catch (error) {
    remove(next);
    throw error;
  }
  try {
    try {
      linkSync(next, file); // refuses a name that is taken
    } catch {
      appendFileSync(file, text, { encoding: "utf8", mode: 0o600 });
    }
    remove(next);
    remove(old);
  } catch (error) {
    throw new TrajectoryFileError(old, (error as NodeJS.ErrnoException).code ?? "unknown");
  }
}

/**
 * Erase the rows of `file` that go; a file with no other row is removed. Other chats append to the file without a lock, so the
 * file is read here, directly before it is replaced, and what a chat appended to the replaced file in between, which the open
 * descriptor still reads, is moved to the new one. Returns how many rows are gone.
 */
function eraseRows(file: string, goes: RowRule): number {
  return onFile(file, (fd) => {
    const read = readFileSync(fd);
    if (sift(read, goes).gone === 0) return 0;
    const whole = read.lastIndexOf(0x0a) + 1,
      first = sift(read.subarray(0, whole), goes);
    if (first.kept.length === 0) rmSync(file, { force: true });
    else replaceOpenFile(file, `${first.kept.join("\n")}\n`);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, SETTLE_MS);
    const rest = sift(Buffer.concat([read.subarray(whole), readFileSync(fd)]), goes);
    if (rest.kept.length > 0)
      appendFileSync(file, `${rest.kept.join("\n")}\n`, { encoding: "utf8", mode: 0o600 });
    return first.gone + rest.gone;
  });
}

/** The rows `work` counts or erases, or 0 with the file noted in `failed` when it cannot be read or changed. */
function orNoted(failed: TrajectoryFileError[], work: () => number): number {
  try {
    return work();
  } catch (error) {
    if (!(error instanceof TrajectoryFileError)) throw error;
    if (!failed.some((known) => known.file === error.file)) failed.push(error);
    return 0;
  }
}

/**
 * The trajectories of saved chat sessions that `omega memory erase` erases by project or by session id. The files hold the rows of
 * every project, and a session id is not unique, so only rows of `folder`, where these sessions were saved, go, with the same
 * session and the same user (or no user). A row that names a project has to name the project of the session. One that names none
 * stays when the session is `shared`, and none goes when it is `held`. {@link countSessionTrajectories} counts what stays.
 */
export function findFolderTrajectories(
  sessions: readonly ErasedChatSession[],
  folder: string,
  places: TrajectoryPlaces,
): UserTrajectories {
  const users = new Set(
      sessions.flatMap(({ userId }) => (userId === undefined ? [] : [trajectoryUserId(userId)])),
    ),
    wanted = new Map<string, ErasedChatSession[]>(),
    folders = new Set<unknown>(
      [path.resolve(folder), realFolder(folder)]
        .filter((name) => storedFolderIsClear(name, places.env))
        .map(trajectoryWorkspace),
    ),
    files = distinct([
      ...sharedFiles(places),
      ...[...users].map((own) => defaultTrajectDbStorePath(places.env, own)),
    ]);
  for (const session of sessions) {
    const { sessionId, userId } = session;
    if (trajectorySessionId(sessionId) !== sessionId) continue;
    const name = JSON.stringify([
      sessionId,
      userId === undefined ? null : trajectoryUserId(userId),
    ]);
    wanted.set(name, [...(wanted.get(name) ?? []), session]);
  }
  const goes: RowRule = (row) =>
    folders.has(row("workspace")) &&
    (wanted.get(JSON.stringify([row("sessionId"), row("userId") ?? null])) ?? []).some(
      ({ project, shared, held }) => {
        const whose = rowProject(row, project);
        // The session's project is not known and the row names one: it may be another session's, so it stays and is counted.
        const isUnclear = project === undefined && typeof row("projectKey") === "string";
        return (
          held !== true &&
          (whose === "this" || (whose === "unsaid" && shared !== true && !isUnclear))
        );
      },
    );
  const sum = (work: (file: string) => number): number =>
    files.reduce((total, file) => total + work(file), 0);
  const unread: TrajectoryFileError[] = [];
  return {
    rows: sum((file) => orNoted(unread, () => countRows(file, goes))),
    masked: 0,
    unread,
    erase() {
      const failed: TrajectoryFileError[] = [];
      return {
        rows: sum((file) => orNoted(failed, () => eraseRows(file, goes))),
        masked: 0,
        failed,
      };
    },
  };
}

/** The TrajectDB servers that have, or may have, copies of these rows: the ones a chat noted when it sent one, and the one that is set. */
export function trajectoryServers(places: TrajectoryPlaces): string[] {
  let configured: string | undefined;
  try {
    const { trajectdb } = loadChatConfig(places.workspaceRoot, places.env);
    configured = trajectdb === undefined ? undefined : ownField(trajectdb, "url");
  } catch {
    /* a config that cannot be read names no server */
  }
  const files = sharedFiles(places),
    set = trajectoryServerAddress(
      places.env["OMEGA_TRAJECTDB_URL"] ?? places.env["TRAJECTDB_URL"] ?? configured,
    );
  const directories = new Set([
    ...files.map((file) => path.dirname(file)),
    path.dirname(defaultTrajectDbStorePath(places.env, "user")),
  ]);
  return [
    ...new Set([
      ...[...directories].flatMap(notedTrajectoryServers),
      ...(set !== undefined ? [set] : []),
    ]),
  ];
}
