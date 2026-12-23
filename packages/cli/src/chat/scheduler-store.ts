/**
 * Phase V slice 1 — file-backed persistence for scheduled tasks (so a schedule survives a restart). Reads/writes a
 * single JSON array at `<workspaceRoot>/.omega/scheduled-tasks.json`, matching the chat-memory store convention.
 * Only a missing file reads as empty; a corrupt one is quarantined as <file>.corrupt-<ts> (data kept) and recorded on lastCorruption.
 */
import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { CorruptStoreFileError, readJsonFileOrQuarantine, withFileLockSync, writeFileAtomicSync } from "@omega/core";
import { ownField } from "../own-fields.js";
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

/**
 * The scheduled-task store a chat surface uses for `workspaceRoot`. In a trusted folder it is the workspace file
 * (`.omega/scheduled-tasks.json`); a schedule created in this process while the folder was not trusted is added to
 * the file once the folder is trusted. In any other folder it is a session-only store: the file is not read, so its
 * tasks do not fire and its monitors do not run, and nothing is written into it.
 */
export function workspaceScheduledTaskStore(workspaceRoot: string, env?: NodeJS.ProcessEnv, userId?: string): ScheduledTaskStore {
  return userScheduledTaskStore(folderScheduledTaskStore(workspaceRoot, env), userId);
}

/**
 * The tasks a chat of `userId` (undefined: a chat without `--user`) may see and run: its own, and those that name no user.
 * A save keeps every task it does not show, or that another chat added since, as the store holds it now. It gives a new task the chat's user, and leaves
 * every other task with the user it had. A task this store has shown or saved and the file no longer holds was erased by somebody, so a save does not
 * write it again.
 */
export function userScheduledTaskStore(inner: ScheduledTaskStore, userId: string | undefined): ScheduledTaskStore {
  const ownerOf = (task: ScheduledTask): string | undefined => ownField(task, "userId");
  const shown = (task: ScheduledTask): boolean => ownerOf(task) === undefined || ownerOf(task) === userId;
  /** By id, the user of each task this store has shown or saved. The copy a scheduler keeps of a task it made names no user. */
  const known = new Map<string, string | undefined>();
  const seen = (tasks: readonly ScheduledTask[]): readonly ScheduledTask[] => { for (const task of tasks) known.set(task.id, ownerOf(task)); return tasks; };
  /** What to write for `tasks`: all of it, and the part that is this chat's to change. */
  const next = (tasks: readonly ScheduledTask[], held: readonly ScheduledTask[] | undefined): { readonly all: readonly ScheduledTask[]; readonly own: readonly ScheduledTask[] } => {
    const there = new Map(held?.map((task) => [task.id, task] as const)), saved = new Set(tasks.map((task) => task.id));
    const kept = held === undefined ? tasks : tasks.filter((task) => there.has(task.id) || !known.has(task.id));
    const own = kept.map((task) => {
      if (ownerOf(task) !== undefined) return task;
      const same = there.get(task.id), owner = same !== undefined ? ownerOf(same) : known.has(task.id) ? known.get(task.id) : userId;
      return owner === undefined ? task : { ...task, userId: owner };
    });
    return { all: [...(held ?? []).filter((task) => !shown(task) || (!known.has(task.id) && !saved.has(task.id))), ...own], own };
  };
  return {
    load: () => seen(inner.load().filter(shown)),
    save: (tasks) => {
      let own: readonly ScheduledTask[] = [];
      const edit = (held: readonly ScheduledTask[] | undefined): readonly ScheduledTask[] => { const made = next(tasks, held); own = made.own; return made.all; };
      try {
        if (inner instanceof FileScheduledTaskStore) inner.change(edit);
        else inner.save(edit(inner.load()));
      } catch {
        // No lock to be had: better written without one than not at all. That write can fail without a word, and only a task that is in the file is known.
        inner.save(edit(inner.load()));
        const written = new Set(inner.load().map((task) => task.id));
        own = own.filter((task) => written.has(task.id));
      }
      seen(own);
    }
  };
}

function folderScheduledTaskStore(workspaceRoot: string, env?: NodeJS.ProcessEnv): ScheduledTaskStore {
  const key = path.resolve(workspaceRoot);
  if (!workspaceOmegaStoresTrusted({ workspaceRoot, env: env ?? process.env })) {
    let session = untrustedSessionSchedules.get(key);
    if (session === undefined) {
      session = new InMemoryScheduledTaskStore();
      untrustedSessionSchedules.set(key, session);
    }
    return session;
  }
  const file = new FileScheduledTaskStore(resolveScheduledTaskStorePath(workspaceRoot));
  const session = untrustedSessionSchedules.get(key);
  if (session !== undefined) {
    untrustedSessionSchedules.delete(key);
    const held = file.load();
    const ids = new Set(held.map((task) => task.id));
    const carried = session.load().filter((task) => !ids.has(task.id));
    if (carried.length > 0) file.save([...held, ...carried]);
  }
  return file;
}

export class FileScheduledTaskStore implements ScheduledTaskStore {
  /** Set when the last load() found and quarantined a corrupt file. */
  lastCorruption?: CorruptStoreFileError;
  constructor(private readonly file: string) {}

  load(): readonly ScheduledTask[] {
        let parsed: unknown;
    try {
      parsed = readJsonFileOrQuarantine(this.file);
    } catch (e) {
      if (!(e instanceof CorruptStoreFileError)) throw e;
      this.lastCorruption = e; // moved aside, never overwritten; chat keeps running with an empty list
      return [];
    }
    return Array.isArray(parsed) ? (parsed as ScheduledTask[]) : [];
  }

  /**
   * Read the tasks and write what `edit` makes of them, under a lock, so that what another process saves meanwhile is not lost. `edit` gets undefined when
   * there is no file or it could not be read (it is then moved aside), and returns undefined to write nothing. Throws when the file cannot be written.
   */
  change(edit: (held: readonly ScheduledTask[] | undefined) => readonly ScheduledTask[] | undefined): void {
    mkdirSync(path.dirname(this.file), { recursive: true });
    withFileLockSync(`${this.file}.lock`, () => {
      let held: unknown;
      try { held = readJsonFileOrQuarantine(this.file); } catch (e) {
        if (!(e instanceof CorruptStoreFileError)) throw e;
        this.lastCorruption = e;
      }
      const tasks = edit(Array.isArray(held) ? (held as ScheduledTask[]) : undefined);
      if (tasks !== undefined) writeFileAtomicSync(this.file, JSON.stringify(tasks, null, 2));
    }, { timeoutMs: 2_000 });
  }
  save(tasks: readonly ScheduledTask[]): void {
    try {
      // A blind overwrite must never destroy a corrupt file: quarantine it first, then write atomically.
      try { readJsonFileOrQuarantine(this.file); } catch (e) { if (!(e instanceof CorruptStoreFileError)) throw e; }
      writeFileAtomicSync(this.file, JSON.stringify(tasks, null, 2));
    } catch {
      // Persistence is best-effort — a write failure must not crash the live session.
    }
  }
}
