// The confined launcher every review and merge git runs through. The path rules in
// delegated-work-command-runner.ts stay in front as defence in depth; this is what holds when one of them misses.
//
// macOS: seatbelt (/usr/bin/sandbox-exec). The profile is core's (resolveSandboxShellConfinement, the one the shared-tools
// sandbox and a LocalSandbox with confineShell use) followed by this module's rules, in this order, since seatbelt lets a
// later rule win: core's rules (writes only under the worker's directory and the empty HOME made for the run, the home
// credential stores unreadable); a read deny of every file under /Users, /Volumes, /private/tmp and /private/var/folders;
// read allows of the worker's directory, the run HOME and git's own install (its binary, its install prefix, its
// exec-path; for a git installed inside the host home or a denied tree, only the binary, the exec-path and
// <prefix>/share/git-core), all real paths; core's credential-store deny again, so no allow re-opens `~/.ssh` and the
// rest; then the IPC block; then `(deny network*)`.
// The IPC block closes the system services a confined program could ask to act for it by default, not one by one: no
// preference write; every mach-service lookup denied except one name, opendirectoryd's account lookups
// (com.apple.system.opendirectoryd.libinfo: git asks it for the user's full name or login name when the repository
// does not set both user.name and user.email, and such a merge fails without it), with the preferences service (cfprefsd) denied again after it; no
// LaunchServices open; no Apple event; no read or write of a terminal device by path (/dev/ttys*, /dev/pty* and the
// legacy BSD pty slaves /dev/tty[p-zP-T][0-9a-f], which are world read-write: another terminal of the same user; git
// runs detached with pipes and needs none), its mode, owner and times included; no revoke of any device (a revoke hangs
// up the terminal's shell; /dev/console belongs to the user); no signal to a process outside the sandbox; no IOKit
// property set (IOHIDSystem's HIDParameters, key repeat and modifier mappings, are system-wide); no change to another
// process's scheduling priority (setpriority; only root can lower it back); no run of /bin/launchctl, through which
// launchd starts a loaded job outside the sandbox (kickstart) or records a job disabled (disable) for any program. A
// program that speaks launchd's private protocol over its bootstrap port directly, without launchctl, is not covered.
// It also denies IOKit opens, distributed notifications, NVRAM, system sockets, POSIX IPC, SysV IPC, mach-service
// registration and privileged ports, which git does not use (measured: git runs the same with them). For SysV IPC
// `(deny ipc-sysv*)` alone is not enough: it stops use of another process's objects but not creation, so a program
// could make SysV objects it cannot remove, which outlive it in the small system-wide tables and can squat a key
// another app needs. The SysV calls that create (shmget, msgget, semget, and the semsys, msgsys and shmsys entry
// points, syscalls 265, 259, 255, 251, 252 and 253 in the SDK's sys/syscall.h) are denied by number as well.
// So git and every program it starts cannot write a file outside the worker's directory, cannot read outside it in those
// trees (outside them reads are not denied by the kernel; the path rules are the guard) (another repository's objects, a
// sibling directory, the rest of the home), cannot read a home credential store,
// cannot open a socket, and cannot have the preferences service, LaunchServices, launchd through launchctl, another app
// (by Apple event), another terminal or any mach service it looks up by name, other than the account lookups, act for it. The account lookups
// answer read-only questions about users and groups: the host user's full name, and when the repository sets no
// user.email the login name and host name, can reach a merge commit (whether a merge with no identity at all
// succeeds depends on the host's name, not on the profile).
// Some information stays readable: the path, working directory, arguments, pid and open files of the user's other
// processes (not their environment), and IOKit registry properties. A child a program detaches can outlive git; it stays confined.
// A write through a hard link is the exception: the kernel checks the path git opened, not the file's other names, so a
// file in the git directory hard-linked to a file outside is written through, and the path rule that refuses any hard
// link to elsewhere in the git directory is the only guard for it (reads through a hard link are not denied either;
// making the link needs read access already).
// The git that runs is the absolute real path the allows were built for (the first git on an absolute PATH entry outside
// the worker's directory and the run HOME), never a bare `git` that the launcher would look up on PATH relative to the
// worker's directory. Before any git runs in the worker's directory, the launcher runs programs that read no repository,
// in the run HOME: `git --exec-path` under core's profile (the exec-path the allows need), then, under the full profile,
// `/usr/bin/true` (the profile applies) and `git --version` (git starts under it; a git whose libraries lie outside its
// read allows refuses here, so its commands record not_run, not failed).
// Linux: a mount namespace (the worker's directory read-write, everything else read-only or hidden) is what holds it.
// That is fi-sandbox's Linux mount-namespace confinement, not in this version: core's Linux mount namespace makes only its
// protected paths read-only and hides the home stores, and its `unshare --user --net` confines the network only, so
// review and merge git is refused on Linux until it lands.
// Anywhere confinement cannot be held (no sandbox-exec, a profile it cannot apply, a git that cannot start under it, no
// git on an absolute PATH entry outside the worker's directory and the run HOME, an empty or relative host home, a
// worker's directory that is the host home, holds it, holds a home credential store or lies inside one, Linux until
// then, Windows, any other platform): refused, never run without it.
import { spawnSync } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { canonicalizeForPolicy, isPolicySafePath, MACOS_SEATBELT_EXECUTABLE, resolveSandboxShellConfinement } from "@omega/core";
import { SOCIETY_SHARE_TOOLS_PROTECTED_HOME_PATHS } from "./society/protected-home-paths.js";

