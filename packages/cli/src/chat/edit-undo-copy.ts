/** edit-undo-copy.ts: where /undo and /redo may write, what they say about a file that changed, and the copy `--force` keeps of it. */
import {
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { regExpTest } from "../own-fields.js";
import { realExistingPrefix, writeTargetInsideWorkspace } from "./approval-write-scope.js";

const COPIES_DIR = ".omega/undo-copies";

export const CHANGED_SINCE = "the file is not as Omega left it";
export const DELETED_SINCE = "it was deleted since";
export const DELETED_BEFORE_UNDO = "it had been deleted before /undo";
export const CHANGED_BETWEEN = "something else changed it between two of Omega's changes";
/** `keepsCopy`: there is a file to keep a copy of. `outside`: it lies outside the open folder. */
export const forceHint = (command: "undo" | "redo", keepsCopy = true, outside = false): string =>
  `/${command} --force tries it anyway${keepsCopy ? `, and first keeps a copy of the file as it is now in ${outside ? "Omega's folder in your home" : COPIES_DIR}` : ""}`;
export const keptCopyNote = (copies: readonly string[]): string =>
  `The file${copies.length === 1 ? "" : "s"} had changed. The text from before this is in ${copies.join(", ")}`;

export const NOT_IN_WORKSPACE = "it is outside the workspace, or in .git";

/**
 * Would a write to `file` land in the workspace, and not in .git? Links are followed, also for a file that is not there,
 * which /redo creates. Every way /undo and /redo write a file asks this first.
 */
export function landsInWorkspace(root: string, file: string): boolean {
  const inGit = (from: string, to: string): boolean =>
    regExpTest(/(?:^|[\\/])\.git(?:[\\/]|$)/iu, path.relative(from, to));
  return (
    writeTargetInsideWorkspace(root, file) &&
    !inGit(path.resolve(root), file) &&
    !inGit(realpathSync.native(root), realExistingPrefix(file) ?? file)
  );
}

/** How long a copy of a file outside the open folder is kept. */
const KEPT_OUTSIDE_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * Copies the file as it is now, and says where to. Throws, with a reason for the user, when it cannot. `outside`: a file
 * outside the open folder. Its text stays out of the project, where a command or a commit could take it along.
 */
export function keepCopy(workspaceRoot: string, file: string, outside = false): string {
  try {
    if (!lstatSync(file).isFile()) throw new Error("it is not a regular file");
    const directory = outside
      ? path.join(omegaFolder(), "undo-copies")
      : path.join(realpathSync(workspaceRoot), ...COPIES_DIR.split("/"));
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    if (realpathSync(directory) !== directory)
      throw new Error(`${outside ? directory : COPIES_DIR} is a link`);
    if (outside) dropOldCopies(directory);
    const time = new Date().toISOString().replace(/[:.]/gu, "-");
    const bytes = readFileSync(file);
    for (let count = 1; ; count += 1) {
      const name = `${time}${count === 1 ? "" : `-${count}`}-${path.basename(file)}`;
      try {
        writeFileSync(path.join(directory, name), bytes, { flag: "wx", mode: 0o600 });
        return outside ? path.join(directory, name) : `${COPIES_DIR}/${name}`;
      } catch (error) {
        // Another copy from the same millisecond has this name: it stays, and this one takes the next.
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
    }
  } catch (error) {
    throw new Error(
      `no copy of the file could be kept (${error instanceof Error ? error.message : String(error)})`,
    );
  }
}

/** Omega's own folder in the home of the person, with links followed. */
function omegaFolder(): string {
  const folder = path.resolve(process.env["OMEGA_HOME"]?.trim() || path.join(homedir(), ".omega"));
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  return realpathSync(folder);
}

function dropOldCopies(directory: string): void {
  for (const name of readdirSync(directory)) {
    // Only what this file named: the time comes first.
    if (!regExpTest(/^\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d+Z-/u, name)) continue;
    const copy = path.join(directory, name);
    const kept = lstatSync(copy, { throwIfNoEntry: false });
    if (kept?.isFile() === true && Date.now() - kept.mtimeMs > KEPT_OUTSIDE_MS)
      rmSync(copy, { force: true });
  }
}
