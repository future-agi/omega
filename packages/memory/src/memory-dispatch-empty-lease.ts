import { lstat, unlink } from "node:fs/promises";
import { ownCopy } from "./internal/own-fields.js";

/** A longer pause between two looks starts the watch again: the computer may have slept, and the maker of the file with it. */
const PAUSE_MS = 1_000;

interface Watched {
  readonly identity: string;
  readonly first: number;
  last: number;
}
const emptyLeases = new Map<string, Watched>();

/**
 * Whether the empty lease file at `held` is gone now; `undefined` when `held` is no empty file.
 *
 * Windows makes an empty file under the name of a symbolic link before it refuses the link to an ordinary account, and
 * releases up to 1.9.3 tried that link first. A process killed at that instant leaves the file, which names nobody, so no
 * later save could tell that its maker is dead. The same file, watched for `watchMs`, is such a leftover. One process at a
 * time removes it, under a claim that names it, and only while the name still holds the file that was watched: removing
 * it later could remove the lease of the next holder.
 */
export async function removeEmptyLease(
  held: string,
  watchMs: number,
  takeClaim: (claim: string) => Promise<void>,
  reapClaim: (claim: string) => Promise<boolean>,
  releaseClaim: (claim: string) => Promise<void>,
): Promise<boolean | undefined> {
  const identity = await emptyFile(held);
  if (identity === undefined) {
    emptyLeases.delete(held);
    return undefined;
  }
  const now = performance.now();
  const watched = emptyLeases.get(held);
  if (watched?.identity !== identity || now - watched.last > PAUSE_MS) {
    emptyLeases.set(held, { identity, first: now, last: now });
    return false;
  }
  watched.last = now;
  if (now - watched.first < watchMs) return false;
  const claim = `${held}.reap-empty`;
  try {
    await takeClaim(claim);
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "EEXIST") return reapClaim(claim);
    throw cause;
  }
  try {
    if ((await emptyFile(held)) === identity) await unlink(held);
    emptyLeases.delete(held);
    return true;
  } catch (cause) {
    if (
      ["ENOENT", "EPERM", "EACCES", "EBUSY"].includes((cause as NodeJS.ErrnoException).code ?? "")
    )
      return false;
    throw cause;
  } finally {
    await releaseClaim(claim);
  }
}

/** Which empty plain file `file` is; `undefined` for anything else, and for one that cannot be looked at now. */
async function emptyFile(file: string): Promise<string | undefined> {
  try {
    const found = await lstat(file, ownCopy({ bigint: true as const }));
    return found.isFile() && found.size === 0n
      ? `${found.dev}:${found.ino}:${found.birthtimeNs}`
      : undefined;
  } catch {
    return undefined;
  }
}