/** Which mechanism held a review or merge git, recorded in the command's metadata as `confinement`. */
export type DelegatedWorkGitConfinementKind = "seatbelt" | "mount-namespace";

/**
 * Home credential stores whose contents a review or merge git, and every program it starts, cannot read (macOS: the
 * kernel refuses with EPERM): the shared-tools list (`.ssh`, `.aws`, `.gnupg`, `.config/gcloud`, `.netrc`, `.docker`,
 * `.kube`, `.git-credentials`, `.config/gh`, `.npmrc`, `.pypirc`, `.azure`), the keychains, and the other
 * credential files of common tools.
 */
export const DELEGATED_WORK_GIT_PROTECTED_HOME_PATHS: readonly string[] = [
  ...SOCIETY_SHARE_TOOLS_PROTECTED_HOME_PATHS,
  path.join("Library", "Keychains"),
  path.join(".config", "git", "credentials"),
  path.join(".cargo", "credentials"),
  path.join(".cargo", "credentials.toml"),
  ".terraform.d",
  ".vault-token",
  ".yarnrc.yml"
];

/** The seatbelt rule that refuses every socket: inbound, outbound and bind, IP and Unix alike. */
export const DELEGATED_WORK_GIT_SEATBELT_NETWORK_RULE = "(deny network*)";

/**
 * The global mach-service names a confined git may look up; every other lookup is denied. Found with sandbox-exec by
 * starting from `(deny mach-lookup)` and running status, diff, apply (--index, --3way, -3), merge (clean, conflicting,
 * with and without an identity in the repository), config, rev-parse, ls-files and cat-file with Homebrew git and the
 * /usr/bin/git shim: only a merge where git must fill in the committer itself differs. Without this name, a merge in a
 * repository that sets user.email but not user.name fails ("unable to auto-detect name"), and one that sets user.name
 * but not user.email, or neither, fails too (rc 128; git cannot read the login name for the email), where each succeeds
 * with it (r8 round 5, macOS 26.5.2, both gits, the path rules on and off). The lookups git still tries and is denied
 * (logd, notifyd, dirhelper, opendirectoryd membership) change no exit code and no standard output.
 */
export const DELEGATED_WORK_GIT_MACH_LOOKUP_ALLOWLIST: readonly string[] = ["com.apple.system.opendirectoryd.libinfo"];

/**
 * The IPC block, one rule a line, after the re-asserted store deny and before the network rule. `(allow default)` lets a
 * program ask a system service to act for it outside the sandbox (cfprefsd writes a plist, LaunchServices launches an
 * app, a pty of another terminal is read and written); this denies those services by default rather than one by one.
 * The last four (r8 round 6, macOS 26.5.2): `file-revoke` is global, since revoke is not a file write and `/dev/console`
 * belongs to the user; `iokit-set-properties` because `(deny iokit-open)` did not stop IORegistryEntrySetCFProperty on
 * IOHIDSystem; `system-sched` stops setpriority on another process; and launchd is closed by the launchctl exec deny,
 * since no profile operation measured makes launchd refuse kickstart or disable for a sandboxed caller. git runs the
 * same with all four.
 * The `syscall-unix` rule denies the SysV creating calls by number (semsys 251, msgsys 252, shmsys 253, semget 255,
 * msgget 259, shmget 265), which `(deny ipc-sysv*)` lets through (measured on macOS 26.5.2; where a host cannot compile
 * the filter, the `/usr/bin/true` check refuses confinement, so it fails closed).
 */
