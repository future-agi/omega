/**
 * The sign-in guard for tests and docs runs: no test may open a browser, read the macOS Keychain,
 * or start the real `codex` or `claude` CLI.
 *
 * Why: a test that forgets a seam reaches the real thing. Two OAuth tests once left out their
 * `openBrowser` seam, so every `pnpm test` opened a Claude and a ChatGPT (Codex) sign-in window on the
 * developer's machine. A real `codex` or `claude` found on PATH can likewise start its own login.
 *
 * `installSignInGuard()` wraps `child_process` (spawn, spawnSync, execFile, execFileSync, exec,
 * execSync) and refuses, with a `SignInBlockedError`, any process that `classifyCommand` flags (see
 * no-sign-in-classify.mjs: browser openers, Keychain reads, a real codex/claude, including through
 * `env`, `sudo`, `npx`, `pnpm exec` and other launchers).
 *
 * Product code often catches spawn errors (a browser opener is best-effort), so throwing is not
 * enough. The guard also records each refusal; `takeSignInViolations()` returns and clears them, and
 * the test setups fail the test that caused one (see packages/core/vitest.setup.ts and
 * examples/docs/_shared/preload.ts).
 *
 * Child processes. A test often starts a Node process (the built CLI, a script) that spawns in turn.
 * Installing the guard therefore also:
 *   - appends `--import=<a small data: URL bootstrap>` to process.env.NODE_OPTIONS, so every Node child
 *     that inherits the environment loads no-sign-in-preload.mjs and is guarded too. The bootstrap
 *     loads the guard only when the child can read it: a child under Node's permission model
 *     (`node --permission`) or in a container cannot, and runs unguarded (it cannot spawn either);
 *   - points OMEGA_SIGN_IN_GUARD_REPORT at a file. A guarded child appends each refusal there, and
 *     `takeSignInViolations()` in the owning process reads it back, so the test that started the child
 *     fails even when the child's exit status is ignored. A process that runs tests (a vitest worker,
 *     a `node --test` file process) owns the file for its descendants; a plain Node process owns one
 *     only when it inherited none.
 *
 * Known limits:
 *   - a child started with an explicit environment that drops NODE_OPTIONS (or replaces it) is not
 *     guarded, and its refusals cannot reach the test; nor is a non-Node grandchild (a shell script's
 *     own commands, Python): only Node's child_process is wrapped;
 *   - shell strings are parsed by a heuristic, and a command name computed at run time
 *     (`"$(command -v codex)" login`) is not seen; `which codex` probes are not flagged;
 *   - worker_threads started by a test do not load the guard.
 *
 * Plain JavaScript on purpose: vitest setups, the docs snippet preload and plain `node --test` runs
 * all load it without a build.
 */

