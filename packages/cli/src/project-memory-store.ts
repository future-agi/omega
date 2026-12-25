/**
 * Opens a memory file a command names. A clear-text file of an earlier release that may not be encrypted now (project-data-gate.ts) is read as it is
 * and never written, so a run in a fresh clone or in CI still has its memory and the file that came with the repository stays the same. An encrypted
 * file that came with a folder nobody has trusted is used when the person named it or runs a command about it, as in 1.9.0, and one line says so; what
 * finds it by itself (a chat, a server, a mind directory from the environment) does not open it.
 */
import { existsSync } from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  createLocalUnifiedMind,
  createProvenanceStampingMemoryStore,
  FileMemoryStore,
  type OmegaUnifiedMind,
} from "@omega/core";
import { keepMemoryKeyInHome } from "./memory-home-key.js";
import {
  MemoryFileHeldError,
  MemoryFileReadOnlyError,
  memoryFileRefusal,
  type MemoryFileHeldUntil,
} from "./memory-file-problem.js";
import { memoryKeyFile, noteOwnMemoryKey, ownMemoryKeysCanBeNoted } from "./own-memory-keys.js";
import {
  closedMemoryNotice,
  dreamScheduleHeld,
  dreamScheduleNotice,
  foreignMemoryHold,
  foreignMemoryNotice,
  foreignMemoryRefusal,
  memoryLeadsOutside,
  memoryPlace,
  keyBelongsInHome,
  memoryEncryptionHold,
  memoryEncryptionHoldNotice,
  openMemoryKeyNotice,
  memoryHasNoKeyYet,
  type ProjectDataHold,
  withPath,
} from "./project-data-gate.js";
import { needsPlaintextMemoryMigration } from "./user-data-migration.js";

type FileMemoryStoreOptions = NonNullable<ConstructorParameters<typeof FileMemoryStore>[1]>;

/** Every public method of the store that changes its file. */
const WRITES = [
  "put",
  "update",
  "applyTemporalEnvelope",
  "applyConsolidationWrite",
  "delete",
  "redactMemoryOperations",
  "recordErasedIds",
  "forgetErasedIds",
  "createBlock",
  "updateBlock",
  "eraseBlock",
  "attachBlock",
  "detachBlock",
  "createLink",
  "deleteLink",
  "importPortableState",
  "restoreSnapshot",
] as const satisfies readonly (keyof FileMemoryStore)[];

/** A clear-text memory file that is read and never written. */
export class ReadOnlyMemoryFile extends FileMemoryStore {
  constructor(filePath: string, options: FileMemoryStoreOptions = {}) {
    super(filePath, { ...options, encryption: false, readLog: false });
  }

  /** Why this file is not written (memory-file-problem.ts). */
  fileRefusal(use: "read" | "write"): Error | undefined {
    return use === "write" ? new MemoryFileReadOnlyError() : undefined;
  }
  /** A snapshot, which an export is made from, without the line the store logs about it. */
  override async snapshot(
    options?: Parameters<FileMemoryStore["snapshot"]>[0],
  ): ReturnType<FileMemoryStore["snapshot"]> {
    const unlogged = Object.create(this, { flush: { value: async () => undefined } }) as this;
    return super.snapshot.call(unlogged, options);
  }
}
// `flush` is the store's own single way to its file: a write added later stops there.
for (const name of [...WRITES, "flush"])
  Object.defineProperty(ReadOnlyMemoryFile.prototype, name, {
    configurable: true,
    value: async (): Promise<never> => {
      throw new MemoryFileReadOnlyError();
    },
  });

/**
 * The store of a project's memory file, which asks whether the file may be used before every read and write until the answer is settled. While it may
 * not, nothing reaches the file and each call fails with the reason; a chat goes on with this same store once its folder is trusted. The key it makes
 * is written down as the person's own.
 */