export const DELEGATED_WORK_GIT_SEATBELT_IPC_RULES: readonly string[] = [
  "(deny user-preference-write)",
  "(deny mach-lookup)",
  `(allow mach-lookup ${DELEGATED_WORK_GIT_MACH_LOOKUP_ALLOWLIST.map((name) => `(global-name "${name}")`).join(" ")})`,
  '(deny mach-lookup (global-name "com.apple.cfprefsd.daemon") (global-name "com.apple.cfprefsd.agent"))',
  "(deny lsopen)",
  "(deny appleevent-send)",
  '(deny file-read-data file-write* (regex #"^/dev/ttys[0-9]+$") (regex #"^/dev/pty[a-z0-9]+$") (regex #"^/dev/tty[p-zP-T][0-9a-f]$"))',
  "(deny iokit-open)",
  "(deny distributed-notification-post)",
  "(deny nvram*)",
  "(deny system-socket)",
  "(deny ipc-posix*)",
  "(deny ipc-sysv*)",
  "(deny syscall-unix (syscall-number 251 252 253 255 259 265))",
  "(deny mach-register)",
  "(deny mach-priv*)",
  "(deny signal)",
  "(allow signal (target same-sandbox))",
  "(deny file-revoke)",
  "(deny iokit-set-properties)",
  "(deny system-sched)",
  '(deny process-exec (literal "/bin/launchctl"))'
];

/**
 * The trees whose file contents a confined git cannot read, except what the profile allows back: user homes, every
 * mounted volume, and the shared and per-user temp trees (macOS real paths).
 */
export const DELEGATED_WORK_GIT_READ_DENIED_TREES: readonly string[] = ["/Users", "/Volumes", "/private/tmp", "/private/var/folders"];

/** A confinement that holds on this host. */
export interface HeldDelegatedWorkGitConfinement {
  readonly held: DelegatedWorkGitConfinementKind;
  /** The argv that runs `command args` under the mechanism; the command `git` runs as the resolved git's absolute real path. */
  readonly wrap: (command: string, args: readonly string[]) => { readonly command: string; readonly args: readonly string[] };
  /** Canonical paths a confined git may write. */
  readonly writableRoots: readonly string[];
  /** Absolute credential paths whose contents it cannot read. */
  readonly protectedPaths: readonly string[];
}

/** The confinement a review or merge git runs under on this host, or why none can hold. */
export type DelegatedWorkGitConfinement = HeldDelegatedWorkGitConfinement | { readonly refusal: string };

