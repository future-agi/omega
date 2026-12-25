/**
 * The no-follow read of a file in a store directory (R6, R5-P3-a). A caller that checks a name with `lstat` and then reads it by path
 * follows a link planted between the two calls. These helpers open the name `O_RDONLY | O_NOFOLLOW | O_NONBLOCK` (numeric flags), check the opened
 * descriptor with `fstat` (a regular file only, with one name unless the caller allows a second hard link), and read through that descriptor.
 * A link at the name is refused with {@link StoreFileRefusedError} (`target_is_symlink`), which holds no file name; a missing file keeps its
 * `ENOENT` error for the caller. Every store read of this kind goes through {@link readStoreFileDescriptorSync} or its async form.
 */
import { closeSync, constants, fstatSync, openSync, readFileSync, type Stats } from "node:fs";
import { open, readFile } from "node:fs/promises";
import { fileBlocksSync, fileDigestSync, fileLinesSync, type FileLine } from "./internal/file-lines.js"; import { holdStoreRootForReadSync, StoreFileRefusedError, type StoreDirectoryPin } from "./store-file-write.js"; import path from "node:path";

/** The flags of a read that follows no link at the final name. `O_NONBLOCK`: the open of a FIFO returns at once (the fstat check then refuses it) instead of waiting for a writer; it has no effect on a regular file. */
export const STORE_READ_NOFOLLOW_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

/** Map the open's link refusal (`ELOOP`; `EMLINK` on some BSDs) to the value-free store refusal; other errors pass through. */
function refusalOfOpen(error: unknown): unknown {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === "ELOOP" || code === "EMLINK" ? new StoreFileRefusedError("target_is_symlink", "read") : error;
}

/** What a no-follow read lets through beyond one regular file with one name. */
export interface StoreReadCheck {
  /** Read a file that has a second hard link (an erase in progress, whose receipt reports it; or a caller that does not check the link count). */
  readonly allowHardlink: boolean;
}

/** The bytes a no-follow read took from the descriptor, with that descriptor's `fstat`. */
export interface StoreFileRead { readonly bytes: Buffer; readonly stats: Stats }

/** The value-free refusal of a descriptor that is not a regular file, or that has a second hard link when `check` does not allow one. */
function refusalOfDescriptor(stats: Stats, check: StoreReadCheck): StoreFileRefusedError | undefined {
  if (!stats.isFile()) return new StoreFileRefusedError("target_is_not_a_file", "read");
  if (stats.nlink > 1 && !check.allowHardlink) return new StoreFileRefusedError("target_is_hardlinked", "read");
  return undefined;
}

/** The no-follow open of a read: open `target` with {@link STORE_READ_NOFOLLOW_FLAGS}, check the descriptor's `fstat` against `check`. With `own`, only inside that pinned directory. The caller closes it. */
function openStoreFileForReadSync(target: string, check: StoreReadCheck, own?: StoreDirectoryPin): { readonly fd: number; readonly stats: Stats } {
  let fd: number;
  const held = holdStoreRootForReadSync(target, own); // in a store's pinned root: the file of that directory, whatever its path names now
  try { fd = openSync(held?.entry(path.basename(target)) ?? target, STORE_READ_NOFOLLOW_FLAGS); } catch (error) { held?.closeSync(); throw refusalOfOpen(held === undefined ? error : held.namedByPath(error)); }
  try {
    try { held?.refuseMovedReadSync(); } finally { held?.closeSync(); }
    const stats = fstatSync(fd), refused = refusalOfDescriptor(stats, check);
    if (refused !== undefined) throw refused;
    return { fd, stats };
  } catch (error) { closeSync(fd); throw error; }
}

/** The no-follow read of a whole file: {@link openStoreFileForReadSync}, then its bytes. */
export function readStoreFileDescriptorSync(target: string, check: StoreReadCheck, own?: StoreDirectoryPin): StoreFileRead {
  const { fd, stats } = openStoreFileForReadSync(target, check, own);
  try { return { bytes: readFileSync(fd), stats }; } finally { closeSync(fd); }
}

/** The no-follow read of a file that can grow without a bound, one line at a time; a file with a second hard link is read. */
export function* readStoreFileLinesSync(target: string, own?: StoreDirectoryPin): Generator<FileLine, void> {
  const { fd } = openStoreFileForReadSync(target, { allowHardlink: true }, own);
  try { yield* fileLinesSync(fd); } finally { closeSync(fd); }
}

/** The first `size` bytes of `target` in blocks, read as {@link readStoreFileLinesSync} reads its lines. */
export function* readStoreFileBlocksSync(target: string, size: number): Generator<Buffer, void> {
  const { fd } = openStoreFileForReadSync(target, { allowHardlink: true });
  try { yield* fileBlocksSync(fd, size); } finally { closeSync(fd); }
}

/** The SHA-256 and size of `target`, read as {@link readStoreFileLinesSync} reads its lines. */
export function storeFileDigestSync(target: string): { readonly sha256: string; readonly size: number } {
  const { fd, stats } = openStoreFileForReadSync(target, { allowHardlink: true });
  try { return { sha256: fileDigestSync(fd), size: stats.size }; } finally { closeSync(fd); }
}

/** The async form of {@link readStoreFileDescriptorSync}. */
export async function readStoreFileDescriptor(target: string, check: StoreReadCheck): Promise<StoreFileRead> {
  let handle: Awaited<ReturnType<typeof open>>;
  const held = holdStoreRootForReadSync(target);
  try { handle = await open(held?.entry(path.basename(target)) ?? target, STORE_READ_NOFOLLOW_FLAGS); } catch (error) { held?.closeSync(); throw refusalOfOpen(held === undefined ? error : held.namedByPath(error)); }
  try {
    try { held?.refuseMovedReadSync(); } finally { held?.closeSync(); }
    const stats = await handle.stat(), refused = refusalOfDescriptor(stats, check);
    if (refused !== undefined) throw refused;
    // Read through the module's `readFile` with the handle (the descriptor checked above). A null-prototype options object: Node reads `signal`
    // from it, and an inherited one must not abort the read.
    return { bytes: await readFile(handle, Object.freeze(Object.create(null) as { encoding?: null })), stats };
  } finally { await handle.close(); }
}

/** The text of `target`, read through {@link readStoreFileDescriptorSync}; a file with a second hard link is read. */
export function readStoreFileNoFollowSync(target: string, own?: StoreDirectoryPin): string {
  return readStoreFileDescriptorSync(target, { allowHardlink: true }, own).bytes.toString("utf8");
}

/** The async form of {@link readStoreFileNoFollowSync}. */
export async function readStoreFileNoFollow(target: string): Promise<string> {
  return (await readStoreFileDescriptor(target, { allowHardlink: true })).bytes.toString("utf8");
}
