#!/usr/bin/env node
/**
 * THE BIN, AND ONLY THE BIN (GATE-CT-004).
 *
 * This file exists to be small. Everything the CLI does lives in `cli-main.ts`; the only reason
 * that content is not here is that ES modules give a static import graph no chance to speak.
 *
 * Measured on this build: 484ms of `omega chat` elapses inside Node's module loader, resolving and
 * compiling roughly a thousand modules, BEFORE the body of any module runs. A timer cannot cover it
 * either — the loader never yields to the event loop, so a `setInterval` armed beforehand records
 * zero ticks across the whole phase. Both facts are reproducible probes, not guesses.
 *
 * So the entry has to be a file whose own graph is trivial: it imports the progress line (which
 * imports nothing), puts text on the terminal, and only then pulls in the CLI with a dynamic import.
 * The terminal is never blank; the elapsed figure appears and climbs as soon as the loop is alive.
 *
 * Keep this file dependency-free apart from Node builtins. A static import added here is loaded
 * before the operator sees anything, which is the defect this shape exists to prevent.
 */
import "./programs-from-path.js"; import "./quiet-sqlite-warning.js";
import "./startup-progress.js";
import { installBrokenPipeHandlers, installDiagnosticsPipeHandler } from "./broken-pipe.js";
import { paintStartupProgress, shouldShowStartupProgress, stopStartupProgress } from "./startup-progress.js"; import { asChat } from "./typed-command.js"; import { markSession } from "./session-marker.js";
import { readFileSync, realpathSync } from "node:fs";
import { isBuiltin } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
const MIN_NODE_MAJOR = 22;
const MIN_NODE_MINOR = 18;
const DEFAULT_NODE_TOO_OLD =
  "omega requires Node.js 22.18 or later (this is {version}).\n" +
  "It uses Node's built-in node:sqlite, available without a flag from Node 22.13, and loads\n" +
  "TypeScript through type stripping, on by default from Node 22.18.\n\n" +
  "  Homebrew   brew install node\n" +
  "  nvm        nvm install 22.18 && nvm use 22.18\n" +
  "  download   https://nodejs.org/en/download\n\n" +
  "Then re-run: omega --version\n";
const OLD_NODE_ERROR_CODES = new Set([
  "ERR_UNKNOWN_BUILTIN_MODULE",
  "ERR_UNKNOWN_FILE_EXTENSION",
  "ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING",
]);
const OLD_NODE_ERROR_PATTERN =
  /node:sqlite|does not provide an export named|Invalid flags supplied to RegExp|Unknown file extension "\.ts"|ERR_UNKNOWN_BUILTIN_MODULE|ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING/u;
const IS_MAIN = isMainModule(); /* asked once: each answer looks at every folder above twice */ if (IS_MAIN) markSession(realpathSync(process.argv[1]!)); /* before the title hides the path */ if (IS_MAIN) process.argv.splice(2, process.argv.length, ...(asChat(process.argv.slice(2)) ?? process.argv.slice(2))); if (IS_MAIN && !process.title.startsWith("omega /")) process.title = "omega"; // ps and terminal tabs read omega, not node (a host importing this keeps its name; so does a launcher that named its folder); from here on `omega` alone at a terminal is `omega chat`, and the flags of the chat need no `chat`
/** Lets waiting keys in. Loaded, as `typing`, where a chat starts at a terminal and only there: `omega --help` reads no file for it. */
const turn =
  IS_MAIN &&
  shouldShowStartupProgress({ argv: process.argv, env: { ...process.env, OMEGA_STARTUP_PROGRESS: "1" }, stdoutIsTty: process.stdout.isTTY === true, stderrIsTty: true })
    ? (await import("./loop-turn.js")).loopTurn
    : undefined;
/** From here on the terminal does not write what is typed. */
const typing = turn === undefined ? undefined : await turn().then(() => import("./typing-held.js"));
/**
 * `omega --version` and `omega -v`, answered here, before the CLI's module graph loads (#12848, startup slice 1).
 *
 * The full path spent about 2 s (rig, Linux, node 22.18) resolving and loading roughly 2,800 modules to print one line.
 * This answers the same bytes with the same exit code from the bin's own builtins-only graph. Only that exact argv
 * (one argument, `--version` or `-v`) is answered; `omega version`, a second argument, and every other command go
 * through cli-main as before. The full path is also kept whenever it would differ in more than speed:
 *  - foreign code is in the process (any node flag, so `--import`/`--require` preloads, or a non-empty NODE_OPTIONS):
 *    the P-POLL freeze and the exit-time output mask exist for such code, and stay in force for it;
 *  - OMEGA_ALLOW_INTRINSIC_MUTATION is set to anything but empty or 0: the full path writes its warning or notice.
 * Nothing else on that path writes for `--version`: no argv is parsed and no store is read (echo-boundary-mask r17).
 */
