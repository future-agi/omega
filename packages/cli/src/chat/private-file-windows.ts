import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  ftruncateSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
  type BigIntStats,
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import {
  belongsToPersonOnWindows,
  isPrivateOnWindows,
  makePrivateOnWindows,
} from "./windows-access-rights.js";
import { isSealed, openSealedOnWindows, sealOnWindows } from "./windows-encryption.js";

/**
 * The Windows half of private-file-write.ts. A file is encrypted by Windows for this person. Where Windows does not do
 * that, it is kept as text, and then the rights decide, since Windows has no 0600/0700 modes: only this person, SYSTEM
 * and the Administrators may open the folder and the file. Neither: nothing is saved, and the person is told.
 * Both kinds are read, whichever Omega wrote them. A file that cannot be read is an error and never an empty one, so no
 * save replaces it. No link or junction is followed for the folder or the file. Every message is fixed text without a
 * path.
 */

/** A refusal with a sentence for the person; `unsafe` when the folder or file cannot be trusted as it is. */
export class WindowsPrivateFileError extends Error {
  constructor(
    message: string,
    readonly unsafe = true,
  ) {
    super(message);
    this.name = "WindowsPrivateFileError";
  }
}

/** The rights of the folder are too wide or cannot be known. What Windows encrypts may be kept there all the same. */
class WindowsFolderRightsError extends WindowsPrivateFileError {}

/** What to tell the person, or undefined for an error that has nothing to do with files. */
export function asWindowsPrivateFileError(error: unknown): WindowsPrivateFileError | undefined {
  if (error instanceof WindowsPrivateFileError) return error;
  const fromFiles = error instanceof Error && "syscall" in error;
  return fromFiles ? new WindowsPrivateFileError(FAILED, false) : undefined;
}

const CHOOSE_A_FOLDER =
  "Set OMEGA_HOME to a folder on this computer that only you can open, or unset it.";
const FOLDER_SHARED = `other people may be able to open Omega's home folder, so Omega does not keep credentials there. ${CHOOSE_A_FOLDER}`;
const FOLDER_OF_ANOTHER = `Omega's home folder belongs to another account, so Omega does not keep credentials there. ${CHOOSE_A_FOLDER}`;
const FOLDER_NETWORK = `Omega's home folder is on a network drive, so Omega does not keep credentials there. ${CHOOSE_A_FOLDER}`;
const FOLDER_LINK = `Omega's home folder is a link to another folder, so Omega does not keep credentials there. ${CHOOSE_A_FOLDER}`;
const START_AGAIN =
  "Delete the mcp-*.json files (for a plugin: plugin-secrets.json) in Omega's home folder and sign in again.";
const FILE_SHARED = `other people may be able to open the file with the saved credentials, so Omega does not use it. ${START_AGAIN}`;
const FILE_SEALED =
  "Windows did not decrypt the saved credentials. They were saved by another account or on another computer, or Windows " +
  "does not decrypt in this session, for example in a remote login with a key. The file was not changed. Try again " +
  `signed in to Windows with your password. ${START_AGAIN.replace("Delete", "If that does not help, delete")}`;
const FILE_NOT_UNDERSTOOD =
  "Omega cannot read the file with the saved credentials: it is damaged, or another version of Omega saved it. " +
  "Omega left it as it is and saved nothing. Use the Omega that saved it, or delete the mcp-*.json files in Omega's " +
  "home folder and sign in again.";
const FILE_LINK =
  "the file with the saved credentials is a link or not a normal file, so Omega does not use it. Delete it and sign in again.";
const IN_USE =
  "another program is using the file with the saved credentials. Close it and try again.";
const WAITED_FOR_OMEGA = "another Omega is still saving credentials. Try again in a moment.";
const FAILED =
  "the saved credentials could not be read or written. Check that the disk is not full and that you may write to Omega's home folder.";