export class ProjectMemoryFile extends FileMemoryStore {
  private readonly held: {
    readonly filePath: string;
    readonly env: NodeJS.ProcessEnv;
    readonly named: boolean;
    /** Takes the line about a key that was copied into the home; a chat says it itself, before this. */
    readonly say: (line: string) => void;
    keyLookedAt?: true;
    until?: MemoryFileHeldUntil | "open" | "no-key-yet";
    /** Where the file lay when the answer was "open": a link that leads elsewhere since then is a new question. */
    place?: string;
    hadNoKey?: true;
    makingKey?: true;
  };
  /** `named`: the person gave this file, so it stays in use whoever made its key. */
  constructor(
    filePath: string,
    env: NodeJS.ProcessEnv,
    options: FileMemoryStoreOptions = {},
    named = false,
    say: (line: string) => void = () => undefined,
  ) {
    super(filePath, options);
    this.held = { filePath, env, named, say };
    // An import, a restore or an erase makes the key before its write starts: it is written down then too.
    const { cipher } = this as unknown as {
      readonly cipher: { readyKey(create: boolean): Promise<unknown> };
    };
    const readyKey = cipher.readyKey.bind(cipher);
    cipher.readyKey = (create) =>
      create ? this.whenAllowed("flush", () => readyKey(true)) : readyKey(false);
  }
  /** Why this file is not used now, or undefined when it is. */
  fileRefusal(): Error | undefined {
    const { held } = this;
    if (held.makingKey) return undefined;
    const place = held.named ? undefined : memoryPlace(held.filePath);
    if (held.place !== place) delete held.keyLookedAt; // another file, with a key of its own
    if (held.until === undefined || ASKED_AGAIN.has(held.until) || held.place !== place)
      held.until = heldUntil(held.filePath, held.env);
    if (place === undefined) delete held.place;
    else held.place = place;
    if (held.named && held.until === "trusted-came-with-project") held.until = "open";
    if (held.until === "open") return undefined;
    if (held.until !== "no-key-yet") return new MemoryFileHeldError(held.until);
    held.hadNoKey = true;
    return undefined;
  }
  /** Runs one read or write of the file, or throws why it may not run now. */
  async whenAllowed(use: "load" | "flush", run: () => Promise<unknown>): Promise<unknown> {
    const { held } = this;
    let refusal = this.fileRefusal();
    // Another process that makes this folder's first memory at the same time writes its key down a moment after the key is there.
    for (let tries = 0; refusal !== undefined && held.hadNoKey && tries < 20; tries += 1) {
      await sleep(50);
      refusal = this.fileRefusal();
    }
    if (refusal !== undefined) {
      delete held.hadNoKey; // waited for once
      throw refusal;
    }
    if (held.keyLookedAt === undefined && !held.makingKey) {
      held.keyLookedAt = true;
      const line = await keepMemoryKeyInHome(held.filePath, held.env);
      if (line !== undefined) held.say(line);
    }
    if (use === "load" || held.makingKey || held.until !== "no-key-yet") return run();
    held.makingKey = true;
    try {
      return await run();
    } finally {
      const key = memoryKeyFile(held.filePath, held.env);
      if (key !== undefined) noteOwnMemoryKey(key, held.env);
      delete held.makingKey;
    }
  }
}
/** Not among them: a tracked clear-text file, which keeps its answer for the rest of the chat, so git is asked once. */
const ASKED_AGAIN: ReadonlySet<string> = new Set<MemoryFileHeldUntil | "no-key-yet">([
  "trusted",
  "trusted-came-with-project",
  "chat-restart",
  "no-key-yet",
]);
function heldUntil(
  filePath: string,
  env: NodeJS.ProcessEnv,
): MemoryFileHeldUntil | "open" | "no-key-yet" {
  if (!needsPlaintextMemoryMigration(filePath, env)) {
    if (foreignMemoryHold(filePath, env) !== undefined) return "trusted-came-with-project";
    return memoryHasNoKeyYet(filePath, env) ? "no-key-yet" : "open";
  }
  const hold = memoryEncryptionHold(path.resolve(filePath), env);
  if (hold === "folder-not-trusted") return "trusted";
  if (hold === undefined) return "chat-restart"; // trusted elsewhere, and nothing has encrypted the file yet
  return hold === "tracked-by-git" ? "next-start-tracked" : "next-start-git-cannot-tell";
}
// The store reads its file in `load` and writes it in `flush`, both private to it. A dream rollback writes past them: `/dream` asks `fileRefusal` first.
for (const name of ["load", "flush"] as const) {
  const { value } = Object.getOwnPropertyDescriptor(FileMemoryStore.prototype, name)!;
  Object.defineProperty(ProjectMemoryFile.prototype, name, {
    configurable: true,
    value: function (this: ProjectMemoryFile, ...args: unknown[]): Promise<unknown> {
      return this.whenAllowed(name, () =>
        (value as (...args: unknown[]) => Promise<unknown>).apply(this, args),
      );
    },
  });
}
/** What a chat, a run or a server has in place of a memory that could not be opened as it started: nothing here ever reaches the file. */
export class NoProjectMemory extends FileMemoryStore {
  /** Why there is none. */
  fileRefusal(): Error {
    return new Error(
      "Omega has no project memory here, because its folder, its file or its key could not be opened at the start.",
    );
  }
}
// As above: `load` and `flush` are the store's only ways to its file.
for (const name of ["load", "flush"])
  Object.defineProperty(NoProjectMemory.prototype, name, {
    configurable: true,
    value: async function (this: NoProjectMemory): Promise<never> {
      throw this.fileRefusal();
    },
  });
