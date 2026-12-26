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
import { InMemoryScheduledTaskStore, isActiveScheduledTask, isUsableScheduledTask, type ScheduledTask, type ScheduledTaskStore } from "./scheduler.js";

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

/**
 * Schedules that only this process knows, by resolved root: all of a folder that is not trusted (not read from or
 * written to `.omega`), and the new ones that the file of a trusted folder did not take (`keep`).
 */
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
 * The tasks a chat of `userId` (undefined: a chat without `--user`) may see and change: its own, and those that name no
 * user. A change keeps the tasks it does not show. A new task gets the chat's user, and every other task keeps the user
 * it had. A task this store has shown and the file no longer holds was erased by somebody, so a change does not write it
 * again; but when the file itself is gone or was moved aside as broken, the tasks an open chat last saw are used and
 * written again with its next change.
 */
export function userScheduledTaskStore(inner: ScheduledTaskStore, userId: string | undefined): ScheduledTaskStore {
  const ownerOf = (task: ScheduledTask): string | undefined => ownField(task, "userId");
  const shown = (task: ScheduledTask): boolean => ownerOf(task) === undefined || ownerOf(task) === userId;
  /** By id, the user of each task this store has seen in the file. The copy a scheduler keeps of a task it made names no user. */
  const known = new Map<string, string | undefined>();
  let last: readonly ScheduledTask[] = [];
  const see = (held: readonly ScheduledTask[]): readonly ScheduledTask[] => {
    last = held.filter(shown);
    for (const task of last) known.set(task.id, ownerOf(task));
    return last;
  };
  const fileGone = (): boolean => inner instanceof FileScheduledTaskStore && inner.gone;
  /** What this chat shows of the tasks just read. */
  const visible = (held: readonly ScheduledTask[]): readonly ScheduledTask[] => fileGone() ? last : see(held);
  const update = (change: (tasks: readonly ScheduledTask[]) => readonly ScheduledTask[]): readonly ScheduledTask[] | undefined => {
    let changed = true;
    const stored = inner.update((held) => {
      const mine = visible(held);
      const made = change(mine);
      changed = made !== mine;
      if (!changed) return held;
      const there = new Map(held.map((task) => [task.id, task] as const));
      const kept = fileGone() ? made : made.filter((task) => there.has(task.id) || !known.has(task.id));
      const own = kept.map((task) => {
        if (ownerOf(task) !== undefined) return task;
        const same = there.get(task.id);
        const owner = same !== undefined ? ownerOf(same) : known.has(task.id) ? known.get(task.id) : userId;
        return owner === undefined ? task : { ...task, userId: owner };
      });
      return [...held.filter((task) => !shown(task)), ...own];
    });
    if (stored === undefined) return undefined;
    return changed ? see(stored) : last;
  };
  return {
    load: () => visible(inner.load()),
    save: (tasks) => {
      const saved = new Set(tasks.map((task) => task.id));
      const seen = new Set(known.keys());
      // Another chat may have added a task since `tasks` was read: it stays.
      update((stored) => [...stored.filter((task) => !seen.has(task.id) && !saved.has(task.id)), ...tasks]);
    },
    update,
    get problem() { return inner.problem ?? ""; },
    get skipped() { return inner.skipped ?? 0; },
    onlyHere: (id) => inner.onlyHere?.(id) === true,
    keep: (task) => inner.keep?.(userId === undefined || ownerOf(task) !== undefined ? task : { ...task, userId }) === true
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
  return new TrustedFolderScheduledTaskStore(key, env ?? process.env);
}

/**
 * What a chat says when it closes with tasks that only it holds, or undefined when it holds none. A folder that was
 * trusted meanwhile gets them in its file first, so they are not lost.
 */
export function droppedSchedulesNotice(workspaceRoot: string, env?: NodeJS.ProcessEnv): string | undefined {
  const key = path.resolve(workspaceRoot);
  if (!untrustedSessionSchedules.has(key)) return undefined;
  const store = folderScheduledTaskStore(workspaceRoot, env);
  const trusted = store instanceof TrustedFolderScheduledTaskStore;
  if (trusted) store.carry();
  const count = untrustedSessionSchedules.get(key)?.load().filter(isActiveScheduledTask).length ?? 0;
  if (count === 0) return undefined;
  return `${count} scheduled task${count === 1 ? "" : "s"} will not run: ${trusted
    ? "Omega could not write .omega/scheduled-tasks.json."
    : "in a folder you have not trusted, schedules end with the chat. To keep schedules, trust the folder first (/trust, or omega chat --trust-directory trusted)."}`;
}

/** The lock is held for one read and one write. Waiting blocks the chat's own thread, so give up well before that shows, and take over a lock
 * that is older than any such read and write. */
const STORE_LOCK = { timeoutMs: 2_000, staleMs: 4_000 };

export class FileScheduledTaskStore implements ScheduledTaskStore {
  /** Set when the last load() found and quarantined a corrupt file. */
  lastCorruption?: CorruptStoreFileError;
  /** Entries the last load() left out because they are not usable tasks (`isUsableScheduledTask`). */
  skipped = 0;
  /** Why the last update() was not written. */
  problem = "";
  /** The last read found no file, or moved a broken one aside. */
  gone = false;
  constructor(private readonly file: string) {}

  load(): readonly ScheduledTask[] {
    const { tasks, unusable } = this.read();
    this.skipped = unusable.length;
    return tasks;
  }

  private read(): { readonly tasks: readonly ScheduledTask[]; readonly unusable: readonly unknown[] } {
    let parsed: unknown;
    try {
      parsed = readJsonFileOrQuarantine(this.file);
      this.gone = !Array.isArray(parsed);
    } catch (e) {
      if (!(e instanceof CorruptStoreFileError)) throw unreadable(e, this.file);
      this.lastCorruption = e; // moved aside, never overwritten; chat keeps running with an empty list
      this.gone = true;
      return { tasks: [], unusable: [] };
    }
    const entries: readonly unknown[] = Array.isArray(parsed) ? parsed : [];
    return { tasks: entries.filter(isUsableScheduledTask), unusable: entries.filter((entry) => !isUsableScheduledTask(entry)) };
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
    }, STORE_LOCK);
  }

  save(tasks: readonly ScheduledTask[]): void {
    this.update(() => tasks);
  }

  update(change: (tasks: readonly ScheduledTask[]) => readonly ScheduledTask[]): readonly ScheduledTask[] | undefined {
    try {
      mkdirSync(path.dirname(this.file), { recursive: true });
      return withFileLockSync(`${this.file}.lock`, () => { // the lock change() takes
        // A write must never destroy a corrupt file: read() quarantines it first, then this writes atomically.
        // Entries load() leaves out stay in the file for whoever wrote them.
        const { tasks, unusable } = this.read();
        const next = change(tasks);
        if (next !== tasks) writeFileAtomicSync(this.file, JSON.stringify([...next, ...unusable], null, 2));
        return next;
      }, STORE_LOCK);
    } catch (error) {
      this.problem = `Omega cannot save .omega/scheduled-tasks.json (${whyNotSaved(error)})`;
      return undefined; // a write failure must not crash the live session; the caller decides what it means
    }
  }
}