/** How long a virus scanner or a second Omega that holds a file is waited for. */
const READ_WAIT_MS = 1_500;
const BUSY_WAIT_MS = 5_000;
const LOCK_WAIT_MS = 15_000;
const RETRY_MS = 25;
/** Rights that were just checked are not asked again for the same folder: a read during a chat costs no new process. */
const FOLDER_TRUST_MS = 5_000;

const checkedFolders = new Map<
  string,
  { readonly id: string; readonly at: number; readonly owned: boolean }
>();
const checkedFiles = new Map<string, string>();
/** What Windows decrypted last for a file: asking again takes a quarter of a second. */
const decrypted = new Map<string, { readonly sealed: Buffer; readonly text: string }>();
let encryptionWorked = false;

function seal(content: Uint8Array): Buffer | undefined {
  const sealed = sealOnWindows(content);
  if (sealed !== undefined) encryptionWorked = true;
  return sealed;
}

function pause(): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, RETRY_MS);
}

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

/** Windows says one of these while another program has the file open without sharing it, or is deleting it. */
function isBusy(error: unknown): boolean {
  return ["EBUSY", "EPERM", "EACCES"].includes(errorCode(error) ?? "");
}

/** Run until it does not hit a file somebody else holds, at most `limit` ms. */
function waitWhileBusy<T>(operation: () => T, limit: number, message: string): T {
  const end = performance.now() + limit;
  for (;;) {
    try {
      return operation();
    } catch (error) {
      if (!isBusy(error)) throw error;
      if (performance.now() >= end) throw new WindowsPrivateFileError(message, false);
      pause();
    }
  }
}

function info(target: string): BigIntStats | undefined {
  return lstatSync(target, { bigint: true, throwIfNoEntry: false });
}

function identity(stats: BigIntStats): string {
  return `${stats.dev}:${stats.ino}`;
}

/** Windows moves ctime whenever the rights or the content change. */
function version(stats: BigIntStats): string {
  return `${identity(stats)}:${stats.ctimeNs}`;
}