const VERSION_ONLY = IS_MAIN && answersVersionOnly();
if (VERSION_ONLY) process.stdout.write(`${binVersion()}\n`);

/**
 * Standalone commands whose handlers need neither `@omega/core` nor `cli-main.js` (startup slice 3).
 * Dispatched through `cli-fast-dispatch.js` (which freezes JS built-in prototypes and masks stderr
 * secrets before touching argv/fs) only when no foreign preload (`execArgv`/`NODE_OPTIONS`) or
 * `OMEGA_ALLOW_INTRINSIC_MUTATION` override is active. Top-level `--help`/`-h`/`help` and
 * `auth status [--json]` also execute via `startup-fast-path.js` without loading `@omega/core`.
 */
const FAST_STANDALONE_COMMANDS: ReadonlySet<string> = new Set([
  "theme",
  "migrate",
  "subscribe",
  "logout",
  "whoami",
  "credits",
  "auth",
  "login",
  "features",
  "feature",
  "config",
  "model",
  "models",
  "chat"
]);

let FAST_HANDLED = false;
if (!VERSION_ONLY && IS_MAIN && canUseFastStandalonePath()) {
  try {
    await turn?.(); const { tryRunFastCommand } = await import("./cli-fast-dispatch.js");
    FAST_HANDLED = await tryRunFastCommand(process.argv.slice(2));
  } catch (error) {
    // Isolated bin-only layout without sibling cli-fast-dispatch.js falls through to cli-main.js.
    if ((error as NodeJS.ErrnoException | undefined)?.code !== "ERR_MODULE_NOT_FOUND") { tellLauncher(error);
      const msg = nodeTooOld(error)?.trimEnd() ?? (error instanceof Error ? error.message : String(error));
      if (process.argv.slice(2).includes("--json")) {
        process.stdout.write(`${JSON.stringify({ ok: false, error: msg })}\n`);
      } else {
        stopStartupProgress(); // else it stands behind the time of the start, in the same row
        process.stderr.write(`${msg}\n`);
      }
      process.exitCode = 1;
      FAST_HANDLED = true;
    }
  }
}

/**
 * The CLI's two heaviest subgraphs, loaded ahead of the entry so the terminal gets a turn between
 * them (GATE-CT-014).
 *
 * WHAT loads is unchanged (`cli-main.js` imports core; a command in BENCH_COMMANDS imports bench; the module cache makes the later visit free); WHEN
 * the bootstrap is on the stack changes, the only moment anything can be written while loading (a
 * timer armed before records zero ticks, measured). Painting at these boundaries puts a rising figure
 * on screen (~0.3s, ~0.34s, ~0.5s here). A failure to pre-warm is ignored: `cli-main.js` reports it.
 *
 * Each specifier is a literal in its own `import()`, never a variable: a variable left a bare
 * `@omega/...` import in the bundle, resolved from the user's node_modules, where the npm `@omega`
 * scope's owner (a third party) ran on every command. The bundle empties both (runtime-imports.mjs).
 */
const PREWARM: ReadonlyArray<() => Promise<unknown>> = [() => import("@omega/core"), () => import("@omega/bench")];

/**
 * The commands whose modules load @omega/bench (#12848, startup slice 2). cli-main no longer imports bench statically:
 * bench, chat (its tool runtime), code-worker, agents and Studio (through the agent harness) load it when they run, so only
 * they pre-warm it. Every other command, and every help page cli-main answers itself, skips that load; it pre-warms core
 * alone. A command missing here loads the same modules, only with one painted boundary fewer.
 */
const BENCH_COMMANDS: ReadonlySet<string> = new Set(["bench", "code-worker", "codeworker", "coder", "agents", "dev", "studio", "serve", "web", "web-chat", "gui", "personal", "capability-packs", "skillpacks", "completions", "completion", "delegated-work", "hub"]); // best effort: a miss only skips the pre-warm (lens #14872 P3-3)

if (!FAST_HANDLED) typing?.showTyping(); // no screen comes from here on, or one that asks something in plain lines first
const SKIP_CLI_MAIN = VERSION_ONLY || FAST_HANDLED || (await runAsTelemetryFlusher());

