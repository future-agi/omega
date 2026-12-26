import { closeSync, constants, fstatSync, ftruncateSync, lstatSync, openSync, realpathSync, writeFileSync, type BigIntStats } from "node:fs";
import path from "node:path";
import { bundleSecretFiles } from "@omega/agent-server";
import { ownField } from "./own-fields.js";

/** Capture the intended destination before constructing the archive or writing any context files. */
export function deployOutputDestination(file: string, replace: boolean): BigIntStats | undefined {
  let before: BigIntStats | undefined;
  try { before = lstatSync(file, { bigint: true, throwIfNoEntry: false }); }
  catch (error) {
    // Let the command that makes the parent folder report which component is not a directory.
    if (error instanceof Error && Object.hasOwn(error, "code") && ownField(error, "code") === "ENOTDIR") return undefined;
    throw error;
  }
  if (before && (!replace || !before.isFile())) throw new Error("Cannot replace this deploy output. Choose another --out.");
  if (before && bundleSecretFiles()?.(path.resolve(file), before)) throw new Error("The deploy output would overwrite an excluded file.");
  return before;
}

/** Never open with O_TRUNC: compare the opened file to the preflight identity and the
 * invocation's exclusions before performing even the first destructive operation. */
export function writeDeployOutput(file: string, content: string | Buffer, before: BigIntStats | undefined): void {
  const excluded = bundleSecretFiles();
  const absolute = path.resolve(file);
  const canonical = path.join(realpathSync.native(path.dirname(absolute)), path.basename(absolute));
  if (excluded?.(absolute) || (canonical !== absolute && excluded?.(canonical))) throw new Error("The deploy output would overwrite an excluded file.");
  const fd = openSync(file, constants.O_NOFOLLOW | constants.O_NONBLOCK | constants.O_WRONLY |
    (before ? 0 : constants.O_CREAT | constants.O_EXCL));
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (!opened.isFile() || (before && (opened.dev !== before.dev || opened.ino !== before.ino)) || excluded?.(canonical, opened)) {
      throw new Error("Cannot verify this deploy output. Choose another --out.");
    }
    if (before) ftruncateSync(fd, 0);
    writeFileSync(fd, content);
  } finally { closeSync(fd); }
}