function samePath(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

/** Omega's own folders: `.omega` in the person's profile and the profiles in it. Others belong to whoever made them. */
function isOmegaFolder(directory: string): boolean {
  const own = path.join(homedir(), ".omega");
  return samePath(directory, own) || samePath(path.dirname(directory), path.join(own, "profiles"));
}

/** The folder's real place, for encrypted files: no link is followed for it, and its rights are not asked. */
function realFolder(requested: string, create: boolean): string | undefined {
  const directory = path.resolve(requested);
  if (create) mkdirSync(directory, { recursive: true });
  const stats = info(directory);
  if (stats === undefined) return undefined;
  const real = realpathSync.native(directory);
  if (
    stats.isSymbolicLink() ||
    !stats.isDirectory() ||
    !samePath(path.dirname(real), realpathSync.native(path.dirname(directory)))
  )
    throw new WindowsPrivateFileError(FOLDER_LINK);
  return real;
}

/**
 * The folder's real place, once it is proven private. Undefined when it does not exist and `create` is not set.
 * Rights that are too wide are tightened only on a folder that is Omega's own or was just made here.
 */
function privateFolder(requested: string, create: boolean): string | undefined {
  const directory = path.resolve(requested);
  if (directory.startsWith("\\\\")) throw new WindowsFolderRightsError(FOLDER_NETWORK);
  let made = false;
  if (create) made = mkdirSync(directory, { recursive: true }) !== undefined;
  const before = info(directory);
  if (before === undefined) return undefined;
  if (before.isSymbolicLink() || !before.isDirectory())
    throw new WindowsPrivateFileError(FOLDER_LINK);
  const known = checkedFolders.get(directory);
  // Folders above may be links (a profile moved to another drive). From here on only the real place is used.
  const real = realpathSync.native(directory);
  if (real.startsWith("\\\\")) throw new WindowsFolderRightsError(FOLDER_NETWORK);
  if (!samePath(path.dirname(real), realpathSync.native(path.dirname(directory))))
    throw new WindowsPrivateFileError(FOLDER_LINK);
  if (
    known !== undefined &&
    known.id === identity(before) &&
    performance.now() - known.at < FOLDER_TRUST_MS &&
    (known.owned || !create)
  )
    return real;
  const own = made || isOmegaFolder(directory);
  if (!isPrivateOnWindows(real)) {
    if (own) makePrivateOnWindows(real, "folder");
    if (!own || !isPrivateOnWindows(real)) throw new WindowsFolderRightsError(FOLDER_SHARED);
  }
  // A folder that is private now but belongs to somebody else could be opened again by its owner.
  if (create && !own && !belongsToPersonOnWindows(real))
    throw new WindowsFolderRightsError(FOLDER_OF_ANOTHER);
  if (create && !own && !isPrivateOnWindows(real)) {
    throw new WindowsFolderRightsError(FOLDER_SHARED);
  }
  const after = info(directory);
  if (
    after === undefined ||
    !after.isDirectory() ||
    identity(after) !== identity(before) ||
    !samePath(realpathSync.native(directory), real)
  ) {
    throw new WindowsPrivateFileError(FOLDER_LINK);
  }
  checkedFolders.set(directory, {
    id: identity(before),
    at: performance.now(),
    owned: own || create,
  });
  return real;
}

/** Undefined when another Omega replaced the file in the middle: read the new one. */
function readOnce(file: string, folder: string): { readonly bytes?: Buffer } | undefined {
  const before = info(file);
  if (before === undefined) return {};
  if (before.isSymbolicLink() || !before.isFile()) throw new WindowsPrivateFileError(FILE_LINK);
  let fd: number;
  try {
    fd = openSync(file, constants.O_RDONLY);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return undefined;
    throw error;
  }
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (identity(opened) !== identity(before)) return undefined;
    const bytes = readFileSync(fd);
    // An encrypted file speaks for itself. Text is used only when nobody else can have written or read it.
    const sealed = isSealed(bytes);
    if (!sealed) privateFolder(folder, false);
    const trusted =
      sealed || checkedFiles.get(file) === version(opened) || isPrivateOnWindows(file);
    const after = info(file);
    if (after === undefined || version(after) !== version(opened)) return undefined;
    if (!trusted) throw new WindowsPrivateFileError(FILE_SHARED);
    if (!sealed) checkedFiles.set(file, version(opened));
    return { bytes };
  } finally {
    closeSync(fd);
  }
}

/** Undefined when there is no such file. That costs no process start. */
export function readWindowsPrivateFile(file: string): string | undefined {
  const requested = path.resolve(file);
  const bytes = waitWhileBusy(
    () => {
      if (info(requested) === undefined) return undefined;
      const folder = realFolder(path.dirname(requested), false);
      if (folder === undefined) return undefined;
      const real = path.join(folder, path.basename(requested));
      for (let attempt = 0; attempt < 50; attempt += 1) {
        const result = readOnce(real, path.dirname(requested));
        if (result !== undefined) return result.bytes;
        pause();
      }
      throw new WindowsPrivateFileError(IN_USE, false);
    },
    READ_WAIT_MS,
    IN_USE,
  );
  if (bytes === undefined || !isSealed(bytes)) return bytes?.toString("utf8");
  const known = decrypted.get(requested);
  if (known !== undefined && known.sealed.equals(bytes)) return known.text;
  const text = openSealedOnWindows(bytes)?.toString("utf8");
  if (text === undefined) throw new WindowsPrivateFileError(FILE_SEALED);
  decrypted.set(requested, { sealed: bytes, text });
  return text;
}

/** For a store that cannot read what is in its file: taken for empty, the next save would replace the file. */
export function refuseNotUnderstood(): never {
  throw new WindowsPrivateFileError(FILE_NOT_UNDERSTOOD);
}

