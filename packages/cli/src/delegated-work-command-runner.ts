// Runs the commands a delegated-work review or merge records (`--review-command`, `--merge-command`).
// They run only inside the delegated worker's configured sandbox, at the worker's root (the session's sandbox root, else
// --cwd; neither refuses), only when they belong to a small allowlist, with a time and output bound and no network unless
// that sandbox allows it. git runs on allowlists: four subcommands, each with only its listed options; an explicit
// --git-dir/--work-tree after a check that the repository does not redirect outside the root (its git and common directory
// inside the root, no symlink, outside hard link or special file anywhere in them, no object redirect); for git merge and
// git apply, no submodule repository git could open (no modules directory in the git or common directory); for git
// apply, no path of the patch below a work-tree symlink, none that is a symlink, and no symlink the patch creates or
// changes a path to or from; a fixed safe config and a whole safe environment, so config the worker wrote cannot start
// a program or move the work tree.
// Every git, the checks' own included, runs under kernel confinement (delegated-work-git-confinement.ts), whatever the
// worker's sandbox mode (a docker session's review and merge git runs on the host under it too): on macOS seatbelt,
// git run by the absolute real path the profile was built for (never one inside the worker's directory or the run
// HOME), file writes only under the worker's directory and the run's empty HOME, no reads under /Users, /Volumes,
// /private/tmp or /private/var/folders but the worker's directory, the run HOME and git's own install, the home
// credential stores unreadable, no network, and no system service acting for it: every mach-service lookup denied but
// opendirectoryd's account lookups, no preference write, no LaunchServices open, no Apple event, no other terminal's
// device (no write of any kind, mode and owner included) and no revoke of any device, no POSIX or SysV IPC object (SysV
// creation denied by syscall number too), no signal outside the sandbox, no IOKit property set, no change to another
// process's priority, and no /bin/launchctl (a program speaking launchd's private protocol over its bootstrap port
// directly is not covered); other processes' paths, arguments and open files stay readable; where no confinement can be held (Linux until its mount-namespace launcher
// exists, Windows, no sandbox-exec, a profile it cannot apply, a git that cannot start under it, no git on an absolute
// PATH entry outside the worker's directory and the run HOME, an empty or relative host home, a worker's directory that
// is the host home, holds it or holds or lies inside a credential store) every git is refused before any git runs in
// the worker's directory, and a launcher that fails before git starts is recorded not_run. A write through a
// hard link is not stopped by the kernel (it checks the path git opened, not the file's other names): the check that
// refuses any hard link to elsewhere in the git directory is the only guard for it. The rules above stay in front of
// the kernel as defence in depth, and the outcome's metadata names the confinement that held (`confinement: "seatbelt"`).
// A refusal is recorded as not_run, names the command's class and never repeats the command line, which may hold a secret.
import { existsSync, readFileSync } from "node:fs";
import { lstat, mkdtemp, opendir, readdir, readFile, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  assertRemoteSandboxCommandAllowed,
  createSandbox,
  type DelegatedWorkCommandStatus,
  type DelegatedWorkSession,
  type JsonObject,
  type Sandbox,
  type SandboxPolicy
} from "@omega/core";
import { GIT_CAPTURE_SAFE_CONFIG, GIT_CAPTURE_SAFE_ENV, runGitCapture } from "./code-worker-patch-capture-persistence.js";
import { resolveDelegatedWorkGitConfinement, seatbeltLaunchFailure, type DelegatedWorkGitConfinement, type HeldDelegatedWorkGitConfinement } from "./delegated-work-git-confinement.js";
import { regExpTest } from "./own-fields.js";

/** Runs one of the checks' own git commands (config, rev-parse, ls-files, apply --numstat/--summary) under the run's confinement. */
type GitCapture = (cwd: string, args: readonly string[]) => ReturnType<typeof runGitCapture>;

/** Longest a recorded command may run before it is stopped (milliseconds). */
export const DELEGATED_WORK_COMMAND_TIMEOUT_MS = 120_000;
/** Most output bytes kept per stream of one command. */
export const DELEGATED_WORK_COMMAND_MAX_OUTPUT_BYTES = 256 * 1024;
/** Most entries the check walks in a repository's git and common directory before every git command; a bigger one is refused, not run. */
export const DELEGATED_WORK_GIT_DIR_MAX_ENTRIES = 50_000;

const GIT_SUBCOMMANDS = ["apply", "merge", "diff", "status"] as const;
type GitSubcommand = typeof GIT_SUBCOMMANDS[number];
const TEST_COMMANDS = ["npm test", "npm run test", "pnpm test", "pnpm run test", "yarn test", "yarn run test"];

/** The options one git subcommand may take; every other option is refused, so are unique prefixes and `--no-*` forms not listed. */
export interface GitOptionAllowlist {
  /** Allowed exactly as written. */
  readonly flags: readonly string[];
  /** An option and its attached value, matched whole. */
  readonly patterns?: readonly RegExp[];
  /** `--name=<path>`: the value is checked like a path argument. */
  readonly pathValued?: readonly string[];
  /** Takes the next word as its value (a message, not a path). */
  readonly withValue?: readonly string[];
}

/** Each subcommand's option allowlist. Arguments that are not options (and every word after `--`) are relative paths, branch or patch names. */
export const GIT_OPTION_ALLOWLIST: Readonly<Record<GitSubcommand, GitOptionAllowlist>> = {
  status: {
    flags: ["--short", "-s", "--branch", "-b", "--long", "--porcelain", "--porcelain=v1", "--porcelain=v2", "-z", "--ignored", "--no-renames",
      "-uno", "-unormal", "-uall", "--untracked-files=no", "--untracked-files=normal", "--untracked-files=all"]
  },
  diff: {
    flags: ["--stat", "--numstat", "--shortstat", "--name-only", "--name-status", "--summary", "--check", "--cached", "--staged", "--exit-code", "--quiet",
      "--patch", "-p", "--text", "-a", "--binary", "--no-color", "--no-renames", "--find-renames", "-M", "--ignore-all-space", "-w", "--ignore-space-change", "-b"],
    patterns: [/^--unified=\d{1,4}$/u, /^-U\d{1,4}$/u, /^--diff-filter=[ACDMRTUXBacdmrtuxb]+$/u]
  },
  apply: {
    flags: ["--check", "--index", "--cached", "--3way", "-3", "--stat", "--numstat", "--summary", "--reverse", "-R", "--reject", "--recount", "--allow-empty",
      "--ignore-whitespace", "--ignore-space-change", "--verbose", "-v", "--quiet", "-q"],
    patterns: [/^-p\d{1,3}$/u, /^--whitespace=(?:nowarn|warn|fix|error|error-all)$/u],
    pathValued: ["--include=", "--exclude="]
  },
  merge: {
    flags: ["--no-edit", "--no-ff", "--ff", "--ff-only", "--squash", "--no-commit", "--commit", "--stat", "--no-stat", "--allow-unrelated-histories",
      "--quiet", "-q", "--verbose", "-v"],
    withValue: ["-m"]
  }
};

