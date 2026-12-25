/**
 * Phase V slice 1 — file-backed persistence for scheduled tasks (so a schedule survives a restart). Reads/writes a
 * single JSON array at `<workspaceRoot>/.omega/scheduled-tasks.json`, matching the chat-memory store convention.
 * Only a missing file reads as empty; a corrupt one is quarantined as <file>.corrupt-<ts> (data kept) and recorded on lastCorruption.
 */
import { existsSync } from "node:fs";
import path from "node:path";
import { CorruptStoreFileError, readJsonFileOrQuarantine, writeFileAtomicSync } from "@omega/core";
import { directoryTrustAllowsRelaxations } from "./directory-trust.js";
import { InMemoryScheduledTaskStore, type ScheduledTask, type ScheduledTaskStore } from "./scheduler.js";

export function resolveScheduledTaskStorePath(workspaceRoot: string): string {
  return path.join(workspaceRoot, ".omega", "scheduled-tasks.json");
}

/**
 * Whether the workspace's own `.omega` stores (scheduled tasks, forged tools) may be read and acted on: only in a
 * folder the operator trusted (`directoryTrustAllowsRelaxations`, the one trust predicate: true only for a verified
 * `trusted` decision). A cloned repository can ship these files, so in an undecided or reduced folder, or one whose
 * trust log does not verify, nothing in them is loaded, run, fetched or mounted. Read fresh on every call.
 */
export function workspaceOmegaStoresTrusted(input: { readonly workspaceRoot: string; readonly env?: NodeJS.ProcessEnv }): boolean {
  return directoryTrustAllowsRelaxations({ workspaceRoot: input.workspaceRoot, env: input.env ?? process.env });
}

/** The one notice an untrusted folder with `.omega` scheduled tasks or forged tools gets, or undefined when it has none. */
export function workspaceOmegaWithheldNotice(workspaceRoot: string): string | undefined {
  const files = [resolveScheduledTaskStorePath(workspaceRoot), path.join(workspaceRoot, ".omega", "forged-tools.json")];
  if (!files.some((file) => existsSync(file))) return undefined;
  return "This folder has scheduled tasks or forged tools under .omega. Omega does not load them in a folder you have not trusted; trust it (/trust, or omega chat --trust-directory trusted) to load them.";
}

/** Session-only schedules for workspaces that are not trusted, by resolved root: not read from or written to `.omega`. */
const untrustedSessionSchedules = new Map<string, InMemoryScheduledTaskStore>();
/** What this process could not write, by file: new schedules and changed ones. They hold until the file takes them. */
const unsavedSchedules = new Map<string, readonly ScheduledTask[]>();

/**
 * The scheduled-task store a chat surface uses for `workspaceRoot`. In a trusted folder it is the workspace file
 * (`.omega/scheduled-tasks.json`); a schedule created in this process while the folder was not trusted is added to
 * the file once the folder is trusted. In any other folder it is a session-only store: the file is not read, so its
 * tasks do not fire and its monitors do not run, and nothing is written into it. A file that cannot be written loses
 * nothing of this process: `sayNotSaved` gets one line about it, and each later call tries again.
 */
export function workspaceScheduledTaskStore(workspaceRoot: string, env?: NodeJS.ProcessEnv, sayNotSaved?: (text: string) => void): ScheduledTaskStore {
  const key = path.resolve(workspaceRoot);
  if (!workspaceOmegaStoresTrusted({ workspaceRoot, env: env ?? process.env })) {
    let session = untrustedSessionSchedules.get(key);
    if (session === undefined) {
      session = new InMemoryScheduledTaskStore();
      untrustedSessionSchedules.set(key, session);
    }
    return session;
  }
  const filePath = resolveScheduledTaskStorePath(workspaceRoot);
  const file = new WorkspaceScheduledTaskStore(filePath, sayNotSaved);
  if (unsavedSchedules.has(filePath)) file.save(file.load());
  const session = untrustedSessionSchedules.get(key);
  if (session !== undefined) {
    const held = file.load();
    untrustedSessionSchedules.delete(key); // after the read: a file that could not be read keeps them for the next try
    const ids = new Set(held.map((task) => task.id));
    const carried = session.load().filter((task) => !ids.has(task.id));
    if (carried.length > 0) file.save([...held, ...carried]);
  }
  return file;
}