/**
 * Find or make a folder credentials can be saved in, before anything is asked of the person or written: a private one,
 * or any real one when Windows encrypts the files.
 */
export function prepareWindowsPrivateFolder(directory: string, mayEncrypt = true): string {
  let folder: string | undefined;
  try {
    folder = privateFolder(directory, true);
  } catch (error) {
    if (!(error instanceof WindowsFolderRightsError)) throw error;
    if (!mayEncrypt || (!encryptionWorked && seal(Buffer.from("omega")) === undefined))
      throw new WindowsPrivateFileError(
        `Windows could not encrypt the credentials, and ${error.message}`,
      );
    folder = realFolder(directory, true);
  }
  if (folder === undefined) throw new WindowsPrivateFileError(FAILED, false);
  return folder;
}

/** Replace the file in one step: whoever reads it, also after a crash, gets the whole old or the whole new one. */
export function writeWindowsPrivateFile(file: string, content: Uint8Array): void {
  const requested = path.resolve(file);
  const sealed = seal(content);
  const folder = prepareWindowsPrivateFolder(path.dirname(requested), sealed !== undefined);
  const final = path.join(folder, path.basename(file));
  const existing = info(final);
  if (existing !== undefined && (existing.isSymbolicLink() || !existing.isFile()))
    throw new WindowsPrivateFileError(FILE_LINK);
  const temporary = path.join(folder, `.private-${randomUUID()}.tmp`);
  let fd: number | undefined = openSync(
    temporary,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
  );
  let installed = false;
  try {
    // The rights belong to the file itself, so they stay when somebody shares the folder later.
    makePrivateOnWindows(temporary, "file");
    if (sealed === undefined && !isPrivateOnWindows(temporary))
      throw new WindowsPrivateFileError(FOLDER_SHARED);
    const opened = fstatSync(fd, { bigint: true });
    const named = info(temporary);
    if (
      named === undefined ||
      !named.isFile() ||
      identity(named) !== identity(opened) ||
      opened.nlink !== 1n
    ) {
      throw new WindowsPrivateFileError(FILE_LINK);
    }
    // Only now the first byte.
    writeFileSync(fd, sealed ?? content);
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    waitWhileBusy(() => renameSync(temporary, final), BUSY_WAIT_MS, IN_USE);
    installed = true;
    const now = info(final);
    if (sealed !== undefined)
      decrypted.set(requested, { sealed, text: Buffer.from(content).toString("utf8") });
    else if (now !== undefined && identity(now) === identity(opened))
      checkedFiles.set(final, version(now));
  } finally {
    if (fd !== undefined) {
      try {
        ftruncateSync(fd, 0);
      } catch {
        /* the file is removed below */
      }
      closeSync(fd);
    }
    if (!installed) {
      try {
        waitWhileBusy(() => unlinkSync(temporary), BUSY_WAIT_MS, IN_USE);
      } catch {
        /* private, and the first error counts */
      }
    }
  }
}

/** libuv's name for "nobody else may open this file while I have it" (UV_FS_O_EXLOCK); Node does not export it. */
const OPEN_EXCLUSIVE = 0x1000_0000;

/**
 * One Omega at a time for read, change and write of `file`. The lock is an open file: Windows closes it when the
 * process ends in any way, so a crash or a closed window leaves nothing behind that blocks the next start.
 */
export function withWindowsFileLock<T>(file: string, operation: () => T): T {
  const folder = prepareWindowsPrivateFolder(path.dirname(path.resolve(file)));
  const lock = path.join(folder, `${path.basename(file)}.lock`);
  const fd = waitWhileBusy(
    () => openSync(lock, constants.O_RDWR | constants.O_CREAT | OPEN_EXCLUSIVE),
    LOCK_WAIT_MS,
    WAITED_FOR_OMEGA,
  );
  try {
    return operation();
  } finally {
    closeSync(fd);
  }
}