/**
 * Options added right after the subcommand: diff runs no external diff or textconv, and merge never opens an editor or verifies a signature (so no gpg program starts). The allowlist refuses each negation.
 */
const GIT_FORCED_OPTIONS: Readonly<Record<GitSubcommand, readonly string[]>> = {
  diff: ["--no-ext-diff", "--no-textconv"], status: [], merge: ["--no-edit", "--no-verify-signatures"], apply: []
};

/**
 * Forced after the worker's last leading option, before the first word that is not an option (a path, a revision) or a
 * `--`, since git diff refuses an option after a non-option word: status and diff never look inside a submodule. No
 * allowlisted option can take it back (no `--recurse-submodules`, no `--ignore-submodules`, no `--no-*`).
 */
const GIT_LAST_OPTIONS: Readonly<Record<GitSubcommand, readonly string[]>> = {
  diff: ["--ignore-submodules=all"], status: ["--ignore-submodules=all"], merge: [], apply: []
};

function withLastOptions(sub: GitSubcommand, rest: readonly string[]): string[] {
  const last = GIT_LAST_OPTIONS[sub];
  const withValue = GIT_OPTION_ALLOWLIST[sub].withValue ?? [];
  let at = 0;
  while (at < rest.length && rest[at] !== "--" && rest[at]!.startsWith("-")) at += withValue.includes(rest[at]!) ? 2 : 1;
  at = Math.min(at, rest.length);
  return [...rest.slice(0, at), ...last, ...rest.slice(at)];
}

/**
 * Settings each allowlisted git runs with, before the subcommand: the patch capture's (no fsmonitor, external diff, hooks
 * or pager), no transport for any protocol, submodules summarised and not recursed into, no signing or signature program,
 * no ssh, credential, askpass or editor program, the built-in merge strategy, and no automatic gc or maintenance.
 */
export const GIT_RUN_SAFE_CONFIG: readonly string[] = [...GIT_CAPTURE_SAFE_CONFIG, ...[
  "protocol.allow=never", "protocol.file.allow=never", "protocol.git.allow=never", "protocol.ssh.allow=never", "protocol.http.allow=never", "protocol.https.allow=never",
  "diff.submodule=short", "submodule.recurse=false", "status.submoduleSummary=false",
  "gpg.format=openpgp", "gpg.program=false", "gpg.openpgp.program=false", "gpg.x509.program=false", "gpg.ssh.program=false", "gpg.ssh.defaultKeyCommand=false",
  "commit.gpgSign=false", "tag.gpgSign=false", "merge.verifySignatures=false",
  "core.sshCommand=false", "credential.helper=", "core.editor=:", "sequence.editor=:", "core.askPass=", "uploadpack.packObjectsHook=",
  "pull.twohead=ort", "pull.octopus=octopus", "gc.auto=0", "maintenance.auto=false", "core.alternateRefsCommand="
].flatMap((setting) => ["-c", setting])];

/**
 * The whole environment each allowlisted git gets on top of the sandbox's own PATH and temp variables (the sandbox passes
 * no other host variable): an empty HOME outside the root, which is also its TMPDIR (the only place outside the root a
 * confined git may write), no system or user config, no editor, pager, askpass or ssh program, no prompt, lazy fetch or
 * protocol, no optional locks, the C locale.
 */
function gitRunEnv(home: string): Record<string, string> {
  return {
    ...GIT_CAPTURE_SAFE_ENV, HOME: home, TMPDIR: home, GIT_EDITOR: ":", GIT_SEQUENCE_EDITOR: ":", GIT_PAGER: "cat", PAGER: "cat", GIT_ASKPASS: "", SSH_ASKPASS: "",
    GIT_SSH_COMMAND: "false", GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "", LC_ALL: "C"
  };
}

export type DelegatedWorkCommandClass = "shell-syntax" | "git-subcommand" | "git-option" | "path-outside-sandbox" | "program" | "test-command";

export interface RecordedCommandOutcome {
  readonly cmd: string;
  readonly status: DelegatedWorkCommandStatus;
  readonly exitCode?: number;
  readonly metadata: JsonObject;
}

export interface RunRecordedCommandsInput {
  /** The worker's session; none (a merge of reviews only) runs under the default local policy. */
  readonly session?: DelegatedWorkSession;
  /** Where commands start when the session names no sandbox root (`--cwd`); with neither, every command is refused. */
  readonly cwd?: string;
  readonly commands: readonly string[];
  readonly timeoutMs?: number;
  readonly maxOutputBytes?: number;
  /** Replaces the sandbox built from the session's policy (tests). */
  readonly sandbox?: Sandbox;
  /** Replaces DELEGATED_WORK_GIT_DIR_MAX_ENTRIES (tests). */
  readonly gitDirMaxEntries?: number;
  /**
   * Replaces the confinement resolved for this host (tests): a test that replaces `sandbox` to read the argv passes one
   * whose `wrap` returns the command unchanged, and a refusal stands for a host that cannot confine.
   */
  readonly gitConfinement?: DelegatedWorkGitConfinement;
  /** The home directory whose credential stores a confined git cannot read (tests). Default: `os.homedir()`. */
  readonly hostHome?: string;
  /**
   * Test only, never set by the CLI: run git (one of the four subcommands, any option) with none of the path rules, the
   * repository checks, the safe config, forced options or safe environment, so a test can show the kernel confinement
   * alone stops each escape the rules were written for. Confinement itself is never switched off.
   */
  readonly withoutPathRulesForTests?: boolean;
}

export function refusalMessage(commandClass: DelegatedWorkCommandClass): string {
  const allowed = "git apply, git merge, git diff, git status (each with only its listed options), or the project's declared test command (package.json scripts.test)";
  return `Refused: the delegated-work command is outside the allowlist (class: ${commandClass}). Allowed: ${allowed}. Pass --no-run-commands to record it without running it.`;
}