/** May this project's memory be used now? Undefined when it is opened as any other, else why it is only read (a clear-text file) or not opened at all. */
export function memoryFileHold(
  filePath: string,
  env: NodeJS.ProcessEnv = process.env,
): ProjectDataHold | undefined {
  return needsPlaintextMemoryMigration(filePath, env)
    ? memoryEncryptionHold(path.resolve(filePath), env)
    : foreignMemoryHold(filePath, env);
}

const saidUsed = new Set<string>();
/** The store of a memory that came with the project, for a person who asked for it: opened as in 1.9.0, with one line on stderr. A clear-text one is only read. */
function openForeignMemory(filePath: string, options?: FileMemoryStoreOptions): FileMemoryStore {
  const file = path.resolve(filePath);
  if (!saidUsed.has(file))
    process.stderr.write(`${foreignMemoryNotice(filePath, "used-as-asked")}\n`);
  saidUsed.add(file);
  return needsPlaintextMemoryMigration(filePath)
    ? new ReadOnlyMemoryFile(filePath, options)
    : new FileMemoryStore(filePath, options);
}
const sayOnStderr = (line: string): void => void process.stderr.write(`${line}\n`);
/** Says once that a memory is not used because of its key file, for a command that would go on without a word. Its key may be copied into the home when it is opened; that is said then. */
function sayOpenKey(filePath: string): void {
  if (ownMemoryKeysCanBeNoted(process.env) && keyBelongsInHome(filePath)) return;
  const line = openMemoryKeyNotice(filePath);
  if (line === undefined || saidUsed.has(path.resolve(filePath))) return;
  process.stderr.write(`${line}\n`);
  saidUsed.add(path.resolve(filePath)); // so nothing says that it is used
}
/**
 * The store of a memory file for a command about it; a file that is only read is opened so without a word (`omega memory` has said it by then).
 * `asked` is false for a command that hands the memory to a model and was given no file: it refuses, before anything is read, a memory that waits for
 * the trust of its folder. One that cannot be opened gives a command about it the system's own error, and a model nothing.
 */
export function openMemoryFile(
  filePath: string,
  options?: FileMemoryStoreOptions,
  asked = true,
): FileMemoryStore {
  if (closedMemoryNotice(filePath) !== undefined)
    return new (asked ? FileMemoryStore : NoProjectMemory)(filePath, options);
  const hold = memoryFileHold(filePath);
  if (hold === "came-with-project") {
    if (!asked)
      throw new MemoryFileHeldError("trusted-came-with-project", foreignMemoryRefusal(filePath));
    return openForeignMemory(filePath, options);
  }
  return hold === undefined
    ? new ProjectMemoryFile(filePath, process.env, options, asked, sayOnStderr)
    : new ReadOnlyMemoryFile(filePath, options);
}

/**
 * Ends `omega memory <command>` when it would take the project's memory at `filePath` by itself and a link that came with a project nobody has trusted
 * leads there: neither read nor changed. Not when the person named what it works on: `--root` for `team`, a file for `event-log`, else `--store`.
 */
export function refuseMemoryBehindProjectLink(
  command: string,
  args: readonly string[],
  filePath: string,
): void {
  const isTeam = command === "team";
  const flag = isTeam ? "--root" : "--store";
  if (command === "event-log" || args.some((arg) => arg === flag || arg.startsWith(`${flag}=`)))
    return;
  if (isTeam && (args.length === 0 || args[0] === "help")) return;
  const root = path.dirname(path.resolve(filePath));
  const target = isTeam ? path.join(root, "memory-service", "events.jsonl") : filePath;
  if (!memoryLeadsOutside(target)) return;
  const way = isTeam ? withPath(flag, root) : undefined;
  throw new MemoryFileHeldError(
    "trusted-came-with-project",
    foreignMemoryRefusal(target, process.env, way),
  );
}

/** {@link openMemoryFile} for a command that takes `--memory-store`: one line on stderr when the file is only read, or cannot be opened and is not used. */
export function openNamedMemoryFile(
  filePath: string,
  options?: FileMemoryStoreOptions,
): FileMemoryStore {
  const closed = closedMemoryNotice(filePath);
  if (closed !== undefined) {
    sayOnStderr(closed);
    return new NoProjectMemory(filePath, options);
  }
  const hold = memoryFileHold(filePath);
  if (hold !== undefined && hold !== "came-with-project")
    process.stderr.write(`${memoryEncryptionHoldNotice(filePath, hold, "read-only")}\n`);
  return openMemoryFile(filePath, options);
}