/** What one discovery or profile-check program returned. `status` is null when it did not start or was killed. */
export interface DelegatedWorkGitProgramResult {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

export interface DelegatedWorkGitConfinementInput {
  /** The worker's directory: the only place a confined git may write, with `home`. */
  readonly root: string;
  /** The empty HOME made for the run. */
  readonly home: string;
  /**
   * The home directory whose credential stores are denied. Default: `os.homedir()` and the account's home from the user
   * database (`os.userInfo().homedir`); an empty or relative home refuses.
   */
  readonly hostHome?: string;
  /** Test seam: the platform. Never set in production. */
  readonly platform?: NodeJS.Platform;
  /** Test seam: whether the seatbelt driver exists. Never set in production. */
  readonly hasExecutable?: (candidate: string) => boolean;
  /** Test seam: the PATH searched for git (the PATH git runs with). Default: this process's PATH. Never set in production. */
  readonly searchPath?: string;
  /**
   * Test seam: runs `git --exec-path` (under core's profile) and the profile checks (`sandbox-exec -p <profile>
   * /usr/bin/true`, then `sandbox-exec -p <profile> <git> --version`). Default: spawnSync with no shell and a 10 s limit.
   * Never set in production.
   */
  readonly runProgram?: (command: string, args: readonly string[], options: { readonly cwd: string; readonly env: Readonly<Record<string, string>> }) => DelegatedWorkGitProgramResult;
}

const REFUSAL_TAIL = "so review and merge git is refused, not run without it. Pass --no-run-commands to record the command without running it.";

/** The refusal recorded for a git command when no confinement holds here. */
export function gitConfinementRefusalText(why: string): string {
  return `Refused: kernel confinement for review and merge git cannot be held on this host (${why}), ${REFUSAL_TAIL}`;
}

/**
 * Whether a confined command's result is the seatbelt driver failing before the command started: sandbox-exec exits 65
 * when it cannot compile the profile and 71 when it cannot apply it or start the program, and says so on stderr first.
 * The reason recorded is fixed text with the exit code; stderr is never copied into the record.
 */
export function seatbeltLaunchFailure(result: { readonly exitCode: number | null; readonly stderr: string }): string | undefined {
  if (result.exitCode !== 65 && result.exitCode !== 71) return undefined;
  if (!result.stderr.startsWith("sandbox-exec: ")) return undefined;
  return gitConfinementRefusalText(`the seatbelt launcher failed before git started: sandbox-exec exit ${result.exitCode}`);
}

function defaultRunProgram(command: string, args: readonly string[], options: { readonly cwd: string; readonly env: Readonly<Record<string, string>> }): DelegatedWorkGitProgramResult {
  const result = spawnSync(command, [...args], { cwd: options.cwd, env: { ...options.env }, encoding: "utf8", timeout: 10_000, maxBuffer: 64 * 1024, stdio: ["ignore", "pipe", "pipe"] });
  return { status: result.error !== undefined ? null : result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

/** `inner` is `outer` or below it. On macOS, whose volumes fold case and Unicode form by default, compared folded. */
function within(outer: string, inner: string, fold: boolean): boolean {
  const norm = (entry: string) => (fold ? entry.normalize("NFD").toLowerCase() : entry);
  const relative = path.relative(norm(outer), norm(inner));
  // A first component that merely starts with ".." (`..work`) is a name inside `outer`, not its parent.
  return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

/**
 * The first `git` on `searchPath` that is an executable regular file, as a real path, skipping relative entries and any
 * entry or binary inside `excluded` (the worker's directory and the run HOME: a git there is the worker's).
 */
function gitOnPath(searchPath: string, excluded: readonly string[], fold: boolean): string | undefined {
  const inExcluded = (candidate: string) => excluded.some((entry) => within(entry, candidate, fold));
  for (const dir of searchPath.split(path.delimiter)) {
    if (dir === "" || !path.isAbsolute(dir)) continue;
    const candidate = path.join(dir, "git");
    try {
      if (!statSync(candidate).isFile()) continue;
      accessSync(candidate, constants.X_OK);
      const real = canonicalizeForPolicy(candidate);
      if (inExcluded(candidate) || inExcluded(real) || inExcluded(canonicalizeForPolicy(dir))) continue;
      return real;
    } catch {
      continue;
    }
  }
  return undefined;
}

/**
 * The git a confined review or merge runs (`binary`, the first git on an absolute PATH entry outside the worker's
 * directory and the run HOME, as a real path) and the install paths it must read, as real paths: its binary and its
 * install prefix (the binary's directory's parent, which holds its exec-path, templates and system config). A prefix
 * inside the host home or a denied tree (`~/.local`, `~/anaconda3`) would re-open that whole subtree, so there only
 * `<prefix>/share/git-core` (its templates) is allowed besides the binary. Any path that would re-open what the profile
 * denies (the filesystem root, a denied tree itself, the host home, the worker's directory or the run HOME, or any
 * directory above one of them) is left out. Runs nothing. Undefined when no git is found.
 */
function gitInstall(input: {
  readonly searchPath: string;
  readonly excluded: readonly string[];
  readonly guarded: readonly string[];
  readonly enclosing: readonly string[];
  readonly fold: boolean;
}): { readonly binary: string; readonly paths: string[]; readonly opens: (candidate: string) => boolean } | undefined {
  const binary = gitOnPath(input.searchPath, input.excluded, input.fold);
  if (binary === undefined) return undefined;
  const opens = (candidate: string) => candidate === path.parse(candidate).root || input.guarded.some((entry) => within(candidate, entry, input.fold));
  const paths = [binary];
  const prefix = path.dirname(path.dirname(binary));
  const narrow = input.enclosing.some((entry) => within(entry, prefix, input.fold));
  const prefixPaths = narrow ? [path.join(prefix, "share", "git-core")] : [prefix];
  for (const entry of prefixPaths) if (!opens(entry)) paths.push(entry);
  return { binary, paths, opens };
}

/**
 * The host homes whose credential stores are denied: the one given (tests), else `$HOME` (os.homedir()) and the
 * account's home from the user database (os.userInfo(), when it has one and it is not the filesystem root), so an unset,
 * empty or misdirected HOME cannot leave the real stores open. Undefined (refuse) when the given home or `$HOME` is
 * empty or not an absolute path.
 */
function hostHomes(given: string | undefined): string[] | undefined {
  const primary = given ?? os.homedir();
  if (primary.trim() === "" || !path.isAbsolute(primary)) return undefined;
  const homes = [primary];
  if (given === undefined) {
    try {
      const account = os.userInfo().homedir;
      if (account.trim() !== "" && path.isAbsolute(account) && account !== path.parse(account).root) homes.push(account);
    } catch {
      // No user-database entry (a container's anonymous uid): $HOME alone.
    }
  }
  return [...new Set(homes)];
}

function ruleBlock(head: string, entries: readonly string[]): string[] {
  return [head, ...entries.map((entry) => `  (subpath "${entry}")`), ")"];
}

/** Resolve the confinement for one run: seatbelt on macOS, otherwise a refusal (see the module comment). */
export function resolveDelegatedWorkGitConfinement(input: DelegatedWorkGitConfinementInput): DelegatedWorkGitConfinement {
  const platform = input.platform ?? process.platform;
  if (platform === "linux") {
    return {
      refusal: gitConfinementRefusalText("Linux needs a mount namespace with the worker's directory read-write and everything else read-only " +
        "or hidden, which fi-sandbox's Linux mount-namespace confinement (in progress) will provide; core's network namespace alone does not confine writes")
    };
  }
  if (platform !== "darwin") return { refusal: gitConfinementRefusalText(`no confinement mechanism on platform "${platform}"`) };
  const fold = true;
  const homes = hostHomes(input.hostHome);
  if (homes === undefined) return { refusal: gitConfinementRefusalText("the host home is empty or not an absolute path, so its credential stores cannot be named") };
  const protectedPaths = [...new Set(homes.flatMap((home) => DELEGATED_WORK_GIT_PROTECTED_HOME_PATHS.map((entry) => path.join(home, entry))))];
  // Before core resolves anything (its tracked-secret probe runs git in the root when a protected path lies inside it):
  // a root that is the host home or holds it would put the credential stores inside the writable, readable root, and a
  // root inside a credential store would allow it back.
  const root = canonicalizeForPolicy(input.root);
  if (homes.some((hostHome) => within(root, canonicalizeForPolicy(hostHome), fold))) {
    return { refusal: gitConfinementRefusalText("the worker's directory is the host home or contains it, so its credential stores would be inside it") };
  }
  if (protectedPaths.some((entry) => within(canonicalizeForPolicy(entry), root, fold) || within(entry, input.root, fold))) {
    return { refusal: gitConfinementRefusalText("the worker's directory lies inside a home credential store") };
  }
  // A root that holds a store (`~/.config`, `~/Library`, `~/.cargo`) would make core's tracked-secret probe run git in it.
  if (protectedPaths.some((entry) => within(root, canonicalizeForPolicy(entry), fold) || within(input.root, entry, fold))) {
    return { refusal: gitConfinementRefusalText("the worker's directory contains a home credential store") };
  }
  // `scratchDirectories` is the HOME alone, so no shared temp directory is writable: git keeps its temp files in the
  // repository, and TMPDIR names the HOME.
  const plan = resolveSandboxShellConfinement({
    root: input.root,
    mode: "required",
    extraWritablePaths: [input.home],
    scratchDirectories: [input.home],
    protectedPaths,
    ...(input.platform !== undefined ? { platform: input.platform } : {}),
    ...(input.hasExecutable !== undefined ? { hasExecutable: input.hasExecutable } : {})
  });
  if (!plan.active || plan.mechanism !== "macos-seatbelt" || plan.profile === undefined || plan.kernelRules === undefined) {
    return { refusal: gitConfinementRefusalText(plan.inactiveReason ?? "the macOS seatbelt profile could not be built") };
  }
  const runProgram = input.runProgram ?? defaultRunProgram;
  const home = canonicalizeForPolicy(input.home);
  const deniedTrees = DELEGATED_WORK_GIT_READ_DENIED_TREES.map((entry) => canonicalizeForPolicy(entry));
  const homeTree = homes.map((entry) => canonicalizeForPolicy(entry));
  const searchPath = input.searchPath ?? process.env.PATH ?? "";
  const install = gitInstall({
    searchPath,
    excluded: [root, home],
    guarded: [...deniedTrees, ...homeTree, root, home],
    enclosing: [...deniedTrees, ...homeTree],
    fold
  });
  // Without a git on an absolute PATH entry outside the root and the run HOME there is nothing to run by absolute path:
  // a bare `git` would be looked up relative to the worker's directory (a relative PATH entry such as node_modules/.bin),
  // and a git inside the root or the run HOME is the worker's, so refuse.
  if (install === undefined) return { refusal: gitConfinementRefusalText("no git executable was found on an absolute PATH entry outside the worker's directory and the run HOME") };
  const { binary } = install;
  const unsafeRule = (entries: readonly string[]) => entries.some((entry) => !isPolicySafePath(entry));
  if (unsafeRule([...deniedTrees, root, home, ...install.paths])) return { refusal: gitConfinementRefusalText("a path the read rules need cannot be expressed in a seatbelt profile") };
  // `git --exec-path` reads no repository and no config; it runs under core's profile, in the empty run HOME.
  const asked = runProgram(MACOS_SEATBELT_EXECUTABLE, ["-p", plan.profile, binary, "--exec-path"], {
    cwd: home,
    env: { PATH: searchPath, HOME: home, TMPDIR: home, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", LC_ALL: "C" }
  });
  const reported = asked.status === 0 ? asked.stdout.trim() : "";
  const execPaths = reported !== "" && !reported.includes("\n") && path.isAbsolute(reported) ? [canonicalizeForPolicy(reported)].filter((entry) => !install.opens(entry)) : [];
  if (unsafeRule(execPaths)) return { refusal: gitConfinementRefusalText("a path the read rules need cannot be expressed in a seatbelt profile") };
  const allowed = [...new Set([root, home, ...install.paths, ...execPaths])];
  // Seatbelt lets a later rule win: core's rules, the broad read deny, the allows, core's credential-store deny again
  // (so no allow re-opens a store), the IPC block, then no network.
  const profile = [
    plan.profile,
    ...ruleBlock("(deny file-read-data", deniedTrees),
    ...ruleBlock("(allow file-read-data", allowed),
    ...(plan.kernelRules.secretPaths.length > 0 ? ruleBlock("(deny file-read-data file-write*", plan.kernelRules.secretPaths) : []),
    ...DELEGATED_WORK_GIT_SEATBELT_IPC_RULES,
    DELEGATED_WORK_GIT_SEATBELT_NETWORK_RULE
  ].join("\n");
  // The profile must apply before any git runs under it: a profile sandbox-exec cannot compile, or a host that forbids
  // it (the CLI itself in a sandbox), refuses here rather than at each git.
  const checked = runProgram(MACOS_SEATBELT_EXECUTABLE, ["-p", profile, "/usr/bin/true"], { cwd: home, env: { PATH: "/usr/bin:/bin", HOME: home, TMPDIR: home } });
  if (checked.status !== 0) {
    return {
      refusal: gitConfinementRefusalText(checked.status === null
        ? "the seatbelt profile check did not start or did not finish"
        : `the seatbelt profile could not be applied: sandbox-exec exit ${checked.status}`)
    };
  }
  // git itself must start under it: one whose libraries lie outside its read allows (a narrowed home install that loads
  // <prefix>/lib) would die at load, so it refuses here and its commands record not_run, not failed.
  const started = runProgram(MACOS_SEATBELT_EXECUTABLE, ["-p", profile, binary, "--version"], {
    cwd: home,
    env: { PATH: "/usr/bin:/bin", HOME: home, TMPDIR: home, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", LC_ALL: "C" }
  });
  if (started.status !== 0) {
    return {
      refusal: gitConfinementRefusalText(started.status === null
        ? "git could not start under the seatbelt profile: it did not start or did not finish"
        : `git could not start under the seatbelt profile: exit ${started.status}`)
    };
  }
  return {
    held: "seatbelt",
    // `git` runs as the binary the allows were built for: sandbox-exec would otherwise search PATH, relative entries
    // included, from the worker's directory, and a git the worker planted there would run instead.
    wrap: (command, args) => ({ command: MACOS_SEATBELT_EXECUTABLE, args: ["-p", profile, command === "git" ? binary : command, ...args] }),
    writableRoots: plan.writableRoots,
    protectedPaths
  };
}
