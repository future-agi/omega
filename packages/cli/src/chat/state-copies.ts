/**
 * Where `/state move` copied the chats and the memory of a project to, so that an erase in that project finds the copy also when the setting that names the
 * state folder is not there. The list is in the Omega home, one line of JSON per copy, and never in the project: a project that came from elsewhere could
 * point an erase at another person's or another project's folder with it.
 */
import {
  type Dirent,
  accessSync,
  appendFileSync,
  constants,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from "node:fs";
import path from "node:path";
import { connectBaseHomeDir } from "../connect/store.js";
import { noteFirstStart } from "../first-start.js";
import { ownField } from "../own-fields.js";
import { shownPath } from "./deletion-leftovers.js";
import { chatSessionRecordFileName, chatSessionStoreV2Root } from "./session-store-v2.js";
import { resolveChatStateDirectory } from "./state-directory.js";

const LIST = "state-copies";
const listOf = (env: NodeJS.ProcessEnv): string => path.join(connectBaseHomeDir(env), LIST);
const codeOf = (error: unknown): string => (error as NodeJS.ErrnoException).code ?? "unknown error";

/** Writes down that the state of the project in `workspaceRoot` is copied to `target`. `shared`: a folder in which several projects keep their chats. Throws when it cannot. */
export function noteStateCopy(
  workspaceRoot: string,
  target: string,
  shared: boolean,
  env: NodeJS.ProcessEnv,
): void {
  const mark = markOf(workspaceRoot);
  const line = JSON.stringify({
    from: realpathSync.native(workspaceRoot),
    to: realpathSync.native(target),
    ...(shared ? { shared } : {}),
    ...(mark !== undefined ? { mark } : {}),
  });
  const file = listOf(env);
  const known = readList(file);
  if (known.split("\n").includes(line)) return;
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  // One short append: processes that write together do not cut each other's line. A line that was cut before is ended first.
  appendFileSync(file, `${known === "" || known.endsWith("\n") ? "" : "\n"}${line}\n`, {
    mode: 0o600,
  });
  noteFirstStart(env); // this may be what made the home
}

function readList(file: string): string {
  try {
    return readFileSync(file, "utf8");
  } catch (error) {
    if (codeOf(error) === "ENOENT") return "";
    throw error;
  }
}

export interface StateCopies {
  /** The folders that hold a copy of this project's state alone. */
  readonly folders: readonly string[];
  /** A list of that name in the project itself. Omega puts none there, so it is only named. */
  readonly brought?: string;
  /** What cannot be told clean, and why. `isList`: the list itself, so any copy may be missing here. */
  readonly unchecked: readonly {
    readonly place: string;
    readonly why: string;
    readonly isList?: true;
  }[];
}

/** The copies of the state of the project in `workspaceRoot`. `current` is the state folder in use, which its reader looks in anyway. */
export function stateCopiesOf(
  workspaceRoot: string,
  env: NodeJS.ProcessEnv,
  current?: string,
): StateCopies {
  const folders: string[] = [];
  const unchecked: { place: string; why: string; isList?: true }[] = [];
  const file = listOf(env);
  let lines: string[] = [];
  try {
    lines = readList(file).split("\n");
  } catch (error) {
    unchecked.push({
      place: file,
      why: `cannot be read (${codeOf(error)})`,
      isList: true,
    });
  }
  const project = realOr(workspaceRoot);
  const inUse = current === undefined ? undefined : realOr(current);
  const seen = new Set<string>();
  let damaged = false;
  for (const line of lines.filter((one) => one.trim() !== "")) {
    const note = noteIn(line);
    if (note === undefined) damaged = true;
    if (note === undefined || seen.has(note.to)) continue;
    // The erase reads the state folder of now itself, when it is there.
    const isRead = inUse !== undefined && [note.to, realOr(note.to)].includes(inUse);
    if (isRead && refusalOf(note.to, constants.F_OK) !== "ENOENT" && holdsCopy(note.to)) continue;
    const isHere = realOr(note.from) === project;
    if (!isHere && !wasRenamed(note, project)) continue;
    seen.add(note.to);
    const leave = (why: string): void => void unchecked.push({ place: note.to, why });
    try {
      if (!statSync(note.to).isDirectory()) throw Object.assign(new Error(), { code: "ENOTDIR" });
      accessSync(note.to, constants.R_OK | constants.X_OK);
    } catch (error) {
      leave(
        ["ENOENT", "ENOTDIR"].includes(codeOf(error))
          ? `which is not there now: it may have been moved, or its disk is not connected (if you deleted it, delete its line in ${file})`
          : `which cannot be read (${codeOf(error)})`,
      );
      continue;
    }
    if (!holdsCopy(note.to))
      leave(
        `which is not known to be there now: that is a link to ${realOr(note.to)} (put the copy itself in the place of the link and run this again, or, if you deleted it, delete its line in ${file})`,
      );
    else if (note.shared)
      leave(
        "where several projects keep their chats (set OMEGA_CHAT_STATE_DIR to that folder and run this again)",
      );
    else if (!isHere)
      leave(
        `when this project was in ${note.from} (delete that copy when you do not need it, or give the project its old place back and run this again)`,
      );
    else {
      const why = OF_ONE_PROJECT.test(note.to)
        ? barrierIn(note.to)
        : "which was not read, because it is not named as the state folder of one project";
      if (why === undefined) folders.push(note.to);
      else leave(why);
    }
  }
  if (damaged)
    unchecked.push({ place: file, why: "has a damaged line, which can be deleted", isList: true });
  const brought = path.join(path.resolve(workspaceRoot), ".omega", LIST);
  const isBrought = lstatSync(brought, { throwIfNoEntry: false }) !== undefined;
  return { folders, unchecked, ...(isBrought ? { brought } : {}) };
}

/**
 * Why an erase leaves the copy in `folder`: it cannot read or change a part of it, or a link in it leads out of there. The links that a chat follows, those of
 * the folders with the saved chats, are followed here too: the erase takes only the chats of this project there.
 */
function barrierIn(folder: string): string | undefined {
  const followed = [path.dirname(recordsIn(folder)), recordsIn(folder)];
  const search = (inside: string): string | undefined => {
    const refused = refusalOf(inside, constants.R_OK | constants.W_OK | constants.X_OK);
    if (refused !== undefined)
      return `which was not read, because ${inside} cannot be read or changed (${refused})`;
    for (const entry of entriesOf(inside)) {
      const place = path.join(inside, entry.name);
      if (entry.isFile()) {
        const code = refusalOf(place, constants.R_OK);
        if (code !== undefined)
          return `which was not read, because ${place} cannot be read (${code})`;
      } else if (entry.isDirectory() || followed.includes(place)) {
        const found = search(place);
        if (found !== undefined) return found;
      } else if (entry.isSymbolicLink()) {
        const way = path.relative(realOr(folder), realOr(place));
        if (path.isAbsolute(way) || way.split(path.sep)[0] === "..")
          return `which was not read, because ${place} is a link to another place (put the file or folder itself in the place of the link and run this again)`;
      }
    }
    return undefined;
  };
  return search(folder);
}

/** The code of the error when this user may not do `mode` with `place`. */
function refusalOf(place: string, mode: number): string | undefined {
  try {
    accessSync(place, mode);
    return undefined;
  } catch (error) {
    return codeOf(error);
  }
}

/**
 * Whether the copy that was made in `to` is still what is found there. When `to` is a link now, the copy was moved and is behind it, or something else is:
 * the folder of the same project in another state folder is the copy, and so is a store of chats that was made under the name `to`.
 */
function holdsCopy(to: string): boolean {
  const real = realOr(to);
  if (real === to || (OF_ONE_PROJECT.test(real) && path.basename(real) === path.basename(to)))
    return true;
  const named = (folder: string): string =>
    path.join(realOr(path.dirname(folder)), path.basename(folder));
  try {
    const receipt = path.join(path.dirname(recordsIn(to)), "migration.json"); // written once, with the path the store then had
    const source: unknown = ownField(JSON.parse(readFileSync(receipt, "utf8")) as object, "source");
    return typeof source === "string" && named(path.dirname(source)) === named(to);
  } catch {
    return false;
  }
}

/**
 * Whether `project` is the one the copy was made of, under another path: the folder has the mark of the note, or one of its chats is in the copy, and is not
 * (any more) in the place the note names. A project that was itself copied has the chats too, and then the copy is the first one's.
 */
function wasRenamed({ from, to, mark }: StateCopyNote, project: string): boolean {
  if (mark !== undefined && mark === markOf(project)) return true;
  const copied = new Set(namesIn(recordsIn(to)));
  const holdsOne = (folder: string): boolean =>
    // The receipt of an erased chat has the name that its record had.
    [recordsIn(path.join(folder, ".omega")), path.join(folder, ".omega", "erase-receipts")].some(
      (place) => namesIn(place).some((name) => copied.has(name)),
    );
  return copied.size > 0 && holdsOne(project) && !holdsOne(from);
}

/** What a folder keeps when it gets another name on its disk; undefined on a disk that does not tell. */
function markOf(folder: string): string | undefined {
  try {
    const { ino, birthtimeNs } = statSync(folder, { bigint: true });
    return ino > 0n && birthtimeNs > 0n ? `${ino}-${birthtimeNs}` : undefined;
  } catch {
    return undefined;
  }
}

/** The folder with one file per chat in the state folder `folder`. */
const recordsIn = (folder: string): string =>
  path.join(chatSessionStoreV2Root(path.join(folder, "chat-sessions.json")), "records");
const namesIn = (folder: string): string[] =>
  entriesOf(folder)
    .map(({ name }) => name)
    .filter((name) => name.endsWith(".json"));

/** What lies in `folder`. Nothing when it cannot be read: the erase then finds that out itself and names it. */
function entriesOf(folder: string): Dirent[] {
  try {
    return readdirSync(folder, { withFileTypes: true });
  } catch {
    return [];
  }
}

/** The state folder of one project, as resolveChatStateLocation names it. */
const OF_ONE_PROJECT = /[\\/]projects[\\/][0-9a-f]{16}$/u;

/** One line of the list. `mark`: that of the project folder at the move ({@link markOf}). */
interface StateCopyNote {
  readonly from: string;
  readonly to: string;
  readonly shared: boolean;
  readonly mark?: string;
}

function noteIn(line: string): StateCopyNote | undefined {
  try {
    const note = JSON.parse(line) as object;
    const [from, to] = [ownField(note, "from"), ownField(note, "to")] as unknown[];
    if (typeof from !== "string" || typeof to !== "string" || !path.isAbsolute(to))
      return undefined;
    const mark: unknown = ownField(note, "mark");
    return {
      from,
      to,
      shared: ownField(note, "shared") === true,
      ...(typeof mark === "string" ? { mark } : {}),
    };
  } catch {
    return undefined;
  }
}

function realOr(folder: string): string {
  try {
    return realpathSync.native(folder);
  } catch {
    return path.resolve(folder);
  }
}

/**
 * The folders of this project's state, other than that of the store with the records `recordsDir`, that hold one of the chats `recordIds` too: `/state move`
 * copies a chat under its id. One that cannot be looked at counts, as it may, and so does any folder of a list that cannot be read.
 */
export function foldersWithChat(
  recordIds: readonly string[],
  recordsDir: string | undefined,
  workspaceRoot: string,
  env: NodeJS.ProcessEnv,
): readonly string[] {
  const current = resolveChatStateDirectory(workspaceRoot, env);
  const { folders, unchecked } = stateCopiesOf(workspaceRoot, env, current);
  const all = [
    path.join(path.resolve(workspaceRoot), ".omega"),
    current,
    ...folders,
    ...unchecked.filter(({ isList }) => isList !== true).map(({ place }) => place),
  ];
  const lists = unchecked
    .filter(({ isList }) => isList === true)
    .map(({ place, why }) => `any folder that ${shownPath(place)} names, because that file ${why}`);
  const isThere = (file: string): boolean => {
    try {
      return lstatSync(file, { throwIfNoEntry: false }) !== undefined;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code !== "ENOTDIR";
    }
  };
  const holding = [...new Set(all)].filter((folder) => {
    const records = recordsIn(folder);
    return (
      (recordsDir === undefined || !isSameFolder(records, recordsDir)) &&
      recordIds.some((id) => isThere(path.join(records, chatSessionRecordFileName(id))))
    );
  });
  return [...holding, ...lists];
}

function isSameFolder(one: string, other: string): boolean {
  return realOr(one) === realOr(other);
}