if (!SKIP_CLI_MAIN) {
  const args = process.argv.slice(2);
  const command = args[0] ?? "";
  const askingHelp = args.includes("--help") || args.includes("-h") || command === "help" || command === "";
  for (const [index, load] of PREWARM.entries()) {
    if (index === 1 && (!BENCH_COMMANDS.has(command) || askingHelp)) continue;
    try {
      await load();
    } catch { /* the real import below reports what actually went wrong */ }
    paintStartupProgress();
  }
}

// Undefined only on the fast paths, where this module is the running bin, has completed its command and loads
// nothing more: every use of `cli` below is behind the same check, and nothing reads a running bin's own exports (the
// `?.` keeps them undefined there instead of throwing). Typed as the module so the emitted export types are unchanged.
const cli = (SKIP_CLI_MAIN ? undefined : await import("./cli-main.js").catch(endWithoutLoading)) as typeof import("./cli-main.js");
if (!SKIP_CLI_MAIN) paintStartupProgress();

// Freeze the built-in prototypes (P-POLL ruling 51): cli-main's static graph has loaded, and nothing has parsed argv
// or read a file, stdin or a request yet. The heavy families (chat, Studio, harness, bench, deploy, doctor, gateway) are
// dynamic imports in main() (#12848, startup slice 2), so their module bodies evaluate after the freeze. OMEGA_ALLOW_INTRINSIC_MUTATION=1 skips it, with a warning on stderr. Importing
// this module as a library (`main`, `bench`, ...) freezes nothing.
if (!SKIP_CLI_MAIN && IS_MAIN) cli.hardenOmegaEntryPoint({ entry: "omega" });

export const main = cli?.embeddedMain;
export const bench = cli?.bench;
export const delegatedWork = cli?.delegatedWork;
export const createProvider = cli?.createProvider;
export const subagentCommand = cli?.subagentCommand;
export const subagent = cli?.subagent;
export const agentMailbox = cli?.agentMailbox;

/** True for exactly `omega --version` or `omega -v` when the full path would print nothing else (see VERSION_ONLY). */
function answersVersionOnly(): boolean {
  const args = process.argv.slice(2);
  if (args.length !== 1 || (args[0] !== "--version" && args[0] !== "-v")) {
    return false;
  }
  if (process.execArgv.length > 0 || (ownEnv("NODE_OPTIONS") ?? "") !== "") {
    return false;
  }
  const mutation = (Object.hasOwn(process.env, "OMEGA_ALLOW_INTRINSIC_MUTATION") ? process.env["OMEGA_ALLOW_INTRINSIC_MUTATION"] : undefined) ?? "";
  return mutation === "" || mutation === "0";
}

/** True when the fast standalone path may run (no foreign preload and no intrinsic-mutation opt-out). */
function canUseFastStandalonePath(): boolean {
  const args = process.argv.slice(2);
  const command = args[0] ?? "";
  const isTopLevelHelp = args.length === 1 && (command === "--help" || command === "-h" || command === "help");
  if (!isTopLevelHelp && !FAST_STANDALONE_COMMANDS.has(command)) {
    return false;
  }
  if (process.execArgv.length > 0 || (ownEnv("NODE_OPTIONS") ?? "") !== "") {
    return false;
  }
  const mutation = (Object.hasOwn(process.env, "OMEGA_ALLOW_INTRINSIC_MUTATION") ? process.env["OMEGA_ALLOW_INTRINSIC_MUTATION"] : undefined) ?? "";
  return mutation === "" || mutation === "0";
}

function ownEnv(name: string): string | undefined {
  return Object.hasOwn(process.env, name) ? process.env[name] : undefined;
}

/**
 * This build's version, read as `cliVersion()` (cli-version.ts) reads it: the `version` of the package.json beside or above
 * the code, else "0.0.0-dev". The bin looks in its own folder first, then its parent, so it reads the file cliVersion() reads
 * in both layouts: in the workspace build cli-main.js sits beside index.js in dist/, which has no package.json, so both
 * read dist/../package.json; in the bundle the entry (omega.mjs) sits beside the release-stamped package.json and
 * cli-main one folder down in chunks/, so both read the entry's own folder's package.json.
 */
function binVersion(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  for (const candidate of [path.join(here, "package.json"), path.join(here, "..", "package.json")]) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(candidate, "utf8"));
      const version = typeof parsed === "object" && parsed !== null && Object.hasOwn(parsed, "version") ? (parsed as { readonly version: unknown }).version : undefined;
      if (typeof version === "string" && version.length > 0) {
        return version;
      }
    } catch {
      // try the next candidate
    }
  }
  return "0.0.0-dev";
}