// Every Node child of a guarded process loads this file, so it imports only cheap built-ins (no
// node:crypto, node:util or node:worker_threads): about 5 ms per child start, measured on Node 22.
import childProcess from "node:child_process";
import { appendFileSync, readFileSync, unlinkSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { classifyCommand, classifyShell, defaultStandInRoots } from "./no-sign-in-classify.mjs";

export { classifyCommand, classifyShell, defaultStandInRoots, resolveCommand, shellCommandWords } from "./no-sign-in-classify.mjs";

const STATE = Symbol.for("omega.test.signInGuard");
/** Where a guarded child reports its refusals to the test process that owns it. */
export const SIGN_IN_GUARD_REPORT_ENV = "OMEGA_SIGN_IN_GUARD_REPORT";
// util.promisify.custom, without loading node:util.
const PROMISIFY_CUSTOM = Symbol.for("nodejs.util.promisify.custom");
const PRELOAD_URL = pathToFileURL(path.join(path.dirname(fileURLToPath(import.meta.url)), "no-sign-in-preload.mjs")).href;

/** Thrown when a test tries to open a browser, read the Keychain, or start a real codex/claude. */
export class SignInBlockedError extends Error {
  name = "SignInBlockedError";
}

/**
 * The NODE_OPTIONS entry that guards a Node child: `--import=data:text/javascript,...`. The data: URL
 * needs no file read and no quoting (it is percent-encoded), and it loads the preload only when the
 * child can read it (`node --permission` and containers cannot; they run without the guard).
 */
export function signInGuardNodeOption(preloadUrl = PRELOAD_URL) {
  const source =
    `import{accessSync,constants}from"node:fs";const u=${JSON.stringify(preloadUrl)};let r=!0;` +
    "try{accessSync(new URL(u),constants.R_OK)}catch{r=!1}if(r)await import(u);";
  return `--import=data:text/javascript,${encodeURIComponent(source)}`;
}

/** NODE_OPTIONS with the guard's entry appended once. */
export function withSignInGuardNodeOptions(current = "", preloadUrl = PRELOAD_URL) {
  const option = signInGuardNodeOption(preloadUrl);
  if (current.split(/\s+/).includes(option)) return current;
  return current.trim() === "" ? option : `${current.trim()} ${option}`;
}

/**
 * NODE_OPTIONS with every copy of the guard's entry removed and every other option kept, in order, separated by
 * single spaces: the inverse of withSignInGuardNodeOptions. "" when nothing else is left. For a Node child that
 * must start without the guard's preload (a process that refuses every preload by design).
 */
export function withoutSignInGuardNodeOptions(current = "", preloadUrl = PRELOAD_URL) {
  const option = signInGuardNodeOption(preloadUrl);
  return current.split(/\s+/).filter((token) => token !== "" && token !== option).join(" ");
}

function state() {
  return globalThis[STATE];
}

/** True once `installSignInGuard()` has run in this process. */
export function signInGuardInstalled() {
  return state() !== undefined;
}

/** A fresh report file name for this process's descendants; the file appears only when one reports. */
function claimReportFile() {
  // pid plus a random suffix: worker threads of one process each claim their own file.
  const file = path.join(tmpdir(), `omega-sign-in-guard-${process.pid}-${Math.random().toString(16).slice(2, 10)}.log`);
  process.env[SIGN_IN_GUARD_REPORT_ENV] = file;
  return file;
}

/** The refusals recorded since the last call (this process's and its children's), then clears them. */
export function takeSignInViolations() {
  const current = state();
  if (current === undefined) return [];
  const taken = current.violations.splice(0);
  if (current.ownReport !== undefined) {
    let text = "";
    try {
      text = readFileSync(current.ownReport, "utf8");
      unlinkSync(current.ownReport);
    } catch {
      // No child reported.
    }
    for (const line of text.split("\n")) if (line !== "") taken.push(line);
  }
  return taken;
}

/** A loud message for a list of refusals, naming the fix. */
export function describeSignInViolations(violations) {
  return (
    `Tests must not reach a real sign-in, but this test tried to:\n${violations.map((v) => `  - ${v}`).join("\n")}\n` +
    "Inject the seam instead (openBrowser, keychainRead, a stand-in codex/claude in a temp dir first on PATH, " +
    "or an explicit binary path). See scripts/lib/no-sign-in-guard.mjs."
  );
}

function optionsOf(maybe) {
  return maybe !== null && typeof maybe === "object" && !Array.isArray(maybe) ? maybe : undefined;
}

/**
 * Wrap child_process so sign-in reaching spawns are refused and recorded, and pass the guard to Node
 * children. Idempotent; a later call with `ownReports: true` makes this process the owner of its
 * descendants' reports (a test process: the one whose tests fail).
 */
export function installSignInGuard({ standInRoots = defaultStandInRoots(), ownReports = false } = {}) {
  const existing = state();
  if (existing !== undefined) {
    if (ownReports && existing.ownReport === undefined) {
      existing.ownReport = claimReportFile();
      existing.parentReport = undefined;
    }
    return;
  }
  const inherited = process.env[SIGN_IN_GUARD_REPORT_ENV] || undefined;
  const current = { violations: [], standInRoots, ownReport: undefined, parentReport: undefined };
  if (ownReports || inherited === undefined) current.ownReport = claimReportFile();
  else current.parentReport = inherited;
  globalThis[STATE] = current;
  process.env.NODE_OPTIONS = withSignInGuardNodeOptions(process.env.NODE_OPTIONS ?? "");

  const refuse = (why) => {
    const message = `Blocked by the test sign-in guard: this ${why}.`;
    current.violations.push(why);
    if (current.parentReport !== undefined) {
      try {
        appendFileSync(current.parentReport, `in child process ${process.pid}: ${why.replace(/\n/g, " ")}\n`);
      } catch {
        // The owner is gone or unreachable; this process still fails on its own.
      }
    }
    throw new SignInBlockedError(message);
  };
  const lookupOptions = (options) => {
    const env = options?.env;
    return {
      ...(typeof options?.cwd === "string" ? { cwd: options.cwd } : options?.cwd instanceof URL ? { cwd: fileURLToPath(options.cwd) } : {}),
      pathValue: env !== undefined ? (env.PATH ?? env.Path ?? "") : (process.env.PATH ?? ""),
      standInRoots: current.standInRoots
    };
  };
  const checkFile = (file, args, options) => {
    const opts = lookupOptions(options);
    const why = options?.shell
      ? classifyShell([file, ...(Array.isArray(args) ? args : [])].join(" "), opts)
      : classifyCommand(file, args, opts);
    if (why !== undefined) refuse(why);
  };

  const checkFileCall = (file, rest) => {
    const args = Array.isArray(rest[0]) ? rest[0] : [];
    const options = Array.isArray(rest[0]) ? optionsOf(rest[1]) : optionsOf(rest[0]);
    checkFile(file, args, options);
  };
  const checkShellCall = (command, rest) => {
    const why = classifyShell(String(command), lookupOptions(optionsOf(rest[0])));
    if (why !== undefined) refuse(why);
  };
  const wrap = (name, check) => {
    const original = childProcess[name];
    const guarded = function guarded(first, ...rest) {
      check(first, rest);
      return original.call(this, first, ...rest);
    };
    // execFile and exec resolve to { stdout, stderr } under util.promisify; keep that, guarded too.
    const custom = original[PROMISIFY_CUSTOM];
    if (typeof custom === "function") {
      Object.defineProperty(guarded, PROMISIFY_CUSTOM, {
        value: function guardedPromise(first, ...rest) {
          check(first, rest);
          return custom.call(this, first, ...rest);
        }
      });
    }
    childProcess[name] = guarded;
  };
  for (const name of ["spawn", "spawnSync", "execFile", "execFileSync"]) wrap(name, checkFileCall);
  for (const name of ["exec", "execSync"]) wrap(name, checkShellCall);
  // `import { spawn } from "node:child_process"` bindings see the wrapped functions too.
  syncBuiltinESMExports();
}
