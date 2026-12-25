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
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import path from "node:path";
import { renameSyncWithRetry, writeFileAtomicSync } from "@omega/core";
import { ownField } from "../own-fields.js";
import { loadChatConfig } from "./config.js";
import { saidIn, type DamagedLines, type Said } from "./damaged-lines.js";
import { chatKey, markedChat } from "./deleted-chat-turns.js";
import { storableSessionName } from "./session-name.js";
import {
  deletedTurnRecordsFile,
  isMaskedUserKey,
  leftSession,
  noteTurnsLeft,
  sessionsWithTurnsLeft,
  userKey,
  type LeftSession,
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

/** A damaged line that stays in a file of past turns. `mayBeErased`: what can be read in it names what was erased. */
interface DamagedLine {
  readonly line: string;
  readonly mayBeErased: boolean;
}

/**
 * A trajectory file that cannot be read or changed. `code` is the system's, such as `EISDIR`. With `damaged` the file was erased
 * from, and these lines stay in it.
 */
export class TrajectoryFileError extends Error {
  constructor(
    readonly file: string,
    readonly code: string,
    readonly damaged?: readonly DamagedLine[],
  ) {
    super(`a trajectory file cannot be read or changed (${code})`);
    this.name = "TrajectoryFileError";
  }
}

/** A file of past turns that an erase could not change or, with `lines`, one with damaged lines that it did erase from. */
export interface TurnFileLeft extends DamagedLines {
  readonly code: string;
}

/** Whether the file may still hold a record of what was erased. A line that names nothing of it does not count: every erase would fail for it. */
export function mayHoldErased({ lines, mayBeErased }: TurnFileLeft): boolean {
  return lines === undefined || mayBeErased !== undefined;
}

/**
 * The files of `failed`, each once. The numbers of the damaged lines are read here, after the whole erase: each pass over a file
 * moves its lines.
 */
export function turnFilesLeft(failed: readonly TrajectoryFileError[]): readonly TurnFileLeft[] {
  const left = new Map<string, TurnFileLeft>(),
    damagedIn = new Map<string, Map<string, boolean>>();
  for (const { file, code, damaged } of failed) {
    if (damaged === undefined && !left.has(file)) left.set(file, { file, code });
    const known = damagedIn.get(file) ?? new Map<string, boolean>();
    for (const { line, mayBeErased } of damaged ?? [])
      known.set(line, mayBeErased || known.get(line) === true);
    if (known.size > 0) damagedIn.set(file, known);
  }
  for (const [file, known] of damagedIn) {
    if (left.has(file)) continue;
    const lines: number[] = [],
      mayBeErased: number[] = [],
      unread: TrajectoryFileError[] = [];
    orNoted(unread, () => {
      const now = onFile<readonly string[]>(file, [], (fd) => readFileSync(fd, "utf8").split("\n"));
      for (const [index, line] of now.entries()) {
        const isErased = known.get(line);
        if (isErased !== undefined) lines.push(index + 1);
        if (isErased === true) mayBeErased.push(index + 1);
      }
      return lines.length;
    });
    for (const { code } of unread) left.set(file, { file, code });
    if (lines.length > 0)
      left.set(file, {
        file,
        code: DAMAGED_LINE,
        lines,
        ...(mayBeErased.length > 0 ? { mayBeErased } : {}),
      });
  }
  return [...left.values()];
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
  /** The note of a session that an earlier erase removed: a chat of that name that is open now is another one. */
  readonly note?: LeftSession;
}

/** A user name that looks like a key, as a row has it: the session store keeps such a name masked, so the two cannot be compared. */
const HASHED_USER = /^user-[0-9a-f]{24}$/u;

/**
 * How many trajectories there still are of these chat sessions. An erase by session or project leaves them, and counts them by
 * session and user, without those that name another project: an older row names none, so rows of another project's session with
 * the same id are counted too, and those of a session whose long name rows cut alike. So are the user's rows with a masked id,
 * when a session that an earlier release saved with one is erased, and those of any user whose name looks like a key, when the
 * erased session has such a user. With `ofAnyProject` the rows of other projects count too, but not for a session with a `note`.
 * `stays` gets each session that has, or may have, such rows.
 */
export function countSessionTrajectories(
  sessions: readonly ErasedChatSession[],
  places: TrajectoryPlaces,
  options: {
    readonly ofAnyProject?: boolean;
    readonly stays?: (session: ErasedChatSession) => void;
    /** Gets each file with such rows. */
    readonly inFile?: (file: string) => void;
  } = {},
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
  const wanted = new Map<string, ErasedChatSession[]>(),
    ofMaskedUser = new Map<string, ErasedChatSession[]>(),
    ofRenamed = new Map<string, ErasedChatSession[]>();
  const add = (to: typeof wanted, name: string, session: ErasedChatSession): void =>
    void to.set(name, [...(to.get(name) ?? []), session]);
  for (const session of sessions) {
    const { userId } = session,
      { name } = rowSession(session.sessionId),
      user = userId === undefined ? undefined : trajectoryUserId(userId);
    add(wanted, key(name, user), session);
    if (userId !== undefined && isMaskedInStore(userId)) add(ofMaskedUser, name, session);
    if (STANDS_FOR_MASKED.test(name)) add(ofRenamed, key(user), session);
  }
  const files = distinct([
    ...sharedFiles(places),
    ...users.map((own) => defaultTrajectDbStorePath(places.env, own)),
    ...(ofMaskedUser.size > 0 ? userFiles(places.env) : []),
  ]);
  const isLeft: RowRule = (row) => {
    const name = row("sessionId"),
      user = row("userId");
    const mayBeOf = (of: readonly ErasedChatSession[] = []): boolean => {
      const own = of.filter(({ project }) => rowProject(row, project) !== "other");
      own.forEach((session) => options.stays?.(session));
      return (
        own.length > 0 ||
        (options.ofAnyProject === true && of.some(({ note }) => note === undefined))
      );
    };
    if (mayBeOf(wanted.get(key(name, user)))) return true;
    if (typeof name !== "string") return false;
    if (typeof user === "string" && HASHED_USER.test(user) && mayBeOf(ofMaskedUser.get(name)))
      return true;
    const renamed = isMaskedName(name) ? (ofRenamed.get(key(user)) ?? []) : [];
    renamed.forEach((session) => options.stays?.(session));
    return renamed.length > 0;
  };
  return files.reduce((sum, file) => {
    const count = countRows(file, isLeft);
    if (count > 0) options.inFile?.(file.name);
    return sum + count;
  }, 0);
}

/** Whether the session store masked this name of a user or a project. Which one it was is not known any more. */
export function isMaskedInStore(name: string): boolean {
  return name.includes("[redacted");
}

/** The note of a saved session whose rows stay, or the one it was found by. */
export function noteOf({ sessionId, userId, project, note }: ErasedChatSession): LeftSession {
  const user = userId === undefined ? undefined : trajectoryUserId(userId);
  return note ?? leftSession(rowSession(sessionId), { userId: user, projectId: project });
}

/**
 * The sessions of `notes` that rows still name, whatever the folder. A note has a hash of the user, and only the rows say the name.
 * One that no rows are found of is left out. Where the note does not tell that a row is the session's own, the session is `held`: its
 * rows are counted only. `unread` are the files that cannot be read: any of the sessions may have rows there.
 */
export function findNotedSessions(
  notes: readonly LeftSession[],
  places: TrajectoryPlaces,
): { readonly sessions: readonly ErasedChatSession[]; readonly unread: TrajectoryFileError[] } {
  const unread: TrajectoryFileError[] = [],
    found = new Map<string, ErasedChatSession>(),
    named = new Map<string, LeftSession[]>(),
    renamed = notes.filter(({ name }) => STANDS_FOR_MASKED.test(name));
  if (notes.length === 0) return { sessions: [], unread };
  for (const note of notes) named.set(note.name, [...(named.get(note.name) ?? []), note]);
  const isOfUser = ({ user }: LeftSession, id: string | undefined): boolean =>
    isMaskedUserKey(user) ? id !== undefined && HASHED_USER.test(id) : user === userKey(id);
  const look: RowRule = (row) => {
    const name = row("sessionId"),
      id = row("userId");
    if (typeof name !== "string") return false;
    const user = typeof id === "string" ? id : undefined;
    for (const note of [...(named.get(name) ?? []), ...(isMaskedName(name) ? renamed : [])]) {
      if (rowProject(row, note.project) === "other" || !isOfUser(note, user)) continue;
      const isMasked = isMaskedUserKey(note.user);
      found.set(JSON.stringify([note.name, note.user, note.project ?? null]), {
        sessionId: note.name,
        userId: isMasked ? note.user : user,
        project: note.project,
        note,
        ...(!note.own || isMasked || note.project === undefined ? { held: true } : {}),
      });
    }
    return false;
  };
  const files = [...sharedFiles(places)];
  orNoted(unread, () => files.push(...userFiles(places.env)));
  for (const file of distinct(files)) orNoted(unread, () => countRows(file, look));
  return { sessions: [...found.values()], unread };
}

/** The own files of all users. */
function userFiles(env: NodeJS.ProcessEnv): string[] {
  const folder = path.dirname(defaultTrajectDbStorePath(env, "any"));
  try {
    return readdirSync(folder)
      .map((name) => name.replace(LEFTOVER, "")) // the file itself may be gone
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
  type Work = (file: RowFile, goes: RowRule) => number;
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
      const rows = rowsOf(own, (file, goes) =>
          eraseNoted(failed, file, goes, (said) => said("userId", new Set([own])) === true),
        ),
        masked = maskedRows((file, goes) => orNoted(failed, () => countRows(file, goes)));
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
 * `failed` are the files that cannot be read or changed: the rest is erased all the same.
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
): {
  readonly erased: number;
  readonly unclear: number;
  readonly elsewhere?: number;
  readonly failed?: readonly TrajectoryFileError[];
} {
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
  const failed: TrajectoryFileError[] = [];
  const sum = (work: (item: RowFile) => number): number =>
    distinct(files).reduce((total, item) => total + orNoted(failed, () => work(item)), 0);
  const mayGo: DamagedRule = (said) =>
    said("sessionId", stored) === true &&
    said("workspace", new Set([workspace])) !== false &&
    said("userId", new Set([own])) !== false;
  const erased = sum((item) => eraseNoted(failed, item, goes, mayGo));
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
  return {
    erased,
    unclear,
    ...(elsewhere > 0 ? { elsewhere } : {}),
    ...(failed.length > 0 ? { failed } : {}),
  };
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
  /** The system's code when a file with such rows cannot be read or changed, and those files. */
  readonly turnRecordsKept?: string;
  readonly turnRecordsKeptIn?: readonly string[];
  /** The files with damaged lines that the delete did erase from. */
  readonly turnRecordsDamaged?: readonly TurnFileLeft[];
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
    note = (session: RowSession): LeftSession => leftSession(session, owner),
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
  const damagedOf = (files: readonly TurnFileLeft[]): Partial<TurnRecordErasure> => {
    const damaged = files.filter(({ lines }) => lines !== undefined);
    return damaged.length > 0 ? { turnRecordsDamaged: damaged } : {};
  };
  const kept = (files: readonly TurnFileLeft[], erased = 0): TurnRecordErasure => {
    noteTurnsLeft(notes, sessions.map(note), sessions.map(note));
    // A file that could not be changed says more than one with a damaged line, which was erased from.
    const refused = files.filter(({ lines }) => lines === undefined),
      named = refused.length > 0 ? refused : files.filter(mayHoldErased);
    return {
      turnRecordsErased: erased,
      turnRecordsKept: named[0]?.code ?? "unknown",
      turnRecordsKeptIn: named.map(({ file }) => file),
      ...damagedOf(files),
    };
  };
  try {
    const {
      erased,
      unclear,
      elsewhere = 0,
      failed,
    } = eraseSessionTrajectories(sessions, {
      ...options,
      stays: (name) => left.add(name),
      isShared,
    });
    const files = turnFilesLeft(failed ?? []);
    if (files.some(mayHoldErased)) return kept(files, erased);
    const looked = sessions.map(note);
    noteTurnsLeft(
      notes,
      looked,
      looked.filter(({ name }) => left.has(name)),
    );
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
      ...damagedOf(files),
    };
  } catch (error) {
    if (!(error instanceof TrajectoryFileError)) throw error;
    return kept(turnFilesLeft([error]));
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
/** Whether a damaged line can be a row that goes: what can be read in it names the user or the chat, and nothing in it says another. */
type DamagedRule = (said: Said) => boolean;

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

/** A file with rows, for one pass over the files. */
interface RowFile {
  readonly name: string;
  /** For a leftover: the file it was left beside. */
  readonly leftOf?: string;
  /** The rows of the file and its leftovers that this pass has counted: a leftover has most of them a second time. */
  readonly counted: Set<string>;
  /** Set by an erase: the damaged lines that it left in the file. */
  damaged?: readonly string[];
}

/** The end of the names {@link replaceOpenFile} gives the old file and the new text while it works. */
const LEFTOVER =
  /\.[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.old(?:\.new)?$/u;

/**
 * The files themselves, each once, and after each the leftovers beside it: a replacement that was stopped halfway, or could not
 * remove the old file, leaves rows there. A chat writes through a symbolic link, so an erase must reach the file behind it; a link
 * or a folder with the name of a leftover is none. A folder that cannot be listed is there as a file: opening it fails, so it is named.
 */
function distinct(files: readonly string[]): RowFile[] {
  const listed = new Map<string, ReadonlyMap<string, readonly string[]>>();
  return [...new Set(files.map((file) => behindLink(path.resolve(file))))].flatMap((name) => {
    const folder = path.dirname(name),
      file: RowFile = { name, counted: new Set() },
      known = listed.get(folder);
    try {
      const left = known ?? leftovers(folder);
      listed.set(folder, left);
      const beside = left.get(path.basename(name)) ?? [];
      return [
        file,
        ...beside.map((item) => ({ ...file, name: path.join(folder, item), leftOf: name })),
      ];
    } catch {
      listed.set(folder, new Map());
      return [file, { name: folder, counted: file.counted }];
    }
  });
}

/** The names of the leftovers in `folder`, by the name of the file they were left beside. */
function leftovers(folder: string): ReadonlyMap<string, readonly string[]> {
  const found = new Map<string, string[]>();
  try {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      const of = entry.name.replace(LEFTOVER, "");
      if (of !== entry.name && entry.isFile())
        found.set(of, [...(found.get(of) ?? []), entry.name]);
    }
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
  }
  return found;
}

function behindLink(file: string): string {
  try {
    if (!lstatSync(file).isSymbolicLink()) return file;
  } catch {
    return file; // a missing file: opening it says so
  }
  try {
    return realpathSync(file);
  } catch (error) {
    // The file behind the link is gone. Its leftovers are beside where it was, not beside the link.
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return file;
    return behindLink(path.resolve(realFolder(path.dirname(file)), readlinkSync(file)));
  }
}

/** What a line holds; undefined when it is damaged. */
function rowOf(line: string): { readonly value: unknown } | undefined {
  try {
    return { value: JSON.parse(line) };
  } catch {
    return undefined;
  }
}

function rowGoes(row: unknown, goes: RowRule): boolean {
  return (
    row !== null &&
    typeof row === "object" &&
    goes((key) => ownField(row as Partial<Record<Parameters<Row>[0], unknown>>, key))
  );
}

function linesOf(bytes: Buffer): string[] {
  return bytes
    .toString("utf8")
    .split("\n")
    .filter((line) => line.trim().length > 0);
}

/** The lines that go, and those that stay. */
interface Sifted {
  readonly gone: readonly string[];
  readonly kept: readonly string[];
  /** Those that stay because they are damaged: one can hold the text of a turn that goes. */
  readonly damaged: readonly string[];
}

function sift(bytes: Buffer, goes: RowRule): Sifted {
  const gone: string[] = [],
    kept: string[] = [],
    damaged: string[] = [];
  for (const line of linesOf(bytes)) {
    const row = rowOf(line);
    if (row === undefined) damaged.push(line);
    (row !== undefined && rowGoes(row.value, goes) ? gone : kept).push(line);
  }
  return { gone, kept, damaged };
}

/**
 * `kept` without the lines that mark an erased chat as deleted (deleted-chat-turns.ts): they name the chat, its folder and its user.
 * One stays while a turn of that chat does: without the line, a new chat would recall the turn.
 */
function withoutMarks(kept: readonly string[], goes: RowRule): readonly string[] {
  const marks = new Map<string, string | undefined>(),
    turns = new Set<string | undefined>();
  for (const line of kept) {
    const row = rowOf(line)?.value,
      chat = markedChat(row);
    if (chat === undefined) turns.add(chatKey(row));
    else if (rowGoes(chat, goes)) marks.set(line, chatKey(chat));
  }
  return marks.size === 0
    ? kept
    : kept.filter((line) => !marks.has(line) || turns.has(marks.get(line)));
}

/** The `code` of a file that was erased from and has a line that is damaged. */
export const DAMAGED_LINE = "damaged line";

/** How many of `lines` this pass has not counted in the file or in another leftover of it. */
function countOnce({ counted }: RowFile, lines: readonly string[]): number {
  const fresh = lines.filter((line) => !counted.has(line));
  for (const line of fresh) counted.add(line);
  return fresh.length;
}

/** What `work` finds in the open file; `none` for a missing one. */
function onFile<T>(file: string, none: T, work: (fd: number) => T): T {
  let fd: number | undefined;
  try {
    // A project can bring a link here to a pipe or a device, and reading one of these may never end.
    const stats = statSync(file, { throwIfNoEntry: false });
    if (stats !== undefined && !stats.isFile() && !stats.isDirectory())
      throw new TrajectoryFileError(file, "not a file");
    fd = openSync(file, "r");
    return work(fd);
  } catch (error) {
    if (error instanceof TrajectoryFileError) throw error;
    const code: unknown =
      error instanceof Error ? ownField(error as NodeJS.ErrnoException, "code") : undefined;
    if (fd === undefined && code === "ENOENT") return none;
    throw typeof code === "string" ? new TrajectoryFileError(file, code) : error;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** How long a chat that opened the file before it was replaced gets to finish its one short write. */
const SETTLE_MS = 20;

function countRows(file: RowFile, goes: RowRule): number {
  return countOnce(
    file,
    onFile(file.name, [], (fd) => sift(readFileSync(fd), goes).gone),
  );
}

/** Remove a file that another program may have open: Node tries again only with `recursive`. */
function removeFile(file: string): void {
  rmSync(file, { force: true, recursive: true, maxRetries: 5, retryDelay: 50 });
}

/**
 * `text` takes the place of what is in `file`, which the caller holds open. Windows refuses to rename another file over an open
 * one, but lets the open one be moved: there it goes aside, the new text gets its name, and it is removed. The new text is
 * written before anything moves, and never replaces a file that another chat has made meanwhile: that chat's rows stay in it.
 * From the move on, an error names the file aside, which still has every row. What a stop on the way leaves is a {@link LEFTOVER}.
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
    throw new TrajectoryFileError(old, (error as NodeJS.ErrnoException).code ?? "unknown");
  }
}

/**
 * Erase the rows of `file` that go; a file with no other row is removed. Other chats append to the file without a lock, so the
 * file is read here, directly before it is replaced, and what a chat appended to the replaced file in between, which the open
 * descriptor still reads, is moved to the new one. Returns how many rows are gone, without the marks of deleted chats.
 */
function eraseRows(file: RowFile, goes: RowRule): number {
  const { name, leftOf } = file;
  if (leftOf !== undefined) return countOnce(file, eraseInLeftover(file, leftOf, goes));
  const erased = onFile<readonly string[]>(name, [], (fd) => {
    const read = readFileSync(fd),
      whole = read.lastIndexOf(0x0a) + 1,
      first = sift(read.subarray(0, whole), goes);
    /** What follows the last whole line, once a chat that writes there now has had the time to end its line. */
    const siftRest = (): Sifted => {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, SETTLE_MS);
      const rest = sift(Buffer.concat([read.subarray(whole), readFileSync(fd)]), goes);
      file.damaged = [...first.damaged, ...rest.damaged];
      return rest;
    };
    const kept = withoutMarks(first.kept, goes);
    if (sift(read, goes).gone.length === 0 && kept.length === first.kept.length) {
      if (whole < read.length) siftRest();
      else file.damaged = first.damaged;
      return [];
    }
    if (kept.length === 0) rmSync(name, { force: true });
    else replaceOpenFile(name, `${kept.join("\n")}\n`);
    const rest = siftRest();
    if (rest.kept.length > 0)
      appendFileSync(name, `${rest.kept.join("\n")}\n`, { encoding: "utf8", mode: 0o600 });
    return [...first.gone, ...rest.gone];
  });
  return countOnce(file, erased);
}

/**
 * Erase the rows of the leftover `file` that go, and return them. The rows that stay may be nowhere else, so they stay in it; when
 * the file it was left beside has them all, the leftover is removed. No chat adds rows to it, so it is closed before it is
 * replaced, which Windows needs.
 */
function eraseInLeftover(file: RowFile, leftOf: string, goes: RowRule): readonly string[] {
  const { name } = file,
    none: Sifted = { gone: [], kept: [], damaged: [] },
    { gone, kept: all, damaged } = onFile(name, none, (fd) => sift(readFileSync(fd), goes)),
    kept = withoutMarks(all, goes);
  file.damaged = damaged;
  if (gone.length === 0 && kept.length === all.length) return [];
  try {
    const live = linesIn(leftOf);
    if (kept.every((line) => live.has(line))) removeFile(name);
    else writeFileAtomicSync(name, `${kept.join("\n")}\n`);
  } catch (error) {
    throw new TrajectoryFileError(name, (error as NodeJS.ErrnoException).code ?? "unknown");
  }
  return gone;
}

/** The lines of `file`, or none when it cannot be read. */
function linesIn(file: string): ReadonlySet<string> {
  try {
    return new Set(onFile<string[]>(file, [], (fd) => linesOf(readFileSync(fd))));
  } catch {
    return new Set();
  }
}

/** {@link eraseRows}, with the file noted in `failed` when it cannot be read or changed, and when a damaged line stays in it. */
function eraseNoted(
  failed: TrajectoryFileError[],
  file: RowFile,
  goes: RowRule,
  mayGo: DamagedRule,
): number {
  return orNoted(failed, () => {
    const erased = eraseRows(file, goes),
      damaged = (file.damaged ?? []).map((line) => ({ line, mayBeErased: mayGo(saidIn(line)) }));
    if (damaged.length > 0) failed.push(new TrajectoryFileError(file.name, DAMAGED_LINE, damaged));
    return erased;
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
    files = [
      ...sharedFiles(places),
      ...[...users].map((own) => defaultTrajectDbStorePath(places.env, own)),
    ];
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
  const names = new Set(sessions.map(({ sessionId }) => trajectorySessionId(sessionId))),
    folderNames = new Set([path.resolve(folder), realFolder(folder)].map(trajectoryWorkspace));
  const mayGo: DamagedRule = (said) =>
    said("sessionId", names) === true &&
    said("workspace", folderNames) !== false &&
    said("userId", users) !== false;
  const sum = (work: (file: RowFile) => number): number =>
    distinct(files).reduce((total, file) => total + work(file), 0);
  const unread: TrajectoryFileError[] = [];
  return {
    rows: sum((file) => orNoted(unread, () => countRows(file, goes))),
    masked: 0,
    unread,
    erase() {
      const failed: TrajectoryFileError[] = [];
      return {
        rows: sum((file) => eraseNoted(failed, file, goes, mayGo)),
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
