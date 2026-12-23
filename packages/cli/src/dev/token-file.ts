// `omega dev --token-file`: one concern. The start's token is written to a NEW file, readable only by its
// owner, that replaces whatever regular file had the name: a temp file in the same directory is created
// exclusively at 0600, then renamed over the path. The token never lands in an existing file (whatever its
// mode), and a symbolic link is refused rather than followed, so its target is never written.

import { chmodSync, lstatSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { acquireStudioExportLock } from "./studio-export-lock.js";

/** Writes a fresh 0600 inode; returns cleanup bound to that inode, not to whoever later occupies the path. */
export function writeStudioTokenFile(file: string, token: string): () => void {
  file = path.resolve(file);
  let release: () => void;
  try { release = acquireStudioExportLock(`${file}.lock`); }
  catch (error) {
    // Preserve typed lock refusals. Acquisition failures (including a missing parent) use the
    // existing write diagnostic; they must not bypass the trunk ENOENT contract.
    if (["EEXIST", "ELEGACYEXPORTLOCK"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
    throw writeFailure(file, error);
  }
  try {
    if (lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink() === true) {
      throw new Error(`--token-file ${file} is a symbolic link; Studio writes its token only to a file it creates. ` +
        "Pass the link's target, or another path.");
    }
    const temp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
    try {
      // `wx`: created here or not at all; mode applies at creation, and chmod makes it exact.
      writeFileSync(temp, `${token}\n`, { mode: 0o600, flag: "wx" });
      chmodSync(temp, 0o600);
      // A rename replaces the directory entry (a link raced in after the check included): nothing is followed.
      const identity = lstatSync(temp, { bigint: true });
      replaceFileSync(temp, file);
      return ownedStudioExportCleanup(file, identity);
    } catch (error) {
      rmSync(temp, { force: true });
      throw writeFailure(file, error);
    }
  } finally {
    // Publication success, symlink refusal, temp write/chmod/rename/identity failure all release
    // only this acquisition's inode and unique owner child, never a replacement generation.
    release();
  }
}

function writeFailure(file: string, error: unknown): Error {
  const reason = (error as NodeJS.ErrnoException).code ?? (error instanceof Error ? error.message : String(error));
  return new Error(`--token-file ${file} could not be written (${reason})`, { cause: error });
}

// The same exclusive lock covers publication AND identity-check/unlink. A concurrent start cannot
// publish a new export between the check and unlink. Only proven-dead, self-described owners are reclaimed.
function withStudioExportLock<T>(file: string, operation: () => T): T {
  const release = acquireStudioExportLock(`${file}.lock`);
  try { return operation(); }
  finally { release(); }
}
function ownedStudioExportCleanup(file: string, created: { readonly dev: bigint; readonly ino: bigint }): () => void {
  const identity = lstatSync(file, { bigint: true });
  if (!identity.isFile() || identity.dev !== created.dev || identity.ino !== created.ino) {
    throw new Error("Studio token export changed during publication.");
  }
  let closed = false;
  return () => {
    if (closed) return;
    try {
      withStudioExportLock(file, () => {
        const current = lstatSync(file, { bigint: true, throwIfNoEntry: false });
        // Generation metadata also prevents a subsequently recycled inode from being mistaken for ours.
        if (current?.isFile() && current.dev === identity.dev && current.ino === identity.ino &&
          current.birthtimeNs === identity.birthtimeNs && current.ctimeNs === identity.ctimeNs) unlinkSync(file);
      });
    } catch (error) {
      // Do not steal an in-flight publisher's lock or stop server shutdown; leave an uncertain export alone.
      if (!["EEXIST", "ELEGACYEXPORTLOCK", "ENOENT"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
    }
    closed = true;
  };
}
// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { replaceFileSync } from "../replace-file.js";
