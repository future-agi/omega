/**
 * The home-write guard for the core and CLI tests (lead ruling 116 (7), 128 round): no test may write Omega's state
 * under the HOME the test process started with.
 *
 * Why: a test that forgets to isolate Omega's home writes the developer's real one. The terminal's live-controller
 * tests once wrote ~/.omega/brain/insights-brain.json on every run, and a society test still did after that was
 * fixed, because nothing failed when it happened. A test that needs Omega's home points OMEGA_HOME (and
 * OMEGA_BRAIN_DIR) at a temporary directory of its own, or passes the directory to what it builds.
 *
 * What it watches: `<HOME>/.omega`, with HOME as the process started with it, and the OMEGA_HOME and OMEGA_BRAIN_DIR
 * the process started with, when set (a developer's own Omega home). Each `node:fs` call that writes, creates,
 * renames, links or removes a path under one of them is REFUSED (it throws, so nothing is written) and recorded;
 * `takeHomeWriteViolations()` returns and clears the records, and the test setup fails the test that caused one, even
 * when product code caught the error. Reads are not checked. A directory a test makes for itself (under the OS
 * temporary directory, or wherever OMEGA_HOME points after the test sets it) is not watched.
 *
 * Child processes. The refusal is in-process only. For a child (the built CLI, a script) the setup also checks, after
 * each test file, whether a watched directory that did NOT exist when the file started exists afterwards: on a fresh
 * HOME (CI, or a run with HOME pointed at an empty directory) that catches a child that wrote Omega's state. When the
 * directory already existed (a developer's machine), a child's write is not seen, since other Omega processes may be
 * writing there at the same time.
 *
 * Plain JavaScript on purpose, like no-sign-in-guard.mjs: the vitest setups load it without a build.
 */
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const STATE = Symbol.for("omega.test.homeWriteGuard");

/** The directories a process started with that no test may write: `<HOME>/.omega`, OMEGA_HOME, OMEGA_BRAIN_DIR. */
export function watchedOmegaDirectories(env = process.env) {
  const home = env.HOME !== undefined && env.HOME.length > 0 ? env.HOME : homedir();
  const dirs = [path.join(home, ".omega")];
  for (const name of ["OMEGA_HOME", "OMEGA_BRAIN_DIR"]) {
    const value = env[name];
    if (typeof value === "string" && value.trim().length > 0) dirs.push(path.resolve(value));
  }
  const spelled = new Set();
  for (const dir of dirs) {
    spelled.add(path.resolve(dir));
    // The same directory through a symbolic link (/tmp and /private/tmp on macOS): resolve the deepest parent that exists.
    let probe = path.resolve(dir);
    const rest = [];
    while (!fs.existsSync(probe) && path.dirname(probe) !== probe) { rest.unshift(path.basename(probe)); probe = path.dirname(probe); }
    try { spelled.add(path.join(fs.realpathSync.native(probe), ...rest)); } catch { /* unresolvable: the spelling above stands */ }
  }
  return [...spelled];
}

function pathOf(value) {
  if (typeof value === "string") return value;
  if (value instanceof URL) return value.protocol === "file:" ? fileURLToPath(value) : undefined;
  if (Buffer.isBuffer(value)) return value.toString();
  return undefined; // a file descriptor, or nothing
}

function writes(flags) {
  // No flags (or the callback where they would be): the default, "r".
  if (flags === undefined || flags === null || typeof flags === "function" || typeof flags === "object") return false;
  if (typeof flags === "number") return (flags & (fs.constants.O_WRONLY | fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_APPEND | fs.constants.O_TRUNC)) !== 0;
  return /[wa+]/.test(String(flags));
}

/** Which arguments of each write-like function name a path it writes (indexes into the call's arguments). */
const PATH_ARGS = {
  writeFile: [0], appendFile: [0], mkdir: [0], mkdtemp: [0], copyFile: [1], cp: [1], rename: [0, 1], rm: [0], unlink: [0],
  rmdir: [0], symlink: [1], link: [1], truncate: [0], utimes: [0], chmod: [0], createWriteStream: [0]
};

/** Wrap node:fs (sync, callback and promise forms) so a write under a watched directory is refused and recorded. */
export function installHomeWriteGuard(options = {}) {
  if (globalThis[STATE] !== undefined) return globalThis[STATE];
  const watched = options.watched ?? watchedOmegaDirectories();
  const state = { watched, violations: [] };
  globalThis[STATE] = state;
  const inside = (target) => {
    const resolved = path.resolve(target);
    return watched.some((dir) => resolved === dir || resolved.startsWith(`${dir}${path.sep}`));
  };
  const refusal = (fn, name, args) => {
    for (const index of PATH_ARGS[fn] ?? [0]) {
      const target = pathOf(args[index]);
      if (target === undefined || !inside(target)) continue;
      state.violations.push({ fn: name, path: path.resolve(target) });
      const error = new Error(`home-write guard: ${name} refused for ${path.resolve(target)}, which is under the Omega home this test process started with; point OMEGA_HOME (and OMEGA_BRAIN_DIR) at a temporary directory in the test`);
      error.code = "EACCES";
      return error;
    }
    return undefined;
  };
  // A refusal arrives the way each form reports an error: thrown (sync), a rejected promise, or the callback.
  const wrap = (holder, name, fn, flagsArg, form) => {
    const original = holder[name];
    if (typeof original !== "function") return;
    holder[name] = function guarded(...args) {
      const error = flagsArg === undefined || writes(args[flagsArg]) ? refusal(fn, name, args) : undefined;
      if (error !== undefined) {
        if (form === "promise") return Promise.reject(error);
        const callback = args[args.length - 1];
        if (form === "callback" && typeof callback === "function") { process.nextTick(callback, error); return undefined; }
        throw error;
      }
      return original.apply(this, args);
    };
  };
  for (const fn of Object.keys(PATH_ARGS)) {
    wrap(fs, fn, fn, undefined, fn === "createWriteStream" ? "sync" : "callback");
    wrap(fs, `${fn}Sync`, fn, undefined, "sync");
    if (fs.promises[fn] !== undefined) wrap(fs.promises, fn, fn, undefined, "promise");
  }
  wrap(fs, "open", "open", 1, "callback");
  wrap(fs, "openSync", "open", 1, "sync");
  wrap(fs.promises, "open", "open", 1, "promise");
  syncBuiltinESMExports();
  return state;
}

/** The refused writes since the last call, cleared. */
export function takeHomeWriteViolations() {
  const state = globalThis[STATE];
  if (state === undefined) return [];
  return state.violations.splice(0, state.violations.length);
}

/** One message naming every refused write. */
export function describeHomeWriteViolations(violations) {
  return `A test wrote under the Omega home this test process started with (refused):\n${violations.map((v) => `  - ${v.fn} ${v.path}`).join("\n")}\n` +
    "Point OMEGA_HOME and OMEGA_BRAIN_DIR at a temporary directory in the test (see scripts/lib/home-write-guard.mjs).";
}

/** The watched directories that do not exist now: a later check reports any that appear (a child process wrote it). */
export function absentWatchedDirectories() {
  const state = globalThis[STATE];
  return (state?.watched ?? []).filter((dir) => !fs.existsSync(dir));
}