function whyNotSaved(error: unknown): string {
  const { code, message } = error as NodeJS.ErrnoException;
  if (code === "ENOSPC" || code === "EDQUOT") return "the disk is full";
  if (code === "EROFS") return "the disk is read-only";
  if (code === "EACCES" || code === "EPERM") return "no permission for it";
  return code ?? (message.startsWith("Timed out") ? "another Omega window is using it" : "it could not be written");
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

/** How long the file is left alone after this process's tasks could not be written into it. */
const CARRY_RETRY_MS = 30_000;
const carryFailed = new Map<string, { readonly at: number; readonly problem: string }>();

/**
 * The file of a trusted folder, with the tasks this process made before the folder was trusted or while the file could
 * not be written. They go into the file with the first write that works. Until then only this window lists and runs
 * them; a task of the file is not changed without being written.
 */
class TrustedFolderScheduledTaskStore extends FileScheduledTaskStore {
  private session: InMemoryScheduledTaskStore | undefined;
  constructor(private readonly folder: string, private readonly env: NodeJS.ProcessEnv) {
    super(resolveScheduledTaskStorePath(folder));
    this.session = untrustedSessionSchedules.get(folder);
  }

  override load(): readonly ScheduledTask[] {
    const failed = this.failedNow();
    if (failed === undefined) this.carry();
    else this.problem ||= failed.problem;
    return this.withHeld(super.load());
  }

  /** Write the tasks of this process into the file now. */
  carry(): void {
    if (this.held().length > 0) this.write((tasks) => tasks);
  }

  override update(change: (tasks: readonly ScheduledTask[]) => readonly ScheduledTask[]): readonly ScheduledTask[] | undefined {
    // No longer trusted: the scheduler that took a run from the file still takes its mark off, and the tasks held here stay here.
    if (this.held().length === 0 || !this.trusted()) return super.update(change);
    if (this.failedNow() === undefined) return this.write(change) ?? this.changeHeld(change);
    return this.changeHeld(change) ?? this.write(change);
  }

  onlyHere(id: string): boolean {
    return this.held().some((task) => task.id === id);
  }

  keep(task: ScheduledTask): boolean {
    if (this.session === undefined) untrustedSessionSchedules.set(this.folder, this.session = new InMemoryScheduledTaskStore());
    this.session.update((tasks) => [...tasks, task]);
    carryFailed.set(this.folder, { at: Date.now(), problem: this.problem });
    return true;
  }

  private write(change: (tasks: readonly ScheduledTask[]) => readonly ScheduledTask[]): readonly ScheduledTask[] | undefined {
    // The person can have stopped trusting the folder since: then nothing of this chat goes into it.
    if (!this.trusted()) return undefined;
    const saved = super.update((tasks) => change(this.withHeld(tasks)));
    if (saved === undefined) carryFailed.set(this.folder, { at: Date.now(), problem: this.problem });
    else {
      this.session?.save([]);
      carryFailed.delete(this.folder);
    }
    return saved;
  }

  /** A change of tasks that only this process knows, made without the file; undefined when it changes others too. */
  private changeHeld(change: (tasks: readonly ScheduledTask[]) => readonly ScheduledTask[]): readonly ScheduledTask[] | undefined {
    let all: readonly ScheduledTask[];
    try { all = this.withHeld(super.load()); } catch { return undefined; }
    const next = change(all);
    const others = (tasks: readonly ScheduledTask[]) => tasks.filter((task) => !this.onlyHere(task.id));
    const before = new Set(others(all));
    const after = others(next);
    if (after.length !== before.size || after.some((task) => !before.has(task))) return undefined;
    this.session?.save(next.filter((task) => this.onlyHere(task.id)));
    return next;
  }

  private trusted(): boolean {
    return workspaceOmegaStoresTrusted({ workspaceRoot: this.folder, env: this.env });
  }

  private failedNow(): { readonly problem: string } | undefined {
    const failed = carryFailed.get(this.folder);
    return failed !== undefined && Math.abs(Date.now() - failed.at) < CARRY_RETRY_MS ? failed : undefined;
  }

  private held(): readonly ScheduledTask[] {
    return this.session?.load() ?? [];
  }

  private withHeld(stored: readonly ScheduledTask[]): readonly ScheduledTask[] {
    const ids = new Set(stored.map((task) => task.id));
    const held = this.held().filter((task) => !ids.has(task.id));
    if (held.length === 0) return stored;
    this.gone = false; // these tasks are what this folder has, also without a file
    return [...stored, ...held];
  }
}