function words(line: string): string[] | undefined {
  const out: string[] = [];
  let current = "";
  let quote: string | undefined;
  let started = false;
  for (const char of line) {
    if (quote !== undefined) {
      if (char === quote) quote = undefined;
      else current += char;
    } else if (char === "'" || char === "\"") {
      quote = char;
      started = true;
    } else if (/\s/u.test(char)) {
      if (started || current.length > 0) out.push(current);
      current = "";
      started = false;
    } else current += char;
  }
  if (quote !== undefined) return undefined;
  if (started || current.length > 0) out.push(current);
  return out;
}

const SHELL_SYNTAX = /[;&|<>`$(){}\\\n\r\u0000*?[\]~!#]/u;

/** The argv a recorded line may run, or the class it is refused as. */
export function allowedCommandArgv(line: string, root: string): { readonly argv: string[] } | { readonly refused: DelegatedWorkCommandClass } {
  const argv = SHELL_SYNTAX.test(line) ? undefined : words(line);
  if (argv === undefined || argv.length === 0) return { refused: "shell-syntax" };
  if (argv[0] === "git") {
    const sub = argv[1];
    if (sub === undefined || !(GIT_SUBCOMMANDS as readonly string[]).includes(sub)) return { refused: "git-subcommand" };
    const refused = refusedGitArguments(sub as GitSubcommand, argv.slice(2));
    return refused === undefined ? { argv } : { refused };
  }
  if (TEST_COMMANDS.includes(argv.join(" "))) {
    if (declaresTestScript(root)) return { argv };
    return { refused: "test-command" };
  }
  return { refused: "program" };
}

/** Relative, inside the root once normalised: not absolute (POSIX or Windows) and no `..` segment. */
function insideRoot(value: string): boolean {
  return value.length > 0 && !path.posix.isAbsolute(value) && !path.win32.isAbsolute(value) && !value.split(/[\\/]/u).includes("..");
}

/** The class a git subcommand's arguments are refused as, or undefined when every option is on its allowlist and every path stays inside the root. */
function refusedGitArguments(sub: GitSubcommand, rest: readonly string[]): DelegatedWorkCommandClass | undefined {
  const allow = GIT_OPTION_ALLOWLIST[sub];
  let positional = false;
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index]!;
    if (!positional && arg === "--") {
      positional = true;
      continue;
    }
    if (!positional && arg.startsWith("-")) {
      if (allow.flags.includes(arg) || allow.patterns?.some((pattern) => pattern.test(arg)) === true) continue;
      if (allow.withValue?.includes(arg) === true) {
        if (index + 1 >= rest.length) return "git-option";
        index += 1;
        continue;
      }
      const pathOption = allow.pathValued?.find((prefix) => arg.startsWith(prefix));
      if (pathOption === undefined) return "git-option";
      if (!insideRoot(arg.slice(pathOption.length))) return "path-outside-sandbox";
      continue;
    }
    if (!insideRoot(arg)) return "path-outside-sandbox";
  }
  return undefined;
}

/**
 * The only repository config keys a worker's repository may carry (compared lower-cased); any other key is refused, since
 * each one else (core.fsmonitor, core.hooksPath, core.worktree, diff.external, filter.*, merge.*.driver, core.askPass,
 * sequence.editor, core.pager, include*, ...) can start a program or move the work tree. Besides the spec's core.bare,
 * core.repositoryformatversion, core.filemode, core.logallrefupdates and extensions.*, `git init` itself writes
 * core.ignorecase, core.precomposeunicode and core.symlinks on some systems, and a merge commit needs user.name/user.email.
 */
const GIT_CONFIG_KEY_ALLOWLIST = /^(?:core\.(?:bare|repositoryformatversion|filemode|logallrefupdates|ignorecase|precomposeunicode|symlinks)|extensions\..+|user\.(?:name|email))$/u;

function redirectKeyName(key: string): string {
  if (key.startsWith("includeif.")) return "includeIf.*";
  if (key.startsWith("include.")) return "include.path";
  return key === "core.hookspath" ? "core.hooksPath" : key;
}

/** A small regular file's text, or undefined (missing, a symlink, a FIFO or a device would otherwise redirect or hang the read). */
async function readRegularFile(file: string): Promise<string | undefined> {
  const info = await lstat(file).catch(() => undefined);
  if (info === undefined || !info.isFile() || info.size > 64 * 1024) return undefined;
  return await readFile(file, "utf8").catch(() => undefined);
}

/**
 * A linked worktree's git directory and common directory, when the root's `.git` file names a git directory whose own
 * `gitdir` file points back to this `.git` and which is `<common directory>/worktrees/<name>` (what `git worktree add`
 * writes); otherwise undefined.
 */
async function linkedWorktree(top: string, dotGit: string): Promise<{ readonly gitDir: string; readonly commonDir: string } | undefined> {
  try {
    const named = /^gitdir: (.+?)\r?\n?$/u.exec((await readRegularFile(dotGit)) ?? "")?.[1];
    if (named === undefined) return undefined;
    const gitDir = await realpath(path.resolve(top, named));
    if (!(await stat(gitDir)).isDirectory()) return undefined;
    const back = (await readRegularFile(path.join(gitDir, "gitdir")))?.trim();
    if (back === undefined || back.length === 0 || await realpath(path.resolve(gitDir, back)) !== dotGit) return undefined;
    const common = (await readRegularFile(path.join(gitDir, "commondir")))?.trim();
    if (common === undefined || common.length === 0) return undefined;
    const commonDir = await realpath(path.resolve(gitDir, common));
    if (path.dirname(gitDir) !== path.join(commonDir, "worktrees")) return undefined;
    return (await stat(commonDir)).isDirectory() ? { gitDir, commonDir } : undefined;
  } catch {
    return undefined;
  }
}

type GitSetup = { readonly top: string; readonly gitDir: string; readonly commonDir: string; readonly prefix: readonly string[] } | { readonly refusal: string };

/**
 * Files in a git or common directory that make git read objects or history from elsewhere: alternates (another
 * repository's object store), http-alternates, grafts. The environment's GIT_ALTERNATE_OBJECT_DIRECTORIES is never
 * passed (git gets a whole safe environment), so these files are the remaining way.
 */
const GIT_OBJECT_REDIRECT_FILES = [path.join("objects", "info", "alternates"), path.join("objects", "info", "http-alternates"), path.join("info", "grafts")];

/**
 * Why a git or common directory's objects could come from outside it, or undefined: a listed file exists, `objects` is
 * not a real directory, or `objects`, `objects/pack` or `objects/info` holds a symlink (a pack or fan-out directory read
 * from another object store).
 */
async function objectRedirect(dir: string): Promise<string | undefined> {
  for (const file of GIT_OBJECT_REDIRECT_FILES) {
    if (await lstat(path.join(dir, file)).then(() => true, () => false)) return `the repository has ${file.split(path.sep).join("/")}, which reads objects or history from elsewhere`;
  }
  const objects = await lstat(path.join(dir, "objects")).catch(() => undefined);
  if (objects === undefined) return undefined;
  if (!objects.isDirectory()) return "the repository's objects directory is not a real directory (a symlink reads another object store)";
  for (const sub of ["", "pack", "info"]) {
    const entries = await readdir(path.join(dir, "objects", sub), { withFileTypes: true }).catch(() => undefined);
    if (entries?.some((item) => item.isSymbolicLink()) === true) return `the repository's objects${sub === "" ? "" : `/${sub}`} directory holds a symlink, which reads another object store`;
  }
  return undefined;
}

