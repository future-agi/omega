/**
 * @module sandbox-temp-directory
 *
 * A temp directory of its own for each {@link LocalSandbox}, so that sandboxes running at the same
 * time on one machine stop reading and replacing each other's temp files.
 *
 * ## Why this module exists
 *
 * A local command used to get the host's `TMPDIR`, `TMP` and `TEMP` (or none, which on macOS and Linux
 * means `/tmp`). Two sandboxes running at once therefore shared one temp directory. That matters to
 * programs that put a file there under a fixed name, such as a script that writes `$TMPDIR/out.json` or
 * a tool that keeps a cache or lock file under `os.tmpdir()`: the two commands read and replace one
 * file. In the LAB benchmark runs (2026-10-19) concurrent rollouts wrote the same names there,
 * `term-sheet.txt` and `credit-agreement.txt` among them, and one smoke run left 28 files behind on the
 * VM. Under shell confinement the shared temp tree was also writable, so a confined command could write
 * into another sandbox's root when both roots sat under `os.tmpdir()`.
 *
 * ## What it does, and what it cannot do
 *
 * - **`private` is the default: each sandbox gets a directory**, `<os temp dir>/omega-tmp-XXXXXX`, made
 *   by `mkdtemp` (mode 0700) the first time one of its commands needs it. `TMPDIR`, `TMP` and `TEMP` point at it for
 *   every command, except a variable that the policy's `env`, its `secretEnv` or the command's own
 *   `env` sets: that one keeps its value. `release()` (the sandbox's `dispose()`) deletes the
 *   directory, and the next command gets a new one. When the process exits, it deletes every directory
 *   still held, so a sandbox nobody disposed leaves nothing behind either. A process that ends without
 *   `exit` (a signal it does not handle, or a test runner tearing down its workers) can call
 *   {@link releaseSandboxTempDirectories} first; the shared vitest setup does after each test file.
 * - **`shared` is the opt-out**: the host's temp variables pass through, as they did before this
 *   module existed, and under shell confinement the shared temp directories stay writable.
 * - **On Linux without a per-user runtime directory, `private` keeps the host's variables.** When a
 *   command gets no `XDG_RUNTIME_DIR` and `/run/user/<uid>` is not this user's, rootless podman keeps
 *   its runtime directory, pause process and container state under `TMPDIR`. Measured with podman
 *   4.9.3: under a private `TMPDIR` it started a second pause process that outlived the sandbox, could
 *   not `exec` into the user's running container, and, where podman was first used inside the sandbox,
 *   pinned its database to the sandbox's directory, so `dispose()` orphaned the container the sandbox
 *   had started. Such a command gets the host's temp variables, and {@link SandboxTempDirectory.describe}
 *   says why. An `XDG_RUNTIME_DIR` in the policy's `env`, the one the user's podman gets, lifts it.
 * - **Only programs that read those variables use it.** Python's `tempfile`, Node's `os.tmpdir()`,
 *   compilers, `sort`, pytest and GNU `mktemp` do. A command that names `/tmp/x` itself does not, and
 *   neither does macOS's `mktemp` without `-p "$TMPDIR"` or a template: it uses the per-user temp
 *   directory (`_CS_DARWIN_USER_TEMP_DIR`). Under shell confinement those shared directories are not
 *   writable, so such a command fails instead of writing where other sandboxes can see it.
 *   Giving a command its own `/tmp` takes a mount namespace: macOS has none, and an unprivileged
 *   process cannot create one where user namespaces are restricted, as on Ubuntu 24.04 by default
 *   (`kernel.apparmor_restrict_unprivileged_userns=1`: `unshare -Urm` fails to write the uid map).
 *   This module therefore does not offer one. A `DockerSandbox` runs each command in a fresh
 *   container, which has its own `/tmp`.
 * - **It is not a security boundary on its own.** Every process of the same OS user can read the
 *   directory, and every one that is not shell-confined can write it. It prevents accidents between
 *   cooperating sandboxes; under confinement a sandbox's commands may write only their own directory.
 */
