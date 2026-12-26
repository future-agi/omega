/**
 * What a yes to a command opens: exactly the files outside the open folder that stood on the card, for exactly this one run.
 * Without it the system refuses the write all the same, and the yes would mean nothing.
 */
import { closeSync, fstatSync, lstatSync, openSync, realpathSync, unlinkSync } from "node:fs";
import type { SandboxRunCommand } from "@omega/core";
import { isPlainOwnFile, type OpenedFile } from "./refused-anyway.js";
import { type AskedSandbox, runKey } from "./unfinished-line.js";

const OPENED_FILES: symbol = Symbol.for("omega.sandbox.opened-files");
const VALID_FOR_MS = 5 * 60_000;

interface Waiting {
  readonly until: number;
  readonly files: readonly OpenedFile[];
}

/** The files that wait for their run, by sandbox and line. In this process's memory only. */
const waiting = new WeakMap<object, Map<string, Waiting[]>>();

/** The next run of `command` may write `files`. A sandbox that does not say which one it is gets nothing: false. */
export function openForNextRun(
  sandbox: object,
  command: SandboxRunCommand,
  files: readonly OpenedFile[],
): boolean {
  const { lines, primaryRoot } = sandbox as Partial<AskedSandbox>;
  if (lines === undefined || primaryRoot === undefined || files.length === 0) return false;
  const all = waiting.get(lines) ?? new Map<string, Waiting[]>();
  waiting.set(lines, all);
  const key = runKey(command, primaryRoot);
  all.set(key, [...(all.get(key) ?? []), { until: Date.now() + VALID_FOR_MS, files }]);
  return true;
}

/** Lines that were refused once and not asked about, by sandbox. In this process's memory only. */
const refusedOnce = new WeakMap<object, Set<string>>();

/** Whether `command` comes for the first time. A sandbox that does not say which one it is: always. */
export function comesFirst(sandbox: object, command: SandboxRunCommand): boolean {
  const { lines, primaryRoot } = sandbox as Partial<AskedSandbox>;
  if (lines === undefined || primaryRoot === undefined) return true;
  const all = refusedOnce.get(lines) ?? new Set<string>();
  refusedOnce.set(lines, all);
  const key = runKey(command, primaryRoot);
  return all.size !== all.add(key).size;
}

function filesFor(sandbox: AskedSandbox, command: SandboxRunCommand): readonly OpenedFile[] {
  const all = waiting.get(sandbox.lines);
  if (all === undefined || all.size === 0) return [];
  const key = runKey(command, sandbox.primaryRoot);
  const [first, ...others] = (all.get(key) ?? []).filter(({ until }) => until > Date.now());
  if (others.length === 0) all.delete(key);
  else all.set(key, others);
  return first?.files ?? [];
}

/** A file that Omega made so that the system can open it. */
interface Made {
  readonly file: string;
  readonly ino: bigint;
  readonly dev: bigint;
  readonly mtimeNs: bigint;
}

/**
 * Whether the command may write there now. On Linux only a file that is there can be opened, so it is made, empty. What is no
 * plain file any more, or a link, stays closed: the command then fails there as without a yes.
 */
function open({ file, mode = 0o666 }: OpenedFile, made: Made[]): Opened | undefined {
  try {
    const found = lstatSync(file, { bigint: true, throwIfNoEntry: false });
    if (found !== undefined)
      return isPlainOwnFile(found) && realpathSync(file) === file ? opened(file, found) : undefined;
    if (process.platform !== "linux") return { file, id: undefined };
    const at = openSync(file, "wx", mode);
    try {
      const { ino, dev, mtimeNs } = fstatSync(at, { bigint: true });
      made.push({ file, ino, dev, mtimeNs });
      return realpathSync(file) === file ? opened(file, { ino, dev }) : undefined;
    } finally {
      closeSync(at);
    }
  } catch {
    return undefined;
  }
}

/** What the sandbox gets: the file by its device and number too. Its name can stand for another one a moment later. */
interface Opened {
  readonly file: string;
  /** Undefined for one that is not there yet, which only Linux makes. */
  readonly id: string | undefined;
}
const opened = (file: string, { dev, ino }: Pick<Made, "dev" | "ino">): Opened => ({
  file,
  id: `${dev}:${ino}`,
});

/** Takes an empty file away again that Omega made and the command has not touched. Whether it did. */
function closeUntouched({ file, ino, dev, mtimeNs }: Made): boolean {
  try {
    const now = lstatSync(file, { bigint: true });
    if (
      now.isFile() &&
      now.size === 0n &&
      now.ino === ino &&
      now.dev === dev &&
      now.mtimeNs === mtimeNs
    ) {
      unlinkSync(file);
      return true;
    }
  } catch {
    // It is gone, or somebody else's by now.
  }
  return false;
}

/** A command that only looked whether the file is there (`test -e`) saw it, and must not leave the belief that it was written. */
const notWritten = (file: string): string =>
  `omega: the command did not write "${file}". Omega had made it empty, so that the command may write it, and has taken it away again.\n`;

/** Runs `command` with the files open that a yes to it has opened. */
export async function withOpenedFiles<
  T extends SandboxRunCommand,
  R extends { readonly stderr: string },
>(
  sandbox: AskedSandbox,
  command: SandboxRunCommand,
  changed: T,
  run: (command: T) => Promise<R>,
): Promise<R> {
  const files = filesFor(sandbox, command);
  if (files.length === 0) return run(changed);
  const made: Made[] = [];
  const all = files.flatMap((file) => open(file, made) ?? []);
  let untouched: readonly Made[] = [];
  let result: R;
  try {
    result = await run(
      all.length === 0 ? changed : Object.assign({ ...changed }, { [OPENED_FILES]: all }),
    );
  } finally {
    untouched = made.filter(closeUntouched);
  }
  if (untouched.length === 0) return result;
  const said = result.stderr === "" || result.stderr.endsWith("\n") ? "" : "\n";
  return {
    ...result,
    stderr: `${result.stderr}${said}${untouched.map(({ file }) => notWritten(file)).join("")}`,
  };
}
