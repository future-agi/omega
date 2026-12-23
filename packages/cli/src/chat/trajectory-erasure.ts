/**
 * The local trajectories `omega memory erase` and `/delete` erase: the rows a chat wrote, which hold
 * the text of its turns. A user's rows are in a file of their own or, with `--memory-store` or a configured store path, in one
 * file several users share, and then only the rows that name the user go.
 */
import {
  appendFileSync,
  closeSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { writeFileAtomicSync } from "@omega/core";
import { ownField } from "../own-fields.js";
import { loadChatConfig } from "./config.js";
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
  readonly memoryStorePath: string;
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
    path.join(path.dirname(path.resolve(memoryStorePath)), "trajectories.jsonl"),
    ...(configured !== undefined ? [configured] : []),
  ];
}

/**
 * How many trajectories there still are of these chat sessions. An erase by session or project leaves them, and counts them by
 * session and user only: a saved session does not name the folder a row names, so rows of another project's session with the
 * same id are counted too.
 */
export function countSessionTrajectories(
  sessions: readonly { readonly sessionId: string; readonly userId: string | undefined }[],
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
  const wanted = new Set(
    sessions.map(({ sessionId, userId }) =>
      key(sessionId, userId === undefined ? undefined : trajectoryUserId(userId)),
    ),
  );
  const files = distinct([
    ...sharedFiles(places),
    ...users.map((own) => defaultTrajectDbStorePath(places.env, own)),
  ]);
  return files.reduce(
    (sum, file) => sum + countRows(file, (row) => wanted.has(key(row("sessionId"), row("userId")))),
    0,
  );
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
 * and is counted in `unclear`.
 */
export function eraseSessionTrajectories(
  sessionIds: readonly string[],
  options: {
    readonly file: string;
    readonly workspaceRoot: string;
    readonly userId: string | undefined;
    readonly env: NodeJS.ProcessEnv;
  },
): { readonly erased: number; readonly unclear: number } {
  const { file, workspaceRoot, userId, env } = options,
    ids = new Set<unknown>(sessionIds.filter((id) => trajectorySessionId(id) === id)),
    stored = new Set<unknown>(sessionIds.map(trajectorySessionId)),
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
    row("workspace") === workspace &&
    row("userId") === own;
  const mayBeOurs: RowRule = (row) =>
    stored.has(row("sessionId")) &&
    row("workspace") === workspace &&
    (row("userId") === own || row("userId") === earlier);
  const sum = (work: (item: string) => number): number =>
    distinct(files).reduce((total, item) => total + work(item), 0);
  const erased = sum((item) => eraseRows(item, goes));
  return { erased, unclear: sum((item) => countRows(item, mayBeOurs)) };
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
  readonly turnRecordsKept?: string;
}

/** {@link eraseSessionTrajectories} for `/delete`, which empties the transcript also when a file of the records cannot be read or changed. */
export function eraseTurnRecords(
  sessionIds: readonly string[],
  options: {
    readonly file: string;
    readonly workspaceRoot: string;
    readonly userId: string | undefined;
    readonly env: NodeJS.ProcessEnv;
  },
): TurnRecordErasure {
  try {
    const { erased, unclear } = eraseSessionTrajectories(sessionIds, options);
    return {
      turnRecordsErased: erased,
      ...(unclear > 0 ? { turnRecordsUnclear: unclear } : {}),
    };
  } catch (error) {
    if (!(error instanceof TrajectoryFileError)) throw error;
    return { turnRecordsErased: 0, turnRecordsKept: error.code };
  }
}

/** Whether a row goes, by its fields; a line that is no JSON object has none. */
type RowRule = (row: (key: "sessionId" | "userId" | "workspace") => unknown) => boolean;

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
    goes((key) =>
      ownField(row as { sessionId?: unknown; userId?: unknown; workspace?: unknown }, key),
    )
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
    else writeFileAtomicSync(file, `${first.kept.join("\n")}\n`);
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
 * session and the same user (or no user). {@link countSessionTrajectories} counts what stays.
 */
export function findFolderTrajectories(
  sessions: readonly { readonly sessionId: string; readonly userId: string | undefined }[],
  folder: string,
  places: TrajectoryPlaces,
): UserTrajectories {
  const users = new Set(
      sessions.flatMap(({ userId }) => (userId === undefined ? [] : [trajectoryUserId(userId)])),
    ),
    wanted = new Set(
      sessions
        .filter(({ sessionId }) => trajectorySessionId(sessionId) === sessionId)
        .map(({ sessionId, userId }) =>
          JSON.stringify([sessionId, userId === undefined ? null : trajectoryUserId(userId)]),
        ),
    ),
    folders = new Set<unknown>(
      [path.resolve(folder), realFolder(folder)]
        .filter((name) => storedFolderIsClear(name, places.env))
        .map(trajectoryWorkspace),
    ),
    files = distinct([
      ...sharedFiles(places),
      ...[...users].map((own) => defaultTrajectDbStorePath(places.env, own)),
    ]);
  const goes: RowRule = (row) =>
    folders.has(row("workspace")) &&
    wanted.has(JSON.stringify([row("sessionId"), row("userId") ?? null]));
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
