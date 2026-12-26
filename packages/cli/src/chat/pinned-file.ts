/**
 * pinned-file.ts: one change to one file by its real path, through its folder held open. What lies there is read and
 * replaced in that folder, so a folder that somebody swaps for a link in the meantime is never followed. For the file
 * outside the open folder that a person said yes to, and for /undo of that change.
 */
import { randomBytes } from "node:crypto";
import {
  accessSync,
  closeSync,
  constants,
  fchmodSync,
  fchownSync,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

/** Nothing was changed, and the message says why, behind the name of the file: "it is a folder". */
export class NotChanged extends Error {}

/** The largest file that is read or written this way. All of it goes through the memory, and its change onto a card. */
export const PINNED_MAX_BYTES = 8 * 1024 * 1024;

export interface PinnedContent {
  readonly bytes: Uint8Array;
  readonly mode?: number;
}

/** An ordinary file as it is now. */
export interface PinnedFile extends Required<PinnedContent> {
  readonly uid: number;
  readonly gid: number;
}

const NO_FOLLOW = constants.O_NOFOLLOW ?? 0;
const NON_BLOCK = constants.O_NONBLOCK ?? 0;
const DIRECTORY = constants.O_DIRECTORY ?? 0;

/** What lies at `file` now, a real path: its bytes and rights, or undefined for no file. */
export function readPinned(file: string): PinnedFile | undefined {
  return inFolder(file, (at, name) => readAt(at(name)));
}

/**
 * Replaces the file at `file`, a real path, with what `next` makes of its content: null removes it, and undefined stands
 * for no file. `next` throws {@link NotChanged} to leave all as it is.
 */
export function changePinned(
  file: string,
  next: (now: PinnedFile | undefined) => PinnedContent | null,
): void {
  inFolder(file, (at, name, stillThere) => {
    const now = readAt(at(name));
    stillThere();
    const then = next(now);
    if (then === null) {
      if (now !== undefined) unlinkSync(at(name));
      return;
    }
    if (then.bytes.byteLength > PINNED_MAX_BYTES) throw new NotChanged("it would be too large");
    const temporary = at(`.omega-${randomBytes(8).toString("hex")}.tmp`);
    const handle = openSync(
      temporary,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NO_FOLLOW,
      now === undefined && then.mode === undefined ? 0o666 : 0o600,
    );
    try {
      try {
        // Without a folder that can be held open, only this file says which folder its name led to.
        stillThere(temporary, fstatSync(handle).ino);
        if (now !== undefined) keepOwner(handle, now);
        writeFileSync(handle, then.bytes);
        const mode = then.mode ?? now?.mode;
        if (mode !== undefined) fchmodSync(handle, mode);
      } finally {
        closeSync(handle);
      }
      renameSync(temporary, at(name));
    } catch (error) {
      rmSync(temporary, { force: true });
      throw error;
    }
  });
}

const OF_ANOTHER = "it belongs to another person on this computer";

/** The new file takes the place of the old one, so it gets the old one's owner and group. */
function keepOwner(handle: number, { uid, gid }: PinnedFile): void {
  if (process.platform === "win32") return;
  try {
    fchownSync(handle, uid, gid);
  } catch {
    // A group the person is not in cannot be given again; see `groupWouldGo`. An owner has to stay.
    if (fstatSync(handle).uid !== uid) throw new NotChanged(OF_ANOTHER);
  }
}

/**
 * An ordinary file under its only name, which the person may change. The file's own rights count here, because putting a new
 * file in its place needs only those of the folder. Another name of it could stand in a place that is closed to Omega.
 */
function readAt(place: string): PinnedFile | undefined {
  const seen = lstatSync(place, { throwIfNoEntry: false });
  if (seen === undefined) return undefined;
  if (seen.isSymbolicLink()) throw new NotChanged("it is a link now");
  if (seen.isDirectory()) throw new NotChanged("it is a folder");
  if (!seen.isFile()) throw new NotChanged("it is not an ordinary file");
  const handle = openSync(place, constants.O_RDONLY | NO_FOLLOW | NON_BLOCK);
  try {
    const stat = fstatSync(handle);
    if (!stat.isFile()) throw new NotChanged("it is not an ordinary file");
    if (stat.nlink > 1) throw new NotChanged("it has a second name somewhere else (a hard link)");
    if (stat.size > PINNED_MAX_BYTES)
      throw new NotChanged(`it is larger than ${PINNED_MAX_BYTES / 1024 / 1024} MB`);
    const me = process.getuid?.();
    if (me !== undefined && me !== 0 && stat.uid !== me) throw new NotChanged(OF_ANOTHER);
    if (!mayWrite(place)) throw new NotChanged(NO_RIGHT);
    if (groupWouldGo(stat))
      throw new NotChanged("you are not in its group, which would lose its rights to the file");
    return {
      bytes: readFileSync(handle),
      mode: stat.mode & 0o7777,
      uid: stat.uid,
      gid: stat.gid,
    };
  } finally {
    closeSync(handle);
  }
}

/** The new file cannot get a group the person is not in, and here that group may do something that others may not. */
function groupWouldGo({ gid, mode }: Pick<PinnedFile, "gid" | "mode">): boolean {
  const mine = process.getuid?.() === 0 ? undefined : process.getgroups?.();
  if (mine === undefined || mine.includes(gid) || gid === process.getgid?.()) return false;
  return ((mode >> 3) & 7) !== (mode & 7);
}

export const NO_RIGHT = "you have no right to change it there";

function mayWrite(place: string): boolean {
  try {
    accessSync(place, constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

type InFolder<T> = (
  /** The path of an entry of the folder that is held open. */
  at: (name: string) => string,
  name: string,
  /** Throws when the folder's path leads somewhere else by now; with a file of it, when that lies elsewhere. */
  stillThere: (file?: string, ino?: number) => void,
) => T;

/**
 * Linux reaches the entries through the open folder itself. Elsewhere they are reached by name, and the name is held
 * against the open folder before and after the new content is laid beside the old one: `rename` then finds that file only
 * in the same folder.
 */
function inFolder<T>(file: string, act: InFolder<T>): T {
  const folder = path.dirname(file);
  const name = path.basename(file);
  const moved = (): never => {
    throw new NotChanged("its folder is another one than before");
  };
  if (path.join(folder, name) !== file || name === "" || name === "." || name === "..") moved();
  const isItself = (): boolean => realpathSync.native(folder) === folder;
  if (process.platform === "win32") {
    const stillThere = (): void => void (isItself() || moved());
    stillThere();
    return act((entry) => path.join(folder, entry), name, stillThere);
  }
  const handle = openSync(folder, constants.O_RDONLY | DIRECTORY | NO_FOLLOW);
  try {
    const through = `/proc/self/fd/${handle}`;
    const where = process.platform === "linux" ? placeOf(through) : undefined;
    if (where !== undefined) {
      if (where !== folder) moved();
      return act(
        (entry) => `${through}/${entry}`,
        name,
        () => undefined,
      );
    }
    const own = fstatSync(handle);
    const stillThere = (inside?: string, ino?: number): void => {
      const now = statSync(folder);
      if (!isItself() || now.dev !== own.dev || now.ino !== own.ino) moved();
      if (inside !== undefined && lstatSync(inside, { throwIfNoEntry: false })?.ino !== ino)
        moved();
    };
    stillThere();
    return act((entry) => path.join(folder, entry), name, stillThere);
  } finally {
    closeSync(handle);
  }
}

function placeOf(through: string): string | undefined {
  try {
    return readlinkSync(through);
  } catch {
    return undefined; // no /proc here
  }
}