export class FileScheduledTaskStore implements ScheduledTaskStore {
  /** Set when the last load() found and quarantined a corrupt file. */
  lastCorruption?: CorruptStoreFileError;
  constructor(protected readonly file: string) {}

  load(): readonly ScheduledTask[] {
        let parsed: unknown;
    try {
      parsed = readJsonFileOrQuarantine(this.file);
    } catch (e) {
      if (!(e instanceof CorruptStoreFileError)) throw unreadable(e, this.file);
      this.lastCorruption = e; // moved aside, never overwritten; chat keeps running with an empty list
      return [];
    }
    return Array.isArray(parsed) ? (parsed as ScheduledTask[]) : [];
  }

  save(tasks: readonly ScheduledTask[]): void {
    this.write(tasks); // best-effort: a write failure must not crash the live session
  }

  /** Writes the file; the error when it could not. */
  protected write(tasks: readonly ScheduledTask[]): Error | undefined {
    try {
      // A blind overwrite must never destroy a corrupt file: quarantine it first, then write atomically.
      try { readJsonFileOrQuarantine(this.file); } catch (e) { if (!(e instanceof CorruptStoreFileError)) throw e; }
      writeFileAtomicSync(this.file, JSON.stringify(tasks, null, 2));
      return undefined;
    } catch (error) {
      return error instanceof Error ? error : new Error(String(error));
    }
  }
}

/** The file of a trusted folder, with what this process could not write to it on top. */
class WorkspaceScheduledTaskStore extends FileScheduledTaskStore {
  constructor(file: string, private readonly sayNotSaved?: (text: string) => void) {
    super(file);
  }

  override load(): readonly ScheduledTask[] {
    const unsaved = unsavedSchedules.get(this.file) ?? [];
    // By id, and all tasks of an id together: a file edited by hand can have an id twice.
    const left = new Map(unsaved.map(({ id }) => [id, unsaved.filter((task) => task.id === id)] as const));
    const ids = new Set(left.keys());
    const saved = super.load().flatMap((task) => {
      if (!ids.has(task.id)) return [task];
      const ours = left.get(task.id) ?? [];
      left.delete(task.id);
      return ours;
    });
    return [...saved, ...[...left.values()].flat()];
  }

  override save(tasks: readonly ScheduledTask[]): void {
    const problem = this.write(tasks);
    if (problem === undefined) {
      unsavedSchedules.delete(this.file);
      return;
    }
    const told = unsavedSchedules.has(this.file);
    const changed = new Set(tasks.filter(notIn(this.saved())).map((task) => task.id));
    unsavedSchedules.set(this.file, tasks.filter((task) => changed.has(task.id)));
    if (!told) this.sayNotSaved?.(`Schedules can not be saved in ${this.file} (${(problem as NodeJS.ErrnoException).code ?? problem.message}). New ones and changes hold for this chat only.`);
  }

  private saved(): readonly ScheduledTask[] {
    try {
      return super.load();
    } catch {
      return [];
    }
  }
}

function notIn(saved: readonly ScheduledTask[]): (task: ScheduledTask) => boolean {
  const known = new Set(saved.map((task) => JSON.stringify(task)));
  return (task) => !known.has(JSON.stringify(task));
}

/** The error of a file that is there and cannot be read, in words for the person whose schedules do not run. */
function unreadable(cause: unknown, file: string): Error {
  const reason = cause instanceof Error ? cause.message : String(cause);
  const where = reason.includes(file) ? "" : ` (${file})`; // some reasons, such as EISDIR, do not name the file
  const error = new ScheduledTasksUnreadableError(`the scheduled tasks can not be read: ${reason}${where}`, { cause });
  return Object.assign(error, { code: (cause as NodeJS.ErrnoException | undefined)?.code });
}

/** The scheduled-task file is there and cannot be read; the message names the reason and the file. */
export class ScheduledTasksUnreadableError extends Error {}