function isMainModule(): boolean {
  const entrypoint = process.argv[1];
  if (entrypoint === undefined) {
    return false;
  }
  const modulePath = fileURLToPath(import.meta.url);
  try {
    return realpathSync(entrypoint) === realpathSync(modulePath);
  } catch {
    return path.resolve(entrypoint) === modulePath;
  }
}

if (!SKIP_CLI_MAIN && IS_MAIN) {
  cli.runMainUntilExit().catch((caught: unknown) => { tellLauncher(caught); stopStartupProgress(); if (nodeTooOld(caught) !== undefined) return endWithoutLoading(caught); const error = cli.explainOmegaHomePermission(caught);
    cli.writeStderrUnmasked(`${error instanceof Error ? error.message : String(error)}\n${cli.boundaryRefusalDetailLines(error)}`);
    process.exitCode = 1;
  });
}

// A reader that closes the pipe early (`omega help --internal | head -2`) ends the command quietly, as other CLIs
// do; Node printed an unhandled `write EPIPE` stack trace. Registered in the tick that calls `runMain()`, before
// any of its writes can fail (a stream reports a write error on a later tick). Terminals report the same disconnect
// as EIO.
if (IS_MAIN) {
  installBrokenPipeHandlers([process.stdout]);
  // stderr carries diagnostics, not the command's result. When its reader is gone (a parent that closed the pipe),
  // the command still finishes and exits with its own code; Node crashed on the unhandled `write EPIPE` instead and
  // exited 1. Later writes to the closed stream report nothing. Any other stream error still throws.
  // The terminal of a full-screen chat is the exception: it ends the chat, as on stdout.
  installDiagnosticsPipeHandler(process.stderr);
}

/**
 * The detached telemetry flusher (telemetry/detached-flush.ts, TELEMETRY_FLUSH_ARG): this program, started again by
 * the telemetry client at exit with one hidden argument. It sends the queued events and exits, loading only the
 * telemetry modules: no command runs, nothing is written to the terminal, and cli-main never loads. Defined last so
 * the line numbers above are unchanged.
 */
async function runAsTelemetryFlusher(): Promise<boolean> {
  if (!IS_MAIN || process.argv.length !== 3 || process.argv[2] !== "--omega-internal-telemetry-flush") return false;
  const { telemetryFlushChildMain } = await import("./telemetry/detached-flush.js");
  await telemetryFlushChildMain();
  return true;
}

/** An error ended the command. The launcher counts a chat that a missing or damaged file of omega ended (chat/start-is-good.ts). */
function tellLauncher(error: unknown): void {
  (globalThis as { readonly [key: symbol]: ((error: unknown, isAny: true) => void) | undefined })[Symbol.for("omega.start-failed")]?.(error, true);
}

/** The launcher's own words for a Node that is too old (scripts/launcher-env-file.mjs), in the bundle; the bin of the source asks by itself. */
declare const __OMEGA_NODE_TOO_OLD__: string | undefined;

/**
 * What to say in place of `error` when it came from a Node without node:sqlite: omega.mjs was started past the launcher, which looks at
 * the version first. Nothing is refused before: help, `doctor` and other commands that need no store work on such a Node, too.
 */
function nodeTooOld(error: unknown): string | undefined {
  const version = process.versions.node;
  const clean = version.startsWith("v") ? version.slice(1) : version;
  const [major, minor] = clean.split(".").map(Number);
  const belowFloor =
    !Number.isInteger(major) ||
    !Number.isInteger(minor) ||
    major! < MIN_NODE_MAJOR ||
    (major === MIN_NODE_MAJOR && minor! < MIN_NODE_MINOR);
  if (isBuiltin("node:sqlite") && !belowFloor) return undefined;
  if (!(error instanceof Error)) return undefined;
  const code = Object.hasOwn(error, "code") ? (error as NodeJS.ErrnoException).code : undefined;
  const isItsFault =
    (typeof code === "string" && OLD_NODE_ERROR_CODES.has(code)) || OLD_NODE_ERROR_PATTERN.test(error.message);
  if (!isItsFault) return undefined;
  const shown = version.startsWith("v") ? version : `v${version}`;
  const template = typeof __OMEGA_NODE_TOO_OLD__ === "string" ? __OMEGA_NODE_TOO_OLD__ : DEFAULT_NODE_TOO_OLD;
  return template.replace("{version}", shown);
}

function endWithoutLoading(error: unknown): never {
  const words = IS_MAIN ? nodeTooOld(error) : undefined;
  if (words === undefined) throw error;
  stopStartupProgress();
  process.stderr.write(words);
  process.exit(1);
}