/** `candidate` is `top` itself (when `orTop`) or below it; both are real paths. */
function within(top: string, candidate: string, orTop = false): boolean {
  const relative = path.relative(top, candidate);
  if (relative === "") return orTop;
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

/**
 * Why git could reach outside the root through an entry of the git and common directory, or undefined. Every entry is
 * lstat'ed, at most `budget` of them, and anything git could read or write through refuses, not only the files listed
 * so far: a symlink anywhere (a loose object, pack or fan-out directory, MERGE_MSG, logs/HEAD, refs/heads, packed-refs,
 * info/exclude, rr-cache), a FIFO, socket or device, and a regular file with more hard links than the walk found (git
 * writes MERGE_MSG and appends to logs in place, so a hard link to a file outside is written through; a `clone --local`
 * repository, whose objects are hard links into its source, is refused too). So does an entry that cannot be read, or
 * a git directory with more entries than the budget.
 */
async function gitDirEscape(dirs: readonly string[], budget: number): Promise<string | undefined> {
  const linked = new Map<string, { readonly nlink: bigint; seen: bigint }>();
  const pending = [...dirs];
  let entries = 0;
  try {
    while (pending.length > 0) {
      const dir = pending.pop()!;
      for await (const item of await opendir(dir)) {
        entries += 1;
        if (entries > budget) return `the repository's git directory holds more than ${budget} entries, too many to check`;
        const info = await lstat(path.join(dir, item.name), { bigint: true });
        if (info.isSymbolicLink()) return "the repository's git directory holds a symlink, which git would read or write through";
        if (info.isDirectory()) {
          pending.push(path.join(dir, item.name));
          continue;
        }
        if (!info.isFile()) return "the repository's git directory holds a FIFO, socket or device";
        if (info.nlink > 1n) {
          const key = `${info.dev}:${info.ino}`;
          const known = linked.get(key) ?? { nlink: info.nlink, seen: 0n };
          known.seen += 1n;
          linked.set(key, known);
        }
      }
    }
  } catch {
    return "the repository's git directory cannot be read in full";
  }
  for (const { nlink, seen } of linked.values()) {
    if (seen < nlink) return "the repository's git directory holds a hard link to a file elsewhere, which git would write through";
  }
  return undefined;
}

/** A path's real path, or for a path that does not exist, its nearest existing ancestor's real path joined with the rest. */
async function realOrNearest(file: string): Promise<string> {
  const real = await realpath(file).catch(() => undefined);
  if (real !== undefined) return real;
  const parent = path.dirname(file);
  return parent === file ? file : path.join(await realOrNearest(parent), path.basename(file));
}

/** Whether a `worktrees/<name>/gitdir` in the common directory names a path outside the root (git keeps that worktree's place there). */
async function worktreeOutside(top: string, commonDir: string): Promise<boolean> {
  const dir = path.join(commonDir, "worktrees");
  const names = await readdir(dir).catch((error: NodeJS.ErrnoException) => error.code === "ENOENT" ? [] : undefined);
  if (names === undefined) return true;
  for (const name of names) {
    const file = path.join(dir, name, "gitdir");
    // Only a missing gitdir (a worktree git prunes) is skipped; one that cannot be read as a small regular file refuses.
    if (!(await lstat(file).then(() => true, () => false))) continue;
    const back = (await readRegularFile(file))?.trim();
    if (back === undefined || back.length === 0) return true;
    if (!within(top, await realOrNearest(path.resolve(dir, name, back)))) return true;
  }
  return false;
}

/** A mode `git apply --summary` prints is a symlink's (S_IFLNK), whatever bits git keeps besides the type. */
function symlinkMode(mode: string | undefined): boolean {
  return mode !== undefined && (Number.parseInt(mode, 8) & 0o170000) === 0o120000;
}

/**
 * Whether one `git apply --summary` listing creates or deletes a path with a symlink's mode, or changes a path's mode to
 * or from one. Read forward and with -R, a deletion is the other direction's creation (git prints a reversed creation's
 * mode only sometimes, so both words are matched). A rename or copy line carries no mode; that source is checked as a
 * patch path that already is a symlink.
 */
function summaryChangesSymlink(summary: string): boolean {
  for (const line of summary.split("\n")) {
    if (symlinkMode(/^ (?:create|delete) mode ([0-7]+) /u.exec(line)?.[1])) return true;
    const change = /^ mode change ([0-7]+) => ([0-7]+)(?: |$)/u.exec(line);
    if (change !== null && (symlinkMode(change[1]) || symlinkMode(change[2]))) return true;
  }
  return false;
}

/**
 * For git apply: why the patch file, or a path the patch writes, could lead outside the root through a symlink, or
 * undefined. git apply --index and --3way write through a symlinked directory (git apply alone refuses "beyond a
 * symbolic link"; git merge, checked with real git, writes through none, so only apply is checked); the patch itself
 * can retarget a symlink before git writes below it (a tracked `a -> sub` retargeted outside, then `z/x` written
 * through an untracked `z -> a`), so where a symlink points before git runs proves nothing; and git compares names byte
 * for byte, so on a volume that folds names (case, Unicode form, U+017F and s: macOS and Windows by default) a patch
 * that creates symlink `X` and then writes `X'/x` writes through it, though `X'` is not `X` to git. So the rule does
 * not depend on the filesystem or on folding names. The paths are git's own: `apply --numstat -z` and `apply
 * --summary`, forward and with -R (so both names of a rename), run on each patch file alone (git applies the files one
 * by one, so an earlier one is written before a later one fails) with the worker's options that change how a patch
 * parses (-p<n>, --recount, --allow-empty). A file git cannot parse that way, git apply cannot parse either and writes
 * nothing from. Refused, in this order: a symlink as a leading component (any directory) of a patch path, wherever it
 * points, inside the root or not, tracked or untracked, as git apply alone does; a patch path that is itself a
 * work-tree symlink (the patch would retarget, rename, copy or remove it); any patch in the set that creates a path
 * with a symlink's mode (120000), deletes one, or changes a mode to or from it; and a patch path that is a symlink in
 * the index.
 */
async function applyEscape(top: string, prefix: readonly string[], rest: readonly string[], capture: GitCapture): Promise<string | undefined> {
  const parsing = rest.filter((arg) => /^-p\d{1,3}$/u.test(arg) || arg === "--recount" || arg === "--allow-empty");
  const files: string[] = [];
  let positional = false;
  for (const arg of rest) {
    if (!positional && arg === "--") positional = true;
    else if (positional || !arg.startsWith("-")) files.push(arg);
  }
  const paths = new Set<string>();
  let changesSymlink = false;
  // With no patch file git apply reads an empty standard input and writes nothing.
  for (const file of files) {
    const info = await lstat(path.resolve(top, file)).catch((error: NodeJS.ErrnoException) => error.code === "ENOENT" ? null : undefined);
    // A missing patch file fails in git itself, and nothing is read from it.
    if (info === null) continue;
    const real = info === undefined ? undefined : await realpath(path.resolve(top, file)).catch(() => undefined);
    if (real === undefined || !within(top, real)) return "the patch file does not resolve inside the worker's directory (a symlink that leads outside)";
    for (const reverse of [[], ["-R"]]) {
      const listed = await capture(top, [...prefix, "apply", "--numstat", "-z", ...reverse, ...parsing, "--", file]);
      if (listed.truncated === true || listed.timedOut === true) return "the paths the patch writes cannot be listed in full";
      for (const record of listed.exitCode === 0 ? listed.stdout.split("\0") : []) {
        const name = /^(?:\d+|-)\t(?:\d+|-)\t(.+)$/su.exec(record)?.[1];
        if (name !== undefined) paths.add(name);
      }
      const summary = await capture(top, [...prefix, "apply", "--summary", ...reverse, ...parsing, "--", file]);
      if (summary.truncated === true || summary.timedOut === true) return "the paths the patch writes cannot be listed in full";
      if (summary.exitCode === 0 && summaryChangesSymlink(summary.stdout)) changesSymlink = true;
    }
  }
  for (const name of paths) {
    let at = top;
    const parts = name.split("/").filter((segment) => segment.length > 0);
    for (const [index, part] of parts.entries()) {
      at = path.join(at, part);
      const info = await lstat(at).catch((error: NodeJS.ErrnoException) => error.code === "ENOENT" || error.code === "ENOTDIR" ? null : undefined);
      if (info === undefined) return "a path the patch writes cannot be checked";
      if (info === null) break;
      if (info.isSymbolicLink()) {
        if (index < parts.length - 1) return "a leading directory of a path the patch writes is a work-tree symlink (refused wherever it points: the patch can retarget it, or a symlink it resolves through, before git apply --index or --3way writes below it)";
        return "a path the patch writes is itself a work-tree symlink (git apply would retarget, rename, copy or remove a symlink, and is not run for any patch that creates or changes one)";
      }
      if (!info.isDirectory()) break;
    }
  }
  if (changesSymlink) return "the patch creates a symlink, deletes one or changes a path to or from one (git apply --summary lists mode 120000), and git apply is not run for any patch that creates or changes a symlink (on a volume that folds names, git can write through a symlink the patch creates under another spelling)";
  if (paths.size > 0) {
    const index = await capture(top, [...prefix, "ls-files", "--stage", "-z"]);
    if (index.exitCode !== 0 || index.truncated === true || index.timedOut === true) return "the repository's index cannot be listed in full to check the patch paths for symlinks";
    for (const record of index.stdout.split("\0")) {
      const link = /^120000 [0-9a-f]+ \d\t(.+)$/su.exec(record)?.[1];
      if (link !== undefined && paths.has(link)) return "a path the patch writes is a symlink in the index (git apply would retarget, rename, copy or remove a symlink, and is not run for any patch that creates or changes one)";
    }
  }
  return undefined;
}

/** Whether a path exists (as anything, a symlink included); an lstat that fails for another reason than a missing path counts as existing, so the check refuses. */
async function present(file: string): Promise<boolean> {
  return await lstat(file).then(() => true, (error: NodeJS.ErrnoException) => error.code !== "ENOENT" && error.code !== "ENOTDIR");
}

/**
 * For git merge and git apply: why git could open a submodule's repository, or undefined. A three-way merge of a gitlink
 * (ort's merge_submodule) opens the submodule's repository and walks its history, and git apply --index reads a
 * submodule's HEAD; that repository's objects can come from anywhere (a `.git` file naming another repository, a nested
 * repository's objects/info/alternates, or `<common directory>/modules/<name>` with alternates), and none of them is
 * checked like the root's own. So refuse when `<common directory>/modules` exists, or `<git directory>/modules` (a
 * linked worktree's own git directory, `<common directory>/worktrees/<name>`, where git looks for that worktree's
 * submodule repositories), when an index entry with mode 160000 (a gitlink) has a `<path>/.git` (a file or a
 * directory), or when the work tree's `.gitmodules` lists a path whose `<path>/.git` exists. With no submodule
 * repository, git merge reports the gitlink "not checked out" and conflicts.
 */
async function submoduleEscape(top: string, gitDir: string, commonDir: string, prefix: readonly string[], capture: GitCapture): Promise<string | undefined> {
  if (await present(path.join(commonDir, "modules"))) return "the repository has a modules directory (<common directory>/modules), a submodule repository git merge or git apply would open and read objects from";
  if (await present(path.join(gitDir, "modules"))) return "the linked worktree's git directory has a modules directory (<git directory>/modules, where git looks for that worktree's submodule repositories), a submodule repository git merge or git apply would open and read objects from";
  const paths = new Set<string>();
  const index = await capture(top, [...prefix, "ls-files", "--stage", "-z"]);
  if (index.exitCode !== 0 || index.truncated === true || index.timedOut === true) return "the repository's index cannot be listed in full to check for submodules";
  for (const record of index.stdout.split("\0")) {
    const gitlink = /^160000 [0-9a-f]+ \d\t(.+)$/su.exec(record)?.[1];
    if (gitlink !== undefined) paths.add(gitlink);
  }
  const modules = path.join(top, ".gitmodules");
  const info = await lstat(modules).catch((error: NodeJS.ErrnoException) => error.code === "ENOENT" ? null : undefined);
  if (info === undefined || (info !== null && !info.isFile())) return "the work tree's .gitmodules is not a regular file, so the submodules it lists cannot be checked";
  if (info !== null) {
    // --file reads that one file and follows no include; exit 1 with no output is no key.
    const listed = await capture(top, ["config", "--file", modules, "--null", "--get-regexp", "^submodule\\..*\\.path$"]);
    const none = listed.exitCode === 1 && listed.stdout.length === 0;
    if (!none && (listed.exitCode !== 0 || listed.truncated === true || listed.timedOut === true)) return "the work tree's .gitmodules cannot be read to check for submodules";
    for (const record of none ? [] : listed.stdout.split("\0")) {
      const at = record.indexOf("\n");
      if (at >= 0) paths.add(record.slice(at + 1));
    }
  }
  for (const name of paths) {
    if (!insideRoot(name)) return "the repository names a submodule path outside the worker's directory";
    if (await present(path.join(top, name, ".git"))) return "a submodule has its own repository (<path>/.git, a file or a directory) that git merge or git apply would open and read objects from (a .git file naming another repository, or alternates)";
  }
  return undefined;
}

function redirectRefusalText(why: string): string {
  return `Refused: ${why}, so git could read or write outside the worker's directory. Pass --no-run-commands to record the command without running it.`;
}

function gitRedirectRefusal(why: string): GitSetup {
  return { refusal: redirectRefusalText(why) };
}

/**
 * What every allowlisted git in this root runs with, before the subcommand: `--no-pager`, the explicit git directory and
 * work tree (both real paths), the safe config and the cleared drivers. Refused unless the root's `.git` is a real
 * directory (no `commondir`) or a linked worktree that points back to it from `<common directory>/worktrees/<name>`; the
 * git directory and common directory are inside the root (so a `git worktree add` made elsewhere is refused: git would
 * write that repository), and each is the root's own `.git` or below a directory named `.git` (any case: git apply and
 * git merge write no path through such a component, so a patch cannot write the repository's own files); neither holds alternates, http-alternates or grafts, nor any symlink, FIFO, socket, device or
 * hard link to a file elsewhere (a bounded walk; too many entries refuses); no `worktrees/<name>/gitdir` names a path
 * outside the root; its config files are regular files that set no key outside the allowlist; and `git rev-parse
 * --show-toplevel` names the root itself.
 */
async function gitSetupFor(root: string, budget: number, capture: GitCapture): Promise<GitSetup> {
  let top: string;
  try {
    top = await realpath(root);
  } catch {
    return gitRedirectRefusal("the worker's directory cannot be resolved");
  }
  const dotGit = path.join(top, ".git");
  const entry = await lstat(dotGit).catch(() => undefined);
  let gitDir: string;
  let commonDir: string;
  let configFiles: string[];
  if (entry?.isDirectory() === true) {
    if (await lstat(path.join(dotGit, "commondir")).then(() => true, () => false)) {
      return gitRedirectRefusal("the repository's .git directory names another common directory (.git/commondir)");
    }
    gitDir = dotGit;
    commonDir = dotGit;
    configFiles = [path.join(dotGit, "config"), path.join(dotGit, "config.worktree")];
  } else if (entry?.isFile() === true) {
    const linked = await linkedWorktree(top, dotGit);
    if (linked === undefined) return gitRedirectRefusal("the worker's .git file does not name a linked worktree whose git directory points back to this directory");
    gitDir = linked.gitDir;
    commonDir = linked.commonDir;
    configFiles = [path.join(linked.commonDir, "config"), path.join(linked.gitDir, "config.worktree")];
  } else {
    return gitRedirectRefusal("the worker's directory has no .git directory of its own (or .git is a symlink)");
  }
  if (!within(top, gitDir) || !within(top, commonDir)) {
    return gitRedirectRefusal("the repository's git directory or its common directory is not inside the worker's directory (a git worktree add made elsewhere)");
  }
  // git's own path check (verify_path) keeps git apply and git merge from writing a path with a component named .git (any
  // case), and nothing else: a common directory inside the root under another name (<root>/store) is a work-tree path, so
  // one git apply could write its objects/info/alternates with a first patch file and read an outside blob for a second.
  for (const dir of new Set([gitDir, commonDir])) {
    if (!path.relative(top, dir).split(path.sep).some((part) => part.toLowerCase() === ".git")) {
      return gitRedirectRefusal("the repository's git directory or its common directory is not the worker's own .git or inside a directory named .git, so git apply or git merge could write into it (objects/info/alternates written by one patch file, then read for the next)");
    }
  }
  for (const dir of new Set([gitDir, commonDir])) {
    const redirect = await objectRedirect(dir);
    if (redirect !== undefined) return gitRedirectRefusal(redirect);
  }
  const escape = await gitDirEscape(within(commonDir, gitDir, true) ? [commonDir] : [commonDir, gitDir], budget);
  if (escape !== undefined) return gitRedirectRefusal(escape);
  if (await worktreeOutside(top, commonDir)) return gitRedirectRefusal("the repository's worktrees/<name>/gitdir names a path outside the worker's directory");
  for (const file of configFiles) {
    const info = await lstat(file).catch(() => undefined);
    if (info === undefined) continue;
    if (!info.isFile()) return gitRedirectRefusal("the repository's config is not a regular file");
    // --file reads that one file and follows no include.
    const listed = await capture(top, ["config", "--file", file, "--null", "--name-only", "--list"]);
    if (listed.exitCode !== 0 || listed.truncated === true || listed.timedOut === true) return gitRedirectRefusal("the repository's config cannot be read");
    const redirect = listed.stdout.split("\0").map((key) => key.toLowerCase()).find((key) => key.length > 0 && !regExpTest(GIT_CONFIG_KEY_ALLOWLIST, key));
    if (redirect !== undefined) return gitRedirectRefusal(`the repository's config sets ${redirectKeyName(redirect)}, a key outside the small allowlist (core.bare, core.repositoryformatversion, core.filemode, core.logallrefupdates, extensions.*, and the harmless core.ignorecase, core.precomposeunicode, core.symlinks, user.name, user.email)`);
  }
  const shown = await capture(top, ["rev-parse", "--show-toplevel"]);
  const shownTop = shown.exitCode === 0 && shown.timedOut !== true ? await realpath(shown.stdout.trim()).catch(() => undefined) : undefined;
  if (shownTop !== top) return gitRedirectRefusal("git does not take the worker's directory as the top of its own work tree");
  const located = ["--no-pager", `--git-dir=${gitDir}`, `--work-tree=${top}`];
  const drivers = await gitDriverOverrides(top, located, capture);
  if (drivers === undefined) return { refusal: GIT_DRIVER_REFUSAL };
  return { top, gitDir, commonDir, prefix: [...located, ...GIT_RUN_SAFE_CONFIG, ...drivers] };
}

/**
 * `-c <key>=` for each filter driver, merge driver, diff driver textconv or command and trailer command the repository's
 * config sets (the patch capture clears filter drivers the same way), or undefined when the config cannot be read or a
 * key holds "=" (git cannot clear it).
 */
async function gitDriverOverrides(root: string, located: readonly string[], capture: GitCapture): Promise<string[] | undefined> {
  const listed = await capture(root, [...located, "config", "--null", "--name-only", "--get-regexp",
    "^filter\\.|^merge\\..*\\.driver$|^diff\\..*\\.(textconv|command)$|^trailer\\..*\\.(cmd|command)$"]);
  // git config exits 1 when no key matches.
  if (listed.exitCode === 1 && listed.stdout.length === 0) return [];
  if (listed.exitCode !== 0 || listed.truncated === true || listed.timedOut === true) return undefined;
  const keys = listed.stdout.split("\0").filter((key) => key.length > 0);
  return keys.some((key) => key.includes("=")) ? undefined : keys.flatMap((key) => ["-c", `${key}=`]);
}

const GIT_DRIVER_REFUSAL = "Refused: the repository's git config could not be read, or names a filter, merge or diff driver that git cannot switch off. Pass --no-run-commands to record the command without running it.";
const NO_ROOT_REFUSAL = "Refused: the worker session records no sandbox root and no --cwd was given, so there is no worker directory to run the command in. Pass --cwd <worker directory>, or --no-run-commands to record it without running it.";

function declaresTestScript(root: string): boolean {
  const file = path.join(root, "package.json");
  if (!existsSync(file)) return false;
  try {
    const scripts = (JSON.parse(readFileSync(file, "utf8")) as { scripts?: Record<string, unknown> }).scripts;
    return typeof scripts?.test === "string" && scripts.test.length > 0;
  } catch {
    return false;
  }
}

interface BuiltSandbox {
  readonly sandbox?: Sandbox;
  /** What runs git: the injected sandbox (tests), or a local one at the root whose network the seatbelt profile denies. */
  readonly gitSandbox?: Sandbox;
  /** The session's command allowlist and denylist, which git must pass too. */
  readonly policy?: SandboxPolicy;
  readonly root?: string;
  readonly mode: string;
  readonly refusal?: string;
}

function sandboxFor(session: DelegatedWorkSession | undefined, cwd: string | undefined, given: Sandbox | undefined): BuiltSandbox {
  // A null-prototype copy: a field the session record does not hold itself is absent.
  const configured = session?.sandbox === undefined ? undefined : Object.assign(Object.create(null) as NonNullable<DelegatedWorkSession["sandbox"]>, session.sandbox);
  const mode = configured?.mode ?? "local";
  const named = configured?.root ?? cwd;
  // Never the current directory: a review run from another checkout would check the wrong tree.
  if (named === undefined) return { mode, refusal: NO_ROOT_REFUSAL };
  const root = path.resolve(named);
  if (given !== undefined) return { sandbox: given, gitSandbox: given, root, mode: given.mode };
  if (mode === "none" || mode === "remote") {
    return { root, mode, refusal: `Refused: the worker's sandbox mode is ${mode}, which cannot run review or merge commands here. Pass --no-run-commands to record them without running them.` };
  }
  // Only the session's typed fields: a stored record's env, secretEnv or inheritEnv never reaches a command. Network
  // stays off unless the worker's own sandbox allows it.
  const own = <K extends "network" | "commandAllowlist" | "commandDenylist">(key: K) => configured !== undefined && Object.hasOwn(configured, key) ? configured[key] : undefined;
  const lists = {
    ...(own("commandAllowlist") !== undefined ? { commandAllowlist: own("commandAllowlist") } : {}),
    ...(own("commandDenylist") !== undefined ? { commandDenylist: own("commandDenylist") } : {})
  };
  const policy = { mode, root, network: own("network") ?? "none", inheritEnv: false, ...lists } as SandboxPolicy;
  try {
    // git never gets the network, whatever the session allows: the seatbelt profile it runs under denies every socket,
    // so this sandbox adds no network wrapper of its own (seatbelt cannot nest). Its temp variables are the run's HOME.
    const gitSandbox = createSandbox({ mode: "local", root, network: "full", inheritEnv: false, tempDirectory: "shared" } as SandboxPolicy);
    return { sandbox: createSandbox(policy), gitSandbox, policy, root, mode };
  } catch (error) {
    return { root, mode, refusal: `Refused: the worker's sandbox cannot be created (${error instanceof Error ? error.name : "error"}).` };
  }
}

/** The argv of a git line with any options, for `withoutPathRulesForTests` only: one of the four subcommands, no shell syntax. */
function looseGitArgv(line: string): { readonly argv: string[] } | undefined {
  const argv = SHELL_SYNTAX.test(line) ? undefined : words(line);
  return argv !== undefined && argv[0] === "git" && (GIT_SUBCOMMANDS as readonly string[]).includes(argv[1] ?? "") ? { argv } : undefined;
}

/**
 * Runs each line (or refuses it), one outcome per line. A refusal (allowlist, sandbox mode, no root, a sandbox that
 * cannot be created or that refuses the command, no kernel confinement for git) did not run: it is `not_run` with
 * `refused: true` and the fixed reason. Only a command that ran and exited non-zero or timed out is `failed`.
 */
export async function runRecordedCommands(input: RunRecordedCommandsInput): Promise<RecordedCommandOutcome[]> {
  const built = sandboxFor(input.session, input.cwd, input.sandbox);
  const outcomes: RecordedCommandOutcome[] = [];
  const rootField = built.root !== undefined ? { root: built.root } : {};
  const refuse = (cmd: string, reason: string, commandClass?: DelegatedWorkCommandClass) =>
    outcomes.push({ cmd, status: "not_run", metadata: { executed: false, refused: true, ...(commandClass !== undefined ? { commandClass } : {}), reason, ...rootField } });
  const loose = input.withoutPathRulesForTests === true;
  // Checked before every git command (an earlier command in the batch may have changed the repository); the empty HOME
  // and the confinement are made at the first one, and the HOME is removed at the end.
  let home: string | undefined;
  let confinement: DelegatedWorkGitConfinement | undefined;
  try {
    for (const cmd of input.commands) {
      if (built.root === undefined) {
        refuse(cmd, built.refusal ?? NO_ROOT_REFUSAL);
        continue;
      }
      const decision = (loose ? looseGitArgv(cmd) : undefined) ?? allowedCommandArgv(cmd, built.root);
      if ("refused" in decision) {
        refuse(cmd, refusalMessage(decision.refused), decision.refused);
        continue;
      }
      if (built.sandbox === undefined || built.gitSandbox === undefined) {
        refuse(cmd, built.refusal ?? "Refused: no sandbox.");
        continue;
      }
      const git = decision.argv[0] === "git";
      if (git && built.policy !== undefined) {
        // The session's allowlist and denylist judge git, not the seatbelt driver git runs under.
        try {
          assertRemoteSandboxCommandAllowed(built.policy, "git");
        } catch (error) {
          refuse(cmd, `Refused by the worker's sandbox: ${error instanceof Error ? error.message.split(":")[0]! : "sandbox error"}.`);
          continue;
        }
      }
      let held: HeldDelegatedWorkGitConfinement | undefined;
      if (git) {
        // Before any git runs, the checks' own included: where no confinement holds, nothing runs.
        home ??= await mkdtemp(path.join(tmpdir(), "omega-dw-git-home-"));
        confinement ??= input.gitConfinement ?? resolveDelegatedWorkGitConfinement({ root: built.root, home, ...(input.hostHome !== undefined ? { hostHome: input.hostHome } : {}) });
        if ("refusal" in confinement) {
          refuse(cmd, confinement.refusal);
          continue;
        }
        held = confinement;
      }
      const wrap = held?.wrap;
      // The checks' own git: the run's empty HOME and TMPDIR, and a launcher that fails before git starts is remembered,
      // so the refusal names it rather than what the check could not read.
      let launchFailed = undefined as string | undefined;
      const capture: GitCapture = async (cwd, args) => {
        const result = await runGitCapture(cwd, args, { ...(wrap !== undefined ? { launch: wrap } : {}), ...(home !== undefined ? { env: { HOME: home, TMPDIR: home } } : {}) });
        launchFailed ??= seatbeltLaunchFailure(result);
        return result;
      };
      const setup = git && !loose ? await gitSetupFor(built.root, input.gitDirMaxEntries ?? DELEGATED_WORK_GIT_DIR_MAX_ENTRIES, capture) : undefined;
      if (setup !== undefined && "refusal" in setup) {
        refuse(cmd, launchFailed ?? setup.refusal);
        continue;
      }
      // git merge and git apply: no submodule repository git could open; git apply: no patch path below or at a symlink, no symlink created or changed.
      const writes = decision.argv[1] === "merge" || decision.argv[1] === "apply";
      const pathRefusal = setup === undefined || !writes ? undefined
        : (await submoduleEscape(setup.top, setup.gitDir, setup.commonDir, setup.prefix, capture)) ?? (decision.argv[1] === "apply" ? await applyEscape(setup.top, setup.prefix, decision.argv.slice(2), capture) : undefined);
      if (pathRefusal !== undefined || launchFailed !== undefined) {
        refuse(cmd, launchFailed ?? redirectRefusalText(pathRefusal!));
        continue;
      }
      // git: the located, safe prefix goes before the subcommand, its forced options right after it, --ignore-submodules=all after the last leading option.
      const [, sub = "", ...rest] = decision.argv;
      const args = setup !== undefined ? [...setup.prefix, sub, ...GIT_FORCED_OPTIONS[sub as GitSubcommand], ...withLastOptions(sub as GitSubcommand, rest)] : decision.argv.slice(1);
      const launched = held !== undefined ? held.wrap(decision.argv[0]!, args) : { command: decision.argv[0]!, args };
      const env = git && home !== undefined ? (loose ? { HOME: home, TMPDIR: home, GIT_CONFIG_NOSYSTEM: "1" } : gitRunEnv(home)) : undefined;
      const started = Date.now();
      try {
        const result = await (git ? built.gitSandbox : built.sandbox).run({
          command: launched.command, args: [...launched.args], ...(env !== undefined ? { env } : {}),
          timeoutMs: input.timeoutMs ?? DELEGATED_WORK_COMMAND_TIMEOUT_MS,
          maxOutputBytes: input.maxOutputBytes ?? DELEGATED_WORK_COMMAND_MAX_OUTPUT_BYTES
        });
        // The seatbelt driver failed before git started: git did not run, so this is not_run, never failed.
        const notStarted = held !== undefined ? seatbeltLaunchFailure(result) : undefined;
        if (notStarted !== undefined) {
          refuse(cmd, notStarted);
          continue;
        }
        outcomes.push({
          cmd, status: result.exitCode === 0 && !result.timedOut ? "passed" : "failed", exitCode: result.exitCode,
          metadata: { executed: true, sandboxMode: built.mode, ...(held !== undefined ? { confinement: held.held } : {}), ...rootField, durationMs: Date.now() - started,
            timedOut: result.timedOut, ...(result.truncated === true ? { outputTruncated: true } : {}), stdoutBytes: Buffer.byteLength(result.stdout) }
        });
      } catch (error) {
        // A sandbox refusal (allowlist, denylist, confinement) is a refusal; the message is the sandbox's own, not the line.
        const reason = error instanceof Error ? error.message.split(":")[0]! : "sandbox error";
        refuse(cmd, `Refused by the worker's sandbox: ${reason}.`);
      }
    }
  } finally {
    if (home !== undefined) await rm(home, { recursive: true, force: true });
  }
  return outcomes;
}