import type { Dirent } from "node:fs";
import { chmodSync, lstatSync, readdirSync, rmSync, statSync } from "node:fs";
import { chmod, lstat, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

/**
 * Where a {@link LocalSandbox}'s commands keep temp files.
 *
 * - `private` (default): a directory of the sandbox's own, deleted by `dispose()` or at process exit.
 * - `shared`: the host's temp directory, as before this option existed.
 */
export type SandboxTempDirectoryMode = "private" | "shared";

/** The variables a private temp directory sets, in the order most programs read them. */
export const SANDBOX_TEMP_DIRECTORY_VARIABLES = ["TMPDIR", "TMP", "TEMP"] as const;

/** One of {@link SANDBOX_TEMP_DIRECTORY_VARIABLES}. */
export type SandboxTempDirectoryVariable = (typeof SANDBOX_TEMP_DIRECTORY_VARIABLES)[number];

/** How every private temp directory's name starts, so that leftovers are easy to find. */
export const SANDBOX_TEMP_DIRECTORY_PREFIX = "omega-tmp-";

/** Stated in every `private` report: literal `/tmp` paths are not redirected. */
export const SANDBOX_TEMP_LITERAL_PATHS_WARNING =
  "Only programs that read TMPDIR, TMP or TEMP use this sandbox's temp directory. A command that names /tmp " +
  "itself does not: with a Linux mount namespace, /tmp is empty for it and what it writes there is gone when it " +
  "ends, unless the workspace is or holds /tmp or extraWritablePaths names it. Elsewhere, and in /var/tmp, it " +
  "uses the host's shared directory, where other processes of this OS user can read and replace the file; under " +
  "shell confinement it cannot write there. macOS's mktemp without -p \"$TMPDIR\" or a template uses the per-user " +
  "temp directory. macOS has no mount namespace; an unprivileged process cannot create one where user " +
  "namespaces are restricted, as on Ubuntu 24.04 by default. A DockerSandbox command has its own /tmp.";

/** Stated in every `private` report: the directory keeps accidents apart, not attackers. */
export const SANDBOX_TEMP_NOT_A_BOUNDARY_WARNING =
  "The private temp directory keeps sandboxes from colliding by accident. It is not a security " +
  "boundary: every process of the same OS user can read it, and every one that is not shell-confined " +
  "can write it.";

/**
 * Why a `private` sandbox gave a command the host's temp variables: on Linux, with no `XDG_RUNTIME_DIR`
 * and no `/run/user/<uid>` of this user, rootless podman keeps its runtime state under `TMPDIR`.
 */
export const SANDBOX_TEMP_RUNTIME_DIRECTORY_WARNING =
  "This command got the host's temp variables: it has no XDG_RUNTIME_DIR, and /run/user/<uid> is not a " +
  "directory of this user, so rootless podman keeps its runtime directory, pause process and container " +
  "state under TMPDIR. A private TMPDIR would start a second pause process that outlives the sandbox, keep " +
  "podman exec from reaching the user's running containers, and can orphan a container the sandbox starts. " +
  "To keep the private directory, set XDG_RUNTIME_DIR in the policy's env to the one the user's podman gets.";

/** Stated in every `shared` report. */
export const SANDBOX_TEMP_SHARED_WARNING =
  "Commands use the host's temp directory (tempDirectory: \"shared\"): sandboxes running at the same " +
  "time, and every other process of this OS user, see and can replace each other's temp files.";

/** A private temp directory that could not be deleted, and why. */
export interface SandboxTempDirectoryLeftover {
  /** The directory that is still there. */
  readonly path: string;
  /** Why it could not be deleted. */
  readonly error: string;
}

/** What a {@link SandboxTempDirectory} gives commands right now. */
export interface SandboxTempDirectoryReport {
  /** `private` or `shared` ({@link SandboxTempDirectoryMode}). */
  readonly mode: SandboxTempDirectoryMode;
  /** Where private directories are made: the OS temp directory when the sandbox was built. `private` only. */
  readonly parent?: string;
  /**
   * The directory commands get now. Absent in `shared` mode, before the first command that needs it,
   * after `dispose()`, and while creating one fails.
   */
  readonly path?: string;
  /**
   * The variables that point at `path`, unless the policy's `env` or `secretEnv`, or the command's own
   * `env`, sets them. Empty in `shared` mode.
   */
  readonly variables: readonly SandboxTempDirectoryVariable[];
  /**
   * Why the last attempt to create a private directory failed. Commands then got the host's temp
   * variables, as in `shared` mode, and the next command tries again.
   */
  readonly creationError?: string;
  /**
   * Set when the last command that needed the directory got the host's temp variables instead,
   * because of {@link SANDBOX_TEMP_RUNTIME_DIRECTORY_WARNING}, which it holds. Linux only.
   */
  readonly withheld?: string;
  /** Private directories that `dispose()` could not delete. The next `dispose()`, and process exit, try again. */
  readonly leftovers: readonly SandboxTempDirectoryLeftover[];
  /** What the directory does not do, stated: literal `/tmp` paths, and that it is not a security boundary on its own. */
  readonly warnings: readonly string[];
}

/** The options of a {@link SandboxTempDirectory}: its mode, where it makes private directories, and two test seams. */
export interface SandboxTempDirectoryOptions {
  /** Defaults to `private`. */
  readonly mode?: SandboxTempDirectoryMode;
  /** Where private directories are made. Defaults to `os.tmpdir()`, read when this object is built. */
  readonly parent?: string;
  /**
   * Test seam: the platform whose variable names are matched, and on which (`linux`) the runtime
   * directory is checked. Defaults to `process.platform`.
   */
  readonly platform?: NodeJS.Platform;
  /**
   * Test seam: whether this user has a runtime directory rootless podman would use without
   * `XDG_RUNTIME_DIR`. Defaults to podman's own test of `/run/user/<euid>`: a directory this user owns,
   * with owner read, write and search; always true for root.
   */
  readonly userRuntimeDirectoryUsable?: () => boolean;
}

interface Generation {
  readonly ready: Promise<string | undefined>;
  readonly created: { path?: string };
}

const REMOVE_OPTIONS = { recursive: true, force: true, maxRetries: 3, retryDelay: 100 } as const;

/**
 * Every private directory that a {@link SandboxTempDirectory} of this process made and has not
 * deleted yet, the ones `release()` failed to delete included. The process deletes them when it exits.
 * It lives on `process`, so every copy of this module in the process (a package's `dist` and a test's
 * `src`, or a test runner's per-file module graph) shares one set and one `exit` listener.
 */
interface HeldDirectories {
  readonly held: Set<string>;
  exitHookInstalled: boolean;
}

const HELD_DIRECTORIES_KEY = Symbol.for("@omega/core/sandbox-temp-directories");

function heldDirectories(): HeldDirectories {
  const host = process as unknown as Record<symbol, HeldDirectories | undefined>;
  return (host[HELD_DIRECTORIES_KEY] ??= { held: new Set<string>(), exitHookInstalled: false });
}

function holdDirectory(directory: string): void {
  const registry = heldDirectories();
  registry.held.add(directory);
  if (!registry.exitHookInstalled) {
    registry.exitHookInstalled = true;
    // `exit` runs on a normal end, `process.exit()` and an uncaught error, not on a signal the process
    // does not handle (or SIGKILL); a host whose signal handler calls `process.exit()` is covered.
    process.once("exit", () => {
      releaseSandboxTempDirectories();
    });
  }
}

/**
 * Deletes, synchronously, the private temp directory of every {@link LocalSandbox} in this process,
 * with whatever its commands left there, and returns the directories it could not delete (process exit
 * tries those again). The process does this itself when it exits normally; call it where the process
 * ends some other way, such as a signal handler that does not call `process.exit()`, or after a test
 * file. A sandbox whose directory this deletes gets a new one with its next command, so call it when
 * no command is running.
 */
export function releaseSandboxTempDirectories(): SandboxTempDirectoryLeftover[] {
  const registry = heldDirectories();
  const leftovers: SandboxTempDirectoryLeftover[] = [];
  for (const directory of [...registry.held]) {
    try {
      removeDirectoryTreeSync(directory, process.platform);
      registry.held.delete(directory);
    } catch (error) {
      leftovers.push({ path: directory, error: errorMessage(error) });
    }
  }
  return leftovers;
}

/**
 * The private temp directory of one sandbox: made on first use, shared by all its commands until
 * {@link release}, then made again on the next use. Safe to use from concurrent commands. A
 * directory still held when the process exits is deleted then.
 */
export class SandboxTempDirectory {
  /** `private` (the default) or `shared`. */
  readonly mode: SandboxTempDirectoryMode;
  private readonly parent: string;
  private readonly platform: NodeJS.Platform;
  private readonly userRuntimeDirectoryUsable: () => boolean;
  private generation: Generation | undefined;
  private creationError: string | undefined;
  private withheld: string | undefined;
  private readonly leftovers = new Map<string, string>();

  /** Throws for a `mode` other than `private` or `shared`. */
  constructor(options: SandboxTempDirectoryOptions = {}) {
    const mode: unknown = options.mode ?? "private";
    if (mode !== "private" && mode !== "shared") {
      throw new Error(`Sandbox tempDirectory must be "private" or "shared"; received ${JSON.stringify(mode)}.`);
    }
    this.mode = mode;
    this.parent = path.resolve(options.parent ?? tmpdir());
    this.platform = options.platform ?? process.platform;
    this.userRuntimeDirectoryUsable = options.userRuntimeDirectoryUsable ?? userRuntimeDirectoryUsable;
  }

  /**
   * Points every temp variable that `explicit` does not name at the private directory, creating it if
   * needed, and returns the directory. `env` is the command's environment as the child will get it. A
   * no-op returning `undefined` in `shared` mode, when `explicit` names all three, when the directory
   * cannot be created, and on Linux when `env` has no `XDG_RUNTIME_DIR` and the user has no runtime
   * directory (the variables then keep the host's values; {@link describe} says why).
   */
  async applyTo(env: NodeJS.ProcessEnv, explicit: Iterable<string>): Promise<string | undefined> {
    if (this.mode === "shared") return undefined;
    const named = [...explicit];
    const missing = SANDBOX_TEMP_DIRECTORY_VARIABLES.filter(
      (variable) => !named.some((name) => this.sameVariable(name, variable))
    );
    if (missing.length === 0) return undefined;
    if (this.runtimeStateFollowsTmpdir(env)) {
      this.withheld = SANDBOX_TEMP_RUNTIME_DIRECTORY_WARNING;
      return undefined;
    }
    this.withheld = undefined;
    const directory = await this.acquire();
    if (directory === undefined) return undefined;
    for (const variable of missing) {
      // Windows names are case-insensitive: drop a `Tmp` so the child does not get two of them.
      for (const key of Object.keys(env)) {
        if (key !== variable && this.sameVariable(key, variable)) delete env[key];
      }
      env[variable] = directory;
    }
    return directory;
  }

  /**
   * The private directory, created on the first call; every later call, concurrent ones included,
   * gets the same one until {@link release} or {@link releaseSandboxTempDirectories}. `undefined` in
   * `shared` mode, and when creating it failed (the next call tries again).
   */
  async acquire(): Promise<string | undefined> {
    if (this.mode === "shared") return undefined;
    let generation = this.generation;
    if (generation !== undefined && this.releasedElsewhere(generation)) {
      // releaseSandboxTempDirectories() deleted it: start a new one rather than name a missing directory.
      this.generation = generation = undefined;
    }
    if (generation === undefined) {
      generation = this.startGeneration();
      this.generation = generation;
    }
    const directory = await generation.ready;
    if (directory === undefined && this.generation === generation) this.generation = undefined;
    return directory;
  }

  /**
   * Deletes the private directory, and any that an earlier call could not delete. Never throws: a
   * directory it cannot delete is listed in {@link describe}'s `leftovers`, and process exit tries it
   * again. A command still running from the directory loses it; the next command gets a new one.
   */
  async release(): Promise<void> {
    const generation = this.generation;
    this.generation = undefined;
    const directory = generation === undefined ? undefined : await generation.ready;
    const targets = new Set(this.leftovers.keys());
    if (directory !== undefined) targets.add(directory);
    for (const target of targets) {
      try {
        await removeDirectoryTree(target, this.platform);
        this.leftovers.delete(target);
        heldDirectories().held.delete(target);
      } catch (error) {
        this.leftovers.set(target, errorMessage(error));
      }
    }
  }

  /** What commands get now, with the limits stated. */
  describe(): SandboxTempDirectoryReport {
    const leftovers = [...this.leftovers].map(([leftover, error]) => ({ path: leftover, error }));
    if (this.mode === "shared") {
      return { mode: "shared", variables: [], leftovers, warnings: [SANDBOX_TEMP_SHARED_WARNING] };
    }
    const current = this.generation !== undefined && !this.releasedElsewhere(this.generation)
      ? this.generation.created.path
      : undefined;
    return {
      mode: "private",
      parent: this.parent,
      ...(current !== undefined ? { path: current } : {}),
      variables: [...SANDBOX_TEMP_DIRECTORY_VARIABLES],
      ...(this.creationError !== undefined ? { creationError: this.creationError } : {}),
      ...(this.withheld !== undefined ? { withheld: this.withheld } : {}),
      leftovers,
      warnings: [SANDBOX_TEMP_LITERAL_PATHS_WARNING, SANDBOX_TEMP_NOT_A_BOUNDARY_WARNING]
    };
  }

  private startGeneration(): Generation {
    const created: { path?: string } = {};
    const ready = mkdtemp(path.join(this.parent, SANDBOX_TEMP_DIRECTORY_PREFIX)).then(
      (directory) => {
        holdDirectory(directory);
        created.path = directory;
        this.creationError = undefined;
        return directory;
      },
      (error: unknown) => {
        this.creationError = errorMessage(error);
        return undefined;
      }
    );
    return { ready, created };
  }

  /** True when this generation's directory was made and has since been deleted by {@link releaseSandboxTempDirectories}. */
  private releasedElsewhere(generation: Generation): boolean {
    const made = generation.created.path;
    return made !== undefined && !heldDirectories().held.has(made);
  }

  /**
   * True on Linux when the command gets no `XDG_RUNTIME_DIR` and the user has no runtime directory:
   * rootless podman then derives its runtime directory (`podman-run-<uid>`), its pause process's pid
   * file and the OCI runtime's state from `TMPDIR`, so a private one splits them from the host's.
   */
  private runtimeStateFollowsTmpdir(env: NodeJS.ProcessEnv): boolean {
    if (this.platform !== "linux") return false;
    const runtimeDirectory = env.XDG_RUNTIME_DIR;
    if (runtimeDirectory !== undefined && runtimeDirectory !== "") return false;
    return !this.userRuntimeDirectoryUsable();
  }

  private sameVariable(left: string, right: string): boolean {
    return this.platform === "win32" ? left.toUpperCase() === right.toUpperCase() : left === right;
  }
}

/**
 * Rootless podman's own test, without `XDG_RUNTIME_DIR`, of whether `/run/user/<euid>` can be its
 * runtime directory: it exists, this user owns it, and the owner may read, write and search it. Root's
 * podman keeps its state under `/run`, never under `TMPDIR`, so root passes.
 */
function userRuntimeDirectoryUsable(): boolean {
  const uid = process.geteuid?.();
  if (uid === undefined || uid === 0) return true;
  try {
    const stat = statSync(path.join("/run/user", String(uid)));
    return stat.isDirectory() && stat.uid === uid && (stat.mode & 0o700) === 0o700;
  } catch {
    return false;
  }
}

/**
 * `rm -rf`, and when a read-only directory inside refuses it, the same again after making the
 * directories writable. Unlinking a file needs write permission on its directory, not on the file, so
 * only directories are changed. Windows is left to `rm`, which already clears read-only files there.
 */
async function removeDirectoryTree(directory: string, platform: NodeJS.Platform): Promise<void> {
  try {
    await rm(directory, REMOVE_OPTIONS);
  } catch (error) {
    if (platform === "win32") throw error;
    // Node can report a read-only descendant as EACCES/EPERM or, on some versions, ENOTEMPTY.
    // A first failure is enough reason to repair directory permissions and retry; the second
    // failure remains the useful error for leftovers.
    await makeDirectoriesWritable(directory);
    await rm(directory, REMOVE_OPTIONS);
  }
}

/** {@link removeDirectoryTree}, synchronously, for process exit. */
function removeDirectoryTreeSync(directory: string, platform: NodeJS.Platform): void {
  try {
    rmSync(directory, REMOVE_OPTIONS);
  } catch (error) {
    if (platform === "win32") throw error;
    // Node 26 reports a read-only descendant as ENOTEMPTY on rmSync, while other versions use
    // EACCES/EPERM. Retry all first failures after repairing directory permissions.
    makeDirectoriesWritableSync(directory);
    rmSync(directory, REMOVE_OPTIONS);
  }
}

/**
 * `chmod 0700` on `directory` and every directory under it, never through a symbolic link. A process of
 * the same user could swap an entry for a link between the `lstat` and the `chmod`, but `chmod` can then
 * only change what that user could change anyway, and only to owner-only access.
 */
async function makeDirectoriesWritable(directory: string): Promise<void> {
  try {
    if (!(await lstat(directory)).isDirectory()) return;
    await chmod(directory, 0o700);
  } catch {
    return;
  }
  let entries: Dirent[];
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.isDirectory()) await makeDirectoriesWritable(path.join(directory, entry.name));
  }
}

/** {@link makeDirectoriesWritable}, synchronously. */
function makeDirectoriesWritableSync(directory: string): void {
  try {
    if (!lstatSync(directory).isDirectory()) return;
    chmodSync(directory, 0o700);
  } catch {
    return;
  }
  let entries: Dirent[];
  try {
    entries = readdirSync(directory, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.isDirectory()) makeDirectoriesWritableSync(path.join(directory, entry.name));
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
