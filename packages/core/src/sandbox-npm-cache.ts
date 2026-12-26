/**
 * @module sandbox-npm-cache
 *
 * Where npm keeps its cache for a command that a {@link LocalSandbox} runs under shell confinement.
 *
 * ## Why this module exists
 *
 * npm keeps its cache, and the debug log of each run under `_logs`, in `$HOME/.npm` unless
 * `npm_config_cache` names another directory. Under shell confinement a command may write only the
 * root, `extraWritablePaths` and the sandbox's own temp directory, so npm could not create
 * `$HOME/.npm`. `npm run build && npm test` then ran both scripts, printed the passing test results,
 * and exited 255 with `EPERM ... mkdir <HOME>/.npm` and the advice to run `sudo chown -R` on it: a
 * green run reported as a failure, with a privileged fix suggested for a directory the kernel was
 * refusing on purpose.
 *
 * ## What it does, and what it does not
 *
 * - **The cache goes in the temp directory.** For a command that runs under active shell confinement
 *   with the sandbox's private temp directory, when its environment names no `npm_config_cache` (in
 *   any letter case, as npm reads it) and no writable root covers `$HOME/.npm`, the command gets
 *   `npm_config_cache=<temp directory>/npm-cache`, which npm creates on first use, and
 *   `npm_config_update_notifier=false` unless its environment names that variable, so npm does not
 *   ask the registry whether a newer npm exists.
 * - **No write path is added.** The temp directory is already writable; the plan's `writableRoots`
 *   are unchanged.
 * - **An operator's choice stands.** An `npm_config_cache` from the policy's `env`, its `secretEnv`,
 *   the command's own `env` or an inherited environment is kept, and so is the default cache when
 *   `extraWritablePaths` (or the root) admits `$HOME/.npm`. An `.npmrc` `cache=` line is not read:
 *   npm ranks the environment variable above it.
 * - **The cache starts empty.** It is deleted with the temp directory (`dispose()`, or process exit),
 *   so an `npm install` downloads its packages again. To keep the shared cache, add the absolute
 *   `$HOME/.npm` path (`/Users/<you>/.npm`, not `~/.npm`) to `extraWritablePaths`.
 */
import { lstatSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { ownField } from "./own-fields.js";
import { canonicalizeForPolicy } from "./sandbox-kernel-rules.js";
import { homeCredentialStoreHolding } from "./sandbox-shell-confinement.js";

/** The directory, inside the sandbox's temp directory, that `npm_config_cache` names. */
export const SANDBOX_NPM_CACHE_DIRECTORY = "npm-cache";

/** What {@link applySandboxNpmCache} needs to know about the command. */
export interface SandboxNpmCacheInput {
  /** The sandbox's private temp directory for this command. */
  readonly tempDirectory: string;
  /** The canonical paths the confined command may write: the shell plan's `writableRoots`. */
  readonly writableRoots: readonly string[];
}

/**
 * Points npm's cache at `<tempDirectory>/npm-cache` in `env`, the environment a confined command
 * will get, and turns off npm's update check; returns the cache directory, or `undefined` when it
 * changed nothing because `env` names `npm_config_cache` already or a writable root covers
 * `$HOME/.npm`. Call it only for a command that runs under active shell confinement.
 */
export function applySandboxNpmCache(env: NodeJS.ProcessEnv, input: SandboxNpmCacheInput): string | undefined {
  if (namesVariable(env, "npm_config_cache")) return undefined;
  // npm's default cache is `~/.npm`, and `~` is the child's HOME (the password entry's when unset).
  const home = env["HOME"] !== undefined && env["HOME"] !== "" ? env["HOME"] : homedir();
  if (home !== "" && isWritable(path.join(home, ".npm"), input.writableRoots)) return undefined;
  const cache = path.join(input.tempDirectory, SANDBOX_NPM_CACHE_DIRECTORY);
  env["npm_config_cache"] = cache;
  if (!namesVariable(env, "npm_config_update_notifier")) env["npm_config_update_notifier"] = "false";
  return cache;
}

/** npm reads `npm_config_*` in any letter case. */
function namesVariable(env: NodeJS.ProcessEnv, name: string): boolean {
  return Object.keys(env).some((key) => key.toLowerCase() === name && env[key] !== undefined);
}

/** Whether `target` lies in one of `writableRoots`. */
export function isWritable(target: string, writableRoots: readonly string[]): boolean {
  const canonical = canonicalizeForPolicy(target);
  return writableRoots.some((root) => {
    const prefix = root.endsWith(path.sep) ? root : `${root}${path.sep}`;
    return canonical === root || canonical.startsWith(prefix);
  });
}

// Where other tools keep theirs: only the folder. Which tools, and how each is told, is in sandbox-build-caches.ts.

/** The policy's field for {@link SandboxBuildCaches}. Not part of the public options: chat sets it. */
export const BUILD_CACHES: unique symbol = Symbol.for("omega.sandbox.build-caches");

export interface SandboxBuildCaches {
  /**
   * The absolute path of the project's folder. It is made when the first confined command runs. Without one the caches are in
   * the sandbox's own temp directory and go with it: for a project that is itself in a folder for temporary files.
   */
  readonly directory?: string;
}

/** What `policy` says about build caches; `undefined` when it says nothing. */
export function buildCachesOf(policy: object): SandboxBuildCaches | undefined {
  const given = Object.hasOwn(policy, BUILD_CACHES)
    ? (policy as { readonly [BUILD_CACHES]?: SandboxBuildCaches })[BUILD_CACHES]
    : undefined;
  if (given === undefined) return undefined;
  const directory = ownField(given, "directory");
  return typeof directory === "string" && path.isAbsolute(directory) ? { directory } : {};
}

/**
 * The folder that `policy` names, made if it is not there yet, or `undefined`: without one, or where it cannot be made, a
 * command runs as if the policy named none. Omega never takes anything away in it: `omega doctor` names it and its size.
 */
export function makeBuildCaches(
  policy: object,
  tempDirectory: string | undefined,
): string | undefined {
  const caches = buildCachesOf(policy);
  if (caches === undefined) return undefined;
  const directory = caches.directory ?? (tempDirectory && path.join(tempDirectory, "build-caches"));
  if (directory === undefined || directory === "") return undefined;
  if (caches.directory !== undefined && homeCredentialStoreHolding(directory) !== undefined)
    return undefined;
  try {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    // Commands can write in the temp directory, and put a link there under this name.
    if (caches.directory === undefined && !lstatSync(directory).isDirectory()) return undefined;
    return directory;
  } catch {
    return undefined;
  }
}