/** Whether the dream schedule beside the memory file waits for the folder's trust, said in one line. */
function heldSchedule(memoryStorePath: string): boolean {
  const held = dreamScheduleHeld(memoryStorePath);
  if (held) process.stderr.write(`${dreamScheduleNotice(memoryStorePath)}\n`);
  return held;
}
/**
 * The mind in `mindDir` with its memory opened as any project's memory is. `named`: the person gave the directory on the command line. One that comes
 * from the environment is undefined, said in one line, while its memory waits for the folder's trust or cannot be opened.
 */
export function openMind(mindDir: string, named: boolean): OmegaUnifiedMind | undefined {
  const file = path.join(mindDir, "memory.json");
  const closed = closedMemoryNotice(file);
  if (closed !== undefined) {
    sayOnStderr(closed);
    return named ? mindWith(mindDir, new NoProjectMemory(file, { graph: true })) : undefined;
  }
  const foreign = foreignMemoryHold(file) !== undefined;
  if (foreign && !named) {
    process.stderr.write(
      `${foreignMemoryNotice(file, "not-used", process.env, `name it with \`--mind-dir\` (\`omega web\`)${memoryLeadsOutside(file) ? "" : " or give its key in OMEGA_MEMORY_FILE_KEY"}`)}\n`,
    );
    return undefined;
  }
  sayOpenKey(file);
  const memory = foreign
    ? openForeignMemory(file, { graph: true })
    : new ProjectMemoryFile(file, process.env, { graph: true }, named, sayOnStderr);
  return mindWith(mindDir, memory);
}
function mindWith(mindDir: string, memory: FileMemoryStore): OmegaUnifiedMind {
  return {
    ...createLocalUnifiedMind(mindDir),
    memory: createProvenanceStampingMemoryStore(memory, { source: "unified-mind" }),
  };
}
/**
 * What `omega serve` is started with when its memory file is only read or came with the project: the store, and no background dreaming, which rewrites
 * the file and which the project's own schedule would start.
 */
export function heldServeMemory(
  projectPath: string,
  memoryStorePath: string | undefined,
): {
  readonly projectMemory?: FileMemoryStore;
  readonly memoryDreaming?: { readonly enabled: false };
} {
  if (memoryStorePath !== undefined) {
    const closed = closedMemoryNotice(memoryStorePath) !== undefined;
    const named = closed ? "closed" : memoryFileHold(memoryStorePath);
    if (!closed) sayOpenKey(memoryStorePath);
    const projectMemory = openNamedMemoryFile(memoryStorePath, { graph: true });
    return named !== undefined || heldSchedule(memoryStorePath)
      ? { projectMemory, memoryDreaming: { enabled: false } }
      : { projectMemory };
  }
  // Without `--memory-store` only a saved dream schedule opens the project's own memory file.
  const own = path.join(projectPath, ".omega", "memory.json");
  const scheduled = existsSync(`${own}.dream-schedule.json`);
  const hold = scheduled ? memoryFileHold(own) : undefined;
  if (scheduled && hold === undefined) sayOpenKey(own);
  if (hold === undefined) return heldSchedule(own) ? { memoryDreaming: { enabled: false } } : {};
  process.stderr.write(
    `${hold === "came-with-project" ? foreignMemoryNotice(own, "not-used", process.env, memoryLeadsOutside(own) ? undefined : "give its key in OMEGA_MEMORY_FILE_KEY") : memoryEncryptionHoldNotice(own, hold, "not-used")}\n`,
  );
  return { memoryDreaming: { enabled: false } };
}

/** {@link heldServeMemory}, after the key of the project's own memory was copied into the home when it belongs there: the server opens that file itself. */
export async function serveMemory(
  projectPath: string,
  memoryStorePath: string | undefined,
): Promise<ReturnType<typeof heldServeMemory>> {
  const own = path.join(projectPath, ".omega", "memory.json");
  if (memoryStorePath === undefined && existsSync(`${own}.dream-schedule.json`)) {
    const line = await keepMemoryKeyInHome(own, process.env);
    if (line !== undefined) sayOnStderr(line);
  }
  return heldServeMemory(projectPath, memoryStorePath);
}
/** Before work that starts outside the store (a receipt, an image, a whole-file restore): refuses when the file is only read. */
export function requireWritableMemory(store: object): void {
  const refusal = memoryFileRefusal(store, "write");
  if (refusal !== undefined) throw refusal;
}
