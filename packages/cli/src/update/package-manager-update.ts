/**
 * `omega update` for the installs a package manager owns: Homebrew's and npm's.
 *
 * - Homebrew (a keg at `<prefix>/Cellar/omega/<version>/` that holds Homebrew's INSTALL_RECEIPT.json): `brew update`,
 *   then `brew upgrade future-agi/tap/omega`, both with that prefix's own `brew`. Homebrew has no per-tap update, so
 *   `brew update` is the narrowest refresh it offers. The upgrade runs with HOMEBREW_NO_AUTO_UPDATE=1 (the update
 *   just ran) and HOMEBREW_NO_INSTALL_CLEANUP=1: without it Homebrew deletes the replaced keg at once, and a running
 *   omega loads its content-hashed chunks from that keg until it exits. `brew cleanup omega` removes it later.
 * - A global npm install (`<prefix>/lib/node_modules/<package>`): `npm i -g --prefix <prefix> <package>@latest`.
 * - A copy in a project's node_modules belongs to that project: omega prints the npm command and runs nothing.
 *
 * npm never works on the installed copy: it installs into a staging directory beside it, and the new copy takes the
 * old one's place only once it starts and its chat loads (staged-install.ts). Before anything runs, the disk must have
 * room for it. A Homebrew upgrade gets the same space check, and is not called done until the new keg's chat loads.
 *
 * Each command is printed before it runs, and its output streams to the terminal. The result names the old version
 * and the new one, which the new install's `omega --version` reports. omega never runs sudo: when the user cannot
 * write the prefix, it prints the command and stops.
 *
 * The chat-launch refresh (`omega update --check --background`) starts only in an interactive terminal outside CI
 * (update-command.ts, maybeShowUpdateNotice): at each start, and hourly from a chat that stays open. It reads the tap
 * formula or the registry. For a global npm install it then updates in the background: it waits until the omega session
 * that started it and every other omega of the same install (a second chat, `omega serve`, a foreground `omega update`)
 * have ended, twelve hours at most (the replaced package is deleted, and a session still loads its chunks). One such
 * process waits for each install. Then it takes the auto-update lock, asks the registry again what is newest and
 * whether the update is still wanted, runs npm with its output in `~/.omega/auto-update.log`, and leaves a
 * notice for the next launch. When it does not update, the last line of that file says why, and it tries the same
 * version again a day later. `omega update` in the foreground takes the same lock and runs with no time limit.
 * A Homebrew install gets only the notice in the background: `brew upgrade` also upgrades the formula's outdated
 * dependencies (a newer `node` for every formula that uses it), and `brew update` refreshes every tap and holds
 * Homebrew's lock against the user's own brew commands. A background job must not do either unasked.
 */
import { spawnSync, type StdioOptions } from "../own-programs.js";
import {
  closeSync,
  existsSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { runRegistryUpdateNpm } from "@omega/studio";
import { hasFlag, writeOut } from "../chat/utils.js";
import type { ChatCommandIo } from "../chat/types.js";
import { connectHomeDir } from "../connect/store.js";
import { pathSegment } from "../path-segment.js";
import { isCiEnvironment } from "../telemetry/config.js";
import {
  isAutoUpdateDisabled,
  isPidAlive,
  looksAreOff,
  readAutoUpdateConfig,
  withAutoUpdateLock,
  withUpdateWait,
} from "./auto-update.js";
import { fetchHomebrewFormulaLatestVersion } from "./homebrew-formula.js";
import { commandLine, npmWord, recordRegistryInstall, visibleText } from "./registry-rollback.js";
import {
  cameOut,
  localTime,
  oldEnough,
  timesOf,
  OWNER_WAIT_MS,
  ownerUpdateCommand,
  type OtherOwner,
  type VersionTimes,
} from "./other-owner.js";
import { isNewerVersion } from "./release-source.js";
import { regExpTest } from "../own-fields.js";
import {
  canStartNpm,
  canWrite,
  changedInstall,
  chatStartProblem,
  defaultProbeVersion,
  deleteWords,
  installStagedNpm,
  leftoverNote,
  lockRefusal,
  lowSpaceReason,
  missingPackageNote,
  npmLowSpaceReason,
  npmPackageDir,
  type StagedInstallResult,
  type StagedInstallSeams,
} from "./staged-install.js";
import {
  DEFAULT_INTERVAL_MS,
  lossWithout,
  persistUpdateCheckState,
  readUpdateCheckState,
  type UpdateCheckState,
} from "./start-notice.js";
import type { InstallMethod } from "./update-command.js";

export type PackageManagerInstall = Extract<
  InstallMethod,
  { readonly kind: "homebrew" | "npm-registry" }
>;

/**
 * In the background npm gets this long, below the auto-update lock's 10-minute stale limit. `omega update` in the
 * foreground has no limit: a person is watching, and killing `brew upgrade` (which may build node from source) or
 * npm part-way through would leave a half-installed CLI.
 */
export const BACKGROUND_STEP_TIMEOUT_MS = 5 * 60 * 1000;
/** The background update waits at most this long for the session that started it to exit. */
const PARENT_WAIT_MS = 12 * 60 * 60 * 1000;
const PARENT_POLL_MS = 5_000;
/** `omega update` waits this long for another update. The one in the background ends itself before that. */
const LOCK_WAIT_MS = BACKGROUND_STEP_TIMEOUT_MS + 60_000;
const LOCK_POLL_MS = 500;
const AUTO_UPDATE_LOG = "auto-update.log";

/** The Homebrew keg an install's real entry path lives in. */
export interface HomebrewKeg {
  /** The Homebrew prefix (the directory above `Cellar`), whose `bin/brew` manages the keg. */
  readonly prefix: string;
  /** The keg directory's name: the formula version, with Homebrew's `_<revision>` when it has one. */
  readonly kegVersion: string;
}

/**
 * The keg holding `realEntry` when it lies at `<prefix>/Cellar/omega/<version>/…` and that keg holds Homebrew's
 * INSTALL_RECEIPT.json. The path alone is not enough: any directory can be named Cellar. A global npm install
 * under Homebrew's prefix (`<prefix>/lib/node_modules/…`) is npm's, not Homebrew's.
 */
export function homebrewKegOf(
  realEntry: string,
  exists: (file: string) => boolean = existsSync,
): HomebrewKeg | undefined {
  const parts = realEntry.replace(/\\/g, "/").split("/");
  for (let i = parts.length - 3; i >= 1; i -= 1) {
    const kegVersion = parts[i + 2];
    if (
      parts[i] !== "Cellar" ||
      parts[i + 1] !== "omega" ||
      kegVersion === undefined ||
      kegVersion.length === 0
    )
      continue;
    const cellar = parts.slice(0, i + 1).join("/");
    if (!exists(`${cellar}/omega/${kegVersion}/INSTALL_RECEIPT.json`)) return undefined;
    return { prefix: path.posix.dirname(cellar), kegVersion };
  }
  return undefined;
}

/** One command `omega update` runs for a package manager. */
export type PackageManagerStep =
  | {
      readonly tool: "brew";
      readonly brew: string;
      readonly args: readonly string[];
      readonly env: Readonly<Record<string, string>>;
    }
  | { readonly tool: "npm"; readonly prefix: string; readonly packageName: string };

/** The commands that update `method`, or undefined for a project's own copy (omega only names that command). */
export function packageManagerSteps(
  method: PackageManagerInstall,
): readonly PackageManagerStep[] | undefined {
  if (method.kind === "homebrew") {
    if (method.prefix === undefined) return undefined;
    const brew = path.join(method.prefix, "bin", "brew");
    return [
      { tool: "brew", brew, args: ["update"], env: {} },
      {
        tool: "brew",
        brew,
        args: ["upgrade", method.formula],
        env: { HOMEBREW_NO_AUTO_UPDATE: "1", HOMEBREW_NO_INSTALL_CLEANUP: "1" },
      },
    ];
  }
  return method.prefix === undefined || method.owner !== undefined
    ? undefined
    : [{ tool: "npm", prefix: method.prefix, packageName: method.packageName }];
}

/** The step as one line to print or paste. Pure. */
export function stepLine(
  step: PackageManagerStep,
  platform: NodeJS.Platform = process.platform,
): string {
  if (step.tool === "npm")
    return commandLine(
      [npmWord(platform), "i", "-g", "--prefix", step.prefix, `${step.packageName}@latest`],
      platform,
    );
  const env = Object.entries(step.env).map(([key, value]) => `${key}=${value}`);
  return [...env, commandLine([step.brew, ...step.args], platform)].join(" ");
}

/** The command a user runs by hand for `method`, as printed in advice and notices. Pure. */
export function manualCommandFor(method: PackageManagerInstall): string {
  if (method.kind === "homebrew") return `brew upgrade ${method.formula}`;
  if (method.owner !== undefined) return ownerUpdateCommand(method.owner, method.packageName);
  return method.prefix === undefined
    ? `npm install ${method.packageName}@latest`
    : `npm install -g ${method.packageName}@latest`;
}

/** Where the output of a step goes: the terminal, or an open file. */
export type StepOutput = "inherit" | { readonly fd: number };

export interface StepResult {
  readonly status: number | null;
  readonly errorCode?: string;
}

/** Test seams for {@link runPackageManagerUpdate}; production runs brew and npm for real. */
export interface PackageManagerSeams extends StagedInstallSeams {
  readonly lockWaitMs?: number;
  /** The newest version and when each one came out (default: registry.npmjs.org); undefined when unknown. */
  readonly versionTimes?: (packageName: string) => Promise<VersionTimes | undefined>;
  readonly now?: () => number;
  /** When a version was published, as the registry writes it (default: registry.npmjs.org); undefined when unknown. */
  readonly publishedAt?: (packageName: string, version: string) => Promise<string | undefined>;
  /** The latest published version (default: the tap formula, or registry.npmjs.org). */
  readonly fetchLatestVersion?: (target: {
    readonly kind: "npm-registry" | "homebrew";
    readonly packageName?: string;
    readonly formula?: string;
  }) => Promise<string | undefined>;
  /**
   * Run one step (default: the prefix's own brew, or npm through @omega/studio's runRegistryUpdateNpm). For npm,
   * `step.prefix` is the staging prefix.
   */
  readonly runStep?: (
    step: PackageManagerStep,
    output: StepOutput,
    env: NodeJS.ProcessEnv,
    timeoutMs: number | undefined,
  ) => StepResult;
  /** Can the user write this directory (default: {@link canWrite})? */
  readonly writable?: (dir: string) => boolean;
  /** Is there an npm that omega can start (default: {@link canStartNpm})? */
  readonly hasNpm?: () => boolean;
  /** Resolves true once the session that started this process exits, false when it outlives the wait. */
  readonly waitForLauncherExit?: (installDir?: string) => Promise<boolean>;
  /** Resolves once no other process runs this install, or the wait is over (default: {@link waitForOthers}). */
  readonly waitForOthers?: typeof waitForOthers;
  /** Does npm hand out the file of this version (default: registry.npmjs.org)? It can name one before it does. */
  readonly isServed?: (packageName: string, version: string) => Promise<boolean>;
  /** Pids of other processes running this install (default: {@link otherInstallProcesses}); undefined when unknown. */
  readonly otherInstallProcesses?: (method: PackageManagerInstall) => readonly number[] | undefined;
  readonly platform?: NodeJS.Platform;
}

/** Run one step with real brew or npm; `timeoutMs` undefined means no limit. */
export function defaultRunStep(
  step: PackageManagerStep,
  output: StepOutput,
  env: NodeJS.ProcessEnv,
  timeoutMs: number | undefined,
): StepResult {
  const stdio: StdioOptions = output === "inherit" ? "inherit" : ["ignore", output.fd, output.fd];
  const limit = timeoutMs === undefined ? {} : { timeout: timeoutMs };
  if (step.tool === "npm") {
    const result = runRegistryUpdateNpm(step.prefix, step.packageName, {
      env: { ...env },
      stdio,
      ...limit,
    });
    return {
      status: result.status,
      ...(result.errorCode === undefined ? {} : { errorCode: result.errorCode }),
    };
  }
  const result = spawnSync(step.brew, [...step.args], {
    env: { ...env, ...step.env },
    stdio,
    shell: false,
    ...limit,
  });
  const errorCode =
    result.error === undefined
      ? undefined
      : ((result.error as NodeJS.ErrnoException).code ?? "failed");
  return { status: result.status, ...(errorCode === undefined ? {} : { errorCode }) };
}

/**
 * Wait for the process that spawned this one to exit: it is reparented, or its pid is gone. Behind a proxy the parent
 * can be this process's own launcher, which waits for it in turn; then the process that started the launcher counts.
 */
export async function waitForLauncherExit(installDir?: string): Promise<boolean> {
  const parent = process.ppid;
  const behind = installDir !== undefined ? waitingLauncherParent(installDir, parent) : undefined;
  const launcher = behind ?? parent;
  const deadline = Date.now() + PARENT_WAIT_MS;
  while (Date.now() < deadline) {
    if ((behind === undefined && process.ppid !== parent) || !isPidAlive(launcher)) return true;
    await new Promise((resolve) => setTimeout(resolve, PARENT_POLL_MS));
  }
  return false;
}

async function fetchLatestPublishedVersion(target: {
  readonly kind: "npm-registry" | "homebrew";
  readonly packageName?: string;
  readonly formula?: string;
}): Promise<string | undefined> {
  if (target.kind === "homebrew") return fetchHomebrewFormulaLatestVersion(target.formula);
  const pkg = target.packageName ?? "@future-agi/omega";
  try {
    const res = await fetch(`https://registry.npmjs.org/${encodeURIComponent(pkg)}/latest`, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(5_000),
    });
    if (!res.ok) return undefined;
    const data = (await res.json()) as unknown;
    if (data !== null && typeof data === "object" && Object.hasOwn(data, "version")) {
      const version = (data as Record<string, unknown>)["version"];
      if (typeof version === "string" && version.trim().length > 0) return version.trim();
    }
  } catch {
    return undefined;
  }
  return undefined;
}

async function isServedByNpm(packageName: string, version: string): Promise<boolean> {
  const file = `${packageName.split("/").at(-1) ?? packageName}-${version}.tgz`;
  try {
    const res = await fetch(`https://registry.npmjs.org/${packageName}/-/${pathSegment(file)}`, {
      method: "HEAD",
      signal: AbortSignal.timeout(5_000),
    });
    // A proxy or a mirror can refuse the question itself (405, 403). Then npm is asked for the file, and says why not.
    return res.status < 500 && res.status !== 404 && res.status !== 410;
  } catch {
    return false;
  }
}

/**
 * Wait until every other Omega of this install has ended, `until` at the latest, or until `isMine` says that another
 * update waits instead. It also ends when nobody can tell: the caller looks once more in any case.
 */
export async function waitForOthers(
  method: PackageManagerInstall,
  until: number,
  isMine: () => boolean,
): Promise<void> {
  for (;;) {
    const others = otherInstallProcesses(method) ?? [];
    if (others.length === 0) return;
    // The list of all processes is read again only when the ones it named are gone.
    do {
      if (Date.now() >= until || !isMine()) return;
      await new Promise((resolve) => setTimeout(resolve, PARENT_POLL_MS));
    } while (others.some(isPidAlive));
  }
}

async function fetchVersionTimes(packageName: string): Promise<VersionTimes | undefined> {
  try {
    const res = await fetch(`https://registry.npmjs.org/${encodeURIComponent(packageName)}`, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(5_000),
    });
    return res.ok ? timesOf(await res.json()) : undefined;
  } catch {
    return undefined;
  }
}

async function fetchPublishedAt(
  packageName: string,
  version: string,
): Promise<string | undefined> {
  const times = await fetchVersionTimes(packageName);
  return times === undefined ? undefined : cameOut(times, version)?.toISOString();
}

const HELD_BACK =
  "npm does this when its settings hold back new versions (min-release-age or before), or when its registry does not have them yet";

/** What a person reads when npm gave an older omega than the installed one: why, and when to try again. */
async function heldBackNote(
  packageName: string,
  latest: string | undefined,
  seams: PackageManagerSeams,
): Promise<string> {
  if (latest === undefined) return `${HELD_BACK}. Run \`omega update\` again later.`;
  const at = new Date((await (seams.publishedAt ?? fetchPublishedAt)(packageName, latest)) ?? "");
  const out = Number.isNaN(at.getTime())
    ? `omega ${latest} is out`
    : `omega ${latest} came out on ${localTime(at)}`;
  return `${HELD_BACK}.\n    ${visibleText(out)}. Run \`omega update\` again once it is old enough for them.`;
}

function latestFor(
  method: PackageManagerInstall,
  seams: PackageManagerSeams,
): Promise<string | undefined> {
  const lookup = seams.fetchLatestVersion ?? fetchLatestPublishedVersion;
  return lookup(
    method.kind === "homebrew"
      ? { kind: "homebrew", formula: method.formula }
      : { kind: "npm-registry", packageName: method.packageName },
  );
}

/** The directory the package manager writes, which the user must be able to write. */
function managedDir(method: PackageManagerInstall, platform: NodeJS.Platform): string | undefined {
  if (method.prefix === undefined) return undefined;
  if (method.kind === "homebrew") return path.join(method.prefix, "Cellar");
  return platform === "win32"
    ? path.join(method.prefix, "node_modules")
    : path.join(method.prefix, "lib", "node_modules");
}

/** The omega command the package manager links, which reports the version it installed. */
function omegaBinOf(method: PackageManagerInstall, platform: NodeJS.Platform): string | undefined {
  if (method.prefix === undefined || platform === "win32") return undefined;
  return path.join(method.prefix, "bin", "omega");
}

/**
 * Pids of other Omega processes whose command line names one of these install paths, or whose title names `installDir`;
 * undefined without a process table, which callers treat as busy.
 */
function otherProcessesForMarkers(
  markers: readonly string[],
  installDir: string | undefined,
  table: ProcessTable | undefined,
  self: number,
): readonly number[] | undefined {
  const runsThisInstall = (command: string): boolean =>
    markers.some((marker) => {
      const at = command.indexOf(marker);
      if (at < 0) return false;
      const next = command[at + marker.length];
      return marker.endsWith(path.sep) || next === undefined || next === " ";
    });
  if (table === undefined) return undefined;
  return table
    .filter(
      ([pid, command]) =>
        pid !== self &&
        (runsThisInstall(command) || (installDir !== undefined && titleNames(command, installDir))),
    )
    .map(([pid]) => pid);
}

/**
 * Pids of other processes that run omega from this install: their command line names the install's `bin/omega` or
 * its package directory, or their launcher left its session marker in an npm package (process.title hides the path)
 * or, where it may write none, named the package in the title. An update deletes the replaced package, and such a
 * process still loads content-hashed chunks from it.
 * Reads /proc on Linux and `ps` on macOS; undefined when that does not tell (see {@link unclearSessions}).
 */
export function otherInstallProcesses(
  method: PackageManagerInstall,
  platform: NodeJS.Platform = process.platform,
  self: number = process.pid,
  table: ProcessTable | undefined = processTable(platform),
): readonly number[] | undefined {
  if (method.prefix === undefined) return undefined;
  const installDir = npmInstallDir(method);
  const sessions = installDir === undefined ? [] : bundleSessionMarkers(installDir, self);
  if (platform === "win32") return sessions; // no list of command lines there, and each omega leaves its marker
  const listed = otherProcessesForMarkers(
    [
      path.join(method.prefix, "bin", "omega"),
      method.kind === "npm-registry"
        ? `${path.join(method.prefix, "lib", "node_modules", method.packageName)}${path.sep}`
        : `${path.join(method.prefix, "Cellar", "omega")}${path.sep}`,
    ],
    installDir,
    table,
    self,
  );
  if (listed === undefined) return undefined;
  const found = [...new Set([...(sessions ?? []), ...listed])];
  return found.length === 0 &&
    installDir !== undefined &&
    unclearSessions(installDir, platform, self, table) !== undefined
    ? undefined
    : found;
}

/** The package directory of a global npm install; undefined for Homebrew's and a project's own copy. */
function npmInstallDir(method: PackageManagerInstall): string | undefined {
  return method.kind === "npm-registry" && method.prefix !== undefined
    ? npmPackageDir(method.prefix, method.packageName)
    : undefined;
}

/** The titles of a running Omega and of a launcher that waits for one (scripts/launcher-env-file.mjs). */
const OMEGA_TITLE = /^omega(-launcher)?$/u;

/**
 * Does this title name `installDir`? An Omega that may leave no session marker shows its package folder in its title,
 * cut to the length of its command line. One titled just "omega" left its marker in the install it runs from.
 */
function titleNames(command: string, installDir: string): boolean {
  if (!command.startsWith("omega /")) return false;
  try {
    const shown = command.slice("omega ".length).replace(/\uFFFD+$/u, ""); // the cut may fall inside a letter
    return realpathSync(installDir).startsWith(shown);
  } catch {
    return false; // nothing installed, so nothing runs from it
  }
}

const CANNOT_TELL = "omega cannot tell whether another omega runs from this install";

/**
 * Why nobody can tell whether another Omega runs from `installDir`, or undefined when it is clear: the list of
 * processes is missing or leaves out other accounts, or the session markers cannot be read while an Omega runs.
 */
export function unclearSessions(
  installDir: string,
  platform: NodeJS.Platform = process.platform,
  self: number = process.pid,
  table: ProcessTable | undefined = processTable(platform),
): string | undefined {
  if (table === undefined) return `the list of running processes cannot be read, so ${CANNOT_TELL}`;
  if (!existsSync(installDir)) return undefined; // nothing installed, so nothing runs from it
  // Every account sees process 1, unless the system shows each account only its own (/proc mounted with hidepid).
  if (!table.some(([pid]) => pid === 1) && othersMayReach(installDir))
    return `this system hides the processes of other accounts, so ${CANNOT_TELL}`;
  if (bundleSessionMarkers(installDir, self) !== undefined) return undefined;
  const other = table.find(
    ([pid, title]) =>
      regExpTest(OMEGA_TITLE, title) &&
      pid !== self &&
      !(pid === process.ppid && title === "omega-launcher") && // it waits for this process
      isPidAlive(pid),
  );
  return other === undefined
    ? undefined
    : `the permissions of ${path.join(installDir, SESSION_MARKERS)} hide whether process ${other[0]}, another omega, runs from this install`;
}

/**
 * May an account other than this one and root reach `dir`? It needs the search permission on every folder down to it.
 * Root is left out because it can always leave a session marker.
 */
export function othersMayReach(dir: string, etc = "/etc"): boolean {
  try {
    let at = realpathSync(dir);
    for (;;) {
      const { uid, gid, mode } = statSync(at);
      const owner = uid !== 0 && uid !== process.getuid?.() && (mode & 0o100) !== 0;
      if (!owner && (mode & 0o001) === 0 && ((mode & 0o010) === 0 || !othersInGroup(gid, etc)))
        return false;
      if (at === path.dirname(at)) return true;
      at = path.dirname(at);
    }
  } catch {
    return true;
  }
}

/**
 * Is an account other than this one and root in group `gid`? A directory service may keep accounts out of the system's
 * files. Then a group with this account's own number is its private group, and any other counts as shared.
 */
export function othersInGroup(gid: number, etc: string): boolean {
  const rows = (file: string): string[][] =>
    readFileSync(path.join(etc, file), "utf8").split("\n").map((line) => line.split(":"));
  const accounts = rows("passwd");
  const me = accounts.find(([, , uid]) => Number(uid) === process.getuid?.())?.[0];
  const group = rows("group").find(([, , id]) => id === String(gid));
  if (me === undefined || group === undefined) return gid !== process.getuid?.();
  const members = accounts.filter(([, , , id]) => id === String(gid)).map(([name]) => name);
  return [...members, ...(group[3] ?? "").split(",")].some(
    (name) => name !== undefined && name !== "" && name !== me && name !== "root",
  );
}

/** The folder in a package or bundle where each launcher leaves its pid. */
const SESSION_MARKERS = ".omega-sessions";

/**
 * The pid that started launcher `pid`, when that launcher only waits for the Omega it restarted for a proxy: it wrote
 * that pid into its session marker (scripts/launcher-env-file.mjs). A running Omega's marker is empty.
 */
function waitingLauncherParent(installDir: string, pid: number): number | undefined {
  try {
    const text = readFileSync(path.join(installDir, SESSION_MARKERS, String(pid)), "utf8");
    return /^[1-9]\d*$/u.test(text) ? Number(text) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Pids recorded by standalone bundle launchers; process.title can hide their paths from the process table. This
 * process's own launcher, when it only waits for this process, is not another session. Undefined when the folder
 * cannot be read, as when another account's older launcher made it for itself alone.
 */
function bundleSessionMarkers(installDir: string, self: number): readonly number[] | undefined {
  const markerDir = path.join(installDir, SESSION_MARKERS);
  let entries: string[];
  try {
    entries = readdirSync(markerDir);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? [] : undefined;
  }
  return entries
    .map((entry) => /^\d+$/u.test(entry) ? Number(entry) : undefined)
    .filter((pid): pid is number => pid !== undefined && pid !== self && isPidAlive(pid))
    .filter((pid) => pid !== process.ppid || waitingLauncherParent(installDir, pid) === undefined);
}

/** Pids of other processes running a standalone bundle from `installDir`. */
export function otherBundleProcesses(
  installDir: string,
  platform: NodeJS.Platform = process.platform,
  self: number = process.pid,
  table: ProcessTable | undefined = processTable(platform),
): readonly number[] | undefined {
  const markers = bundleSessionMarkers(installDir, self);
  const listed = otherProcessesForMarkers(
    [path.join(installDir, "omega.mjs"), path.join(installDir, "omega-launch.cjs")],
    installDir,
    table,
    self,
  );
  const found = [...new Set([...(markers ?? []), ...(listed ?? [])])];
  if (found.length > 0) return found;
  return listed === undefined || unclearSessions(installDir, platform, self, table) !== undefined
    ? undefined
    : found;
}

/** The pid and the command line, or title, of every process. */
type ProcessTable = readonly (readonly [number, string])[];

function processTable(platform: NodeJS.Platform): ProcessTable | undefined {
  try {
    if (platform === "linux") {
      const rows: Array<[number, string]> = [];
      for (const entry of readdirSync("/proc")) {
        if (!/^\d+$/.test(entry)) continue;
        try {
          rows.push([
            Number(entry),
            readFileSync(`/proc/${entry}/cmdline`, "utf8").split("\0").join(" ").trim(),
          ]);
        } catch {
          // the process exited while the table was read
        }
      }
      return rows;
    }
    if (platform === "darwin") {
      const ps = spawnSync("/bin/ps", ["-A", "-o", "pid=,command="], {
        encoding: "utf8",
        timeout: 10_000,
      });
      if (ps.status !== 0 || typeof ps.stdout !== "string") return undefined;
      return ps.stdout
        .split("\n")
        .map((line) => /^\s*(\d+)\s+(.*)$/.exec(line))
        .filter((match): match is RegExpExecArray => match !== null)
        .map((match): [number, string] => [Number(match[1]), match[2] ?? ""]);
    }
  } catch {
    return undefined;
  }
  return undefined;
}

/** The version in the installed manifest of a global npm install, read from disk now; undefined when unreadable. */
function installedNpmVersion(method: PackageManagerInstall): string | undefined {
  if (method.kind !== "npm-registry" || method.prefix === undefined) return undefined;
  try {
    const manifest = path.join(npmPackageDir(method.prefix, method.packageName), "package.json");
    const version = (JSON.parse(readFileSync(manifest, "utf8")) as { version?: unknown }).version;
    return typeof version === "string" ? version : undefined;
  } catch {
    return undefined;
  }
}

/** {@link changedInstall} for a global npm install; undefined for the others, which nobody else swaps. */
function changedNow(
  method: PackageManagerInstall,
  before: string | undefined,
): string | undefined {
  const installDir = npmInstallDir(method);
  return installDir === undefined || before === undefined
    ? undefined
    : changedInstall(installDir, before);
}

/** Why a step failed, or undefined when it did not. */
function stepProblem(result: StepResult, timeoutMs?: number): string | undefined {
  if (result.errorCode === "ETIMEDOUT" && timeoutMs !== undefined)
    return `stopped after ${Math.round(timeoutMs / 60_000)} minutes`;
  if (result.errorCode !== undefined) return `could not start: ${result.errorCode}`;
  return result.status === 0 ? undefined : `exit ${result.status ?? "signal"}`;
}

/** Install the latest version into a global npm prefix through a staging directory (staged-install.ts). */
function installWithNpm(
  method: { readonly packageName: string },
  prefix: string,
  env: NodeJS.ProcessEnv,
  seams: PackageManagerSeams,
  output: StepOutput,
  options: {
    readonly timeoutMs?: number;
    readonly beforeStep?: (step: PackageManagerStep) => void;
    readonly beforeSwap?: () => string | undefined;
    readonly acceptMissing?: boolean;
  },
): Promise<StagedInstallResult> {
  return installStagedNpm({
    prefix,
    packageName: method.packageName,
    env,
    seams,
    ...(options.beforeSwap === undefined ? {} : { beforeSwap: options.beforeSwap }),
    ...(options.acceptMissing === undefined ? {} : { acceptMissing: options.acceptMissing }),
    runNpm: (stagingPrefix, npmEnv) => {
      const step = { tool: "npm", prefix: stagingPrefix, packageName: method.packageName } as const;
      options.beforeStep?.(step);
      const run = seams.runStep ?? defaultRunStep;
      const why = stepProblem(run(step, output, npmEnv, options.timeoutMs), options.timeoutMs);
      return why === undefined ? undefined : `npm failed (${why})`;
    },
  });
}

/** Where Homebrew keeps its downloads. */
function homebrewCacheDir(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string {
  return (
    env["HOMEBREW_CACHE"] ??
    (platform === "darwin"
      ? path.join(homedir(), "Library", "Caches", "Homebrew")
      : path.join(env["XDG_CACHE_HOME"] ?? path.join(homedir(), ".cache"), "Homebrew"))
  );
}

function installedBy(method: PackageManagerInstall): "homebrew" | "npm" {
  return method.kind === "homebrew" ? "homebrew" : "npm";
}

/** The advice for an install `omega update` does not run a command for. Pure. */
export function packageManagerAdvice(method: PackageManagerInstall): string {
  const version = method.version !== undefined ? ` ${method.version}` : "";
  if (method.kind === "homebrew") {
    return `omega update — installed by Homebrew (${method.formula}${version}), but omega could not find the Homebrew prefix that owns it.\n  update with: \`brew update && brew upgrade ${method.formula}\`.\n`;
  }
  if (method.owner !== undefined) {
    const { manager, global } = method.owner;
    return `omega update — installed by ${manager}${global ? "" : " in a project"} (${method.packageName}${version}); ${manager} manages these files, so omega changes nothing.\n  update with: \`${manualCommandFor(method)}\`${global ? "" : " in that project"}.\n`;
  }
  return `omega update — installed by npm in a project's node_modules (${method.packageName}${version}); that project owns it, so omega changes nothing.\n  update with: \`npm install ${method.packageName}@latest\` in that project.\n`;
}

/**
 * `omega update [--check | --yes]` and the detached `--check --background` refresh for a Homebrew or npm install.
 * Running `omega update` is the consent, as with `brew upgrade` itself, so `--yes` is accepted and not required.
 */
export async function runPackageManagerUpdate(input: {
  readonly args: readonly string[];
  readonly io: ChatCommandIo;
  readonly env: NodeJS.ProcessEnv;
  readonly method: PackageManagerInstall;
  readonly seams?: PackageManagerSeams;
}): Promise<number> {
  const { args, io, env, method } = input;
  const seams = input.seams ?? {};
  if (hasFlag(args, "--background")) return runBackgroundRefresh(env, method, seams);
  const check = hasFlag(args, "--check");
  const yes = hasFlag(args, "--yes") || hasFlag(args, "-y");
  if (method.kind === "npm-registry" && method.owner !== undefined)
    return adviseOwner(io, env, method, method.owner, seams, { check, yes });
  if (check) return runCheck(io, env, method, seams);
  return runUpdate(io, env, method, seams, yes);
}

/** The newest version, and the newest one the install's own program installs now. */
interface Offer {
  readonly latest: string;
  readonly ready: string | undefined;
  readonly times?: VersionTimes;
}

async function offerFor(
  method: PackageManagerInstall,
  seams: PackageManagerSeams,
): Promise<Offer | undefined> {
  if (method.kind !== "npm-registry" || method.owner?.waits !== true) {
    const latest = await latestFor(method, seams);
    return latest === undefined ? undefined : { latest, ready: latest };
  }
  const times = await (seams.versionTimes ?? fetchVersionTimes)(method.packageName);
  if (times === undefined) return undefined;
  return { latest: times.latest, ready: oldEnough(times, (seams.now ?? Date.now)()), times };
}

/**
 * `omega update` and `omega update --check` for a copy that pnpm, Yarn or bun installed: what is out, the command of
 * that program, and from when it works. omega runs nothing, so `--yes` exits 1 when there is something to do.
 */
async function adviseOwner(
  io: ChatCommandIo,
  env: NodeJS.ProcessEnv,
  method: Extract<PackageManagerInstall, { readonly kind: "npm-registry" }>,
  owner: OtherOwner,
  seams: PackageManagerSeams,
  asked: { readonly check: boolean; readonly yes: boolean },
): Promise<number> {
  const offer = await offerFor(method, seams);
  const current = method.version;
  if (offer === undefined || current === undefined) {
    if (asked.check)
      writeOut(
        io,
        "omega update — couldn't check for the latest version (offline or registry unreachable).\n",
      );
    else writeOut(io, packageManagerAdvice(method));
    return asked.check || asked.yes ? 1 : 0;
  }
  const ready =
    offer.ready !== undefined && isNewerVersion(current, offer.ready) ? offer.ready : undefined;
  persistUpdateCheckState(
    withSkipped(
      {
        lastCheck: Date.now(),
        latestVersion: ready ?? current,
        updateAvailable: ready !== undefined,
        installedBy: "npm",
      },
      env,
    ),
    env,
  );
  const held = offer.latest !== ready && isNewerVersion(ready ?? current, offer.latest);
  if (ready === undefined && !held) {
    writeOut(io, `omega update — up to date (${current}).\n`);
    return 0;
  }
  const { manager } = owner;
  const command = `\`${manualCommandFor(method)}\`${owner.global ? "" : " in that project"}`;
  if (!asked.check)
    writeOut(
      io,
      `omega update — installed by ${manager} (omega ${current}), so omega changes nothing itself.\n`,
    );
  const start = asked.check ? "omega update — " : "  ";
  if (ready !== undefined)
    writeOut(io, `${start}${ready} is available (you have ${current}).\n  update with: ${command}.\n`);
  if (held) {
    const at = offer.times === undefined ? undefined : cameOut(offer.times, offer.latest);
    const out = `${offer.latest} ${at === undefined ? "is out" : `came out on ${localTime(at)}`}`;
    const from =
      at === undefined
        ? "Then"
        : `From ${localTime(new Date(at.getTime() + OWNER_WAIT_MS + 60_000))}`;
    writeOut(
      io,
      `${ready === undefined ? `${start}${out} (you have ${current})` : `  ${out} too`}. ${manager} installs a new version only when it is a day old, unless you set another time.\n` +
        `  ${from}, update with: ${command}.\n` +
        `  Do not install \`${method.packageName}@latest\` before that: ${manager} can put back an older version than yours.\n`,
    );
  }
  return asked.yes ? 1 : 0;
}

async function runCheck(
  io: ChatCommandIo,
  env: NodeJS.ProcessEnv,
  method: PackageManagerInstall,
  seams: PackageManagerSeams,
): Promise<number> {
  const latest = await latestFor(method, seams);
  if (latest === undefined) {
    writeOut(
      io,
      "omega update — couldn't check for the latest version (offline or registry unreachable).\n",
    );
    return 1;
  }
  const current = method.version;
  const updateAvailable = current !== undefined && isNewerVersion(current, latest);
  persistUpdateCheckState(
    withSkipped(
      {
        lastCheck: Date.now(),
        latestVersion: latest,
        updateAvailable,
        installedBy: installedBy(method),
      },
      env,
    ),
    env,
  );
  if (!updateAvailable) {
    writeOut(io, `omega update — up to date (${current ?? latest}).\n`);
    return 0;
  }
  const route =
    packageManagerSteps(method) === undefined
      ? `\`${manualCommandFor(method)}\``
      : `\`omega update\` (it runs \`${manualCommandFor(method)}\`)`;
  writeOut(
    io,
    `omega update — ${latest} is available (you have ${current}).\n  update with: ${route}.\n`,
  );
  return 0;
}

async function runUpdate(
  io: ChatCommandIo,
  env: NodeJS.ProcessEnv,
  method: PackageManagerInstall,
  seams: PackageManagerSeams,
  yes: boolean,
): Promise<number> {
  const steps = packageManagerSteps(method);
  if (steps === undefined) {
    // Advice only. `--yes` asked for a change that did not happen, so it exits 1.
    writeOut(io, packageManagerAdvice(method));
    return yes ? 1 : 0;
  }
  const platform = seams.platform ?? process.platform;
  const owner = method.kind === "homebrew" ? "Homebrew" : "npm";
  const dir = managedDir(method, platform);
  const isWritable = dir === undefined || (seams.writable ?? ((at) => canWrite(at, platform)))(dir);
  if (platform === "win32" && !(isWritable && (seams.hasNpm ?? canStartNpm)())) {
    // No failure: the person can do it. The command stands alone, so that it can be copied.
    const why = isWritable
      ? "omega found no npm beside the Node it runs with. Run this yourself"
      : `you may not write ${visibleText(dir ?? "")}. Run this in a terminal of an administrator`;
    writeOut(io, `omega update — ${why}:\n\n${steps.map((step) => `${stepLine(step, platform)}\n`).join("")}`);
    return 0;
  }
  if (!isWritable) {
    writeOut(
      io,
      `omega update — you cannot write ${visibleText(dir ?? "")}, and omega never runs sudo. Run it yourself:\n${steps.map((step) => `  ${stepLine(step, platform)}\n`).join("")}`,
    );
    return 1;
  }
  const current = method.version;
  const latest = await latestFor(method, seams);
  if (latest !== undefined && current !== undefined && !isNewerVersion(current, latest)) {
    persistUpdateCheckState(
      {
        lastCheck: Date.now(),
        latestVersion: latest,
        updateAvailable: false,
        installedBy: installedBy(method),
      },
      env,
    );
    writeOut(io, `omega update — ✓ already up to date (omega ${current}).\n`);
    return 0;
  }
  writeOut(
    io,
    `omega update — installed by ${owner}${current !== undefined ? ` (omega ${current})` : ""}; updating with ${owner}:\n`,
  );
  if (method.kind === "npm-registry" && method.prefix !== undefined && current !== undefined) {
    recordRegistryInstall(env, {
      packageName: method.packageName,
      version: current,
      prefix: method.prefix,
    }); // for `omega update rollback`
  }
  // Read when it is printed: someone may have installed another version while this ran.
  const kept = (rest: string): string =>
    changedNow(method, current) ??
    `omega${current === undefined ? "" : ` ${current}`} is still installed; ${rest}`;
  const announce = (step: PackageManagerStep): void =>
    writeOut(io, `  $ ${stepLine(step, platform)}\n`);
  const lowSpaceNow = (): string | undefined =>
    method.kind === "homebrew"
      ? lowSpaceReason(
          path.join(dir ?? "", "omega", current ?? ""),
          homebrewCacheDir(env, platform),
          seams.freeBytes,
        )
      : npmLowSpaceReason(method.prefix ?? "", method.packageName, env, seams.freeBytes);
  writeOut(io, otherSessionsNote(method, seams));
  let missing: string | undefined;
  let leftover: string | undefined;
  // The background update takes the same lock, so the two never run the package manager on one install at once.
  let waited = false;
  const update = async (): Promise<string | undefined> => {
    if (method.kind === "npm-registry" && method.prefix !== undefined) {
      const now = waited ? installedNpmVersion(method) : undefined;
      // The update this one waited for has put it in place.
      if (now !== undefined && now !== current && !isNewerVersion(now, latest ?? now)) return now;
      const result = await installWithNpm(method, method.prefix, env, seams, "inherit", {
        acceptMissing: true,
        beforeStep: (step) => {
          announce(step);
          writeOut(io, "    (a new copy beside the installed one, which it replaces once it starts)\n");
        },
      });
      if (result.ok) {
        ({ missing, leftover } = result);
        return result.version;
      }
      const after = result.oldCopyKept ? `\n    ${kept("nothing about it changed")}.` : "";
      const why =
        result.older === undefined
          ? ""
          : `\n    ${await heldBackNote(method.packageName, latest, seams)}`;
      writeOut(io, `  ✗ not updated: ${visibleText(result.reason)}.${after}${why}\n`);
      return undefined;
    }
    const lowSpace = lowSpaceNow();
    if (lowSpace !== undefined) {
      writeOut(io, `  ✗ not updated: ${visibleText(lowSpace)}.\n    ${kept("nothing ran")}.\n`);
      return undefined;
    }
    for (const step of steps) {
      announce(step);
      const why = stepProblem((seams.runStep ?? defaultRunStep)(step, "inherit", env, undefined));
      if (why !== undefined) {
        writeOut(
          io,
          `  ✗ \`${stepLine(step, platform)}\` failed (${why}). ${kept("nothing after it ran")}.\n`,
        );
        return undefined;
      }
    }
    const bin = omegaBinOf(method, platform);
    const version = bin === undefined ? undefined : defaultProbeVersion(bin, env);
    if (bin === undefined || version === undefined) {
      writeOut(
        io,
        `  ! ${owner} finished, but \`${bin ?? "omega"} --version\` did not report a version. Check the install with \`omega doctor\`.\n`,
      );
      return undefined;
    }
    const chat = chatStartProblem(bin, env);
    if (chat === undefined) return version;
    writeOut(
      io,
      `  ✗ Homebrew installed omega ${version}, but ${visibleText(chat)}. Free some disk space, then run \`brew reinstall ${method.kind === "homebrew" ? method.formula : "omega"}\`.\n`,
    );
    return undefined;
  };
  let locked = await withAutoUpdateLock(env, update);
  // Closing a chat wakes the update that waited for it in the background, just when a person types `omega update`.
  if (!locked.acquired && locked.writeError === undefined) {
    waited = true;
    writeOut(io, "  another omega update is running; waiting until it has finished\n");
    const until = Date.now() + (seams.lockWaitMs ?? LOCK_WAIT_MS);
    while (!locked.acquired && locked.writeError === undefined && Date.now() < until) {
      await new Promise((resolve) => setTimeout(resolve, LOCK_POLL_MS));
      locked = await withAutoUpdateLock(env, update);
    }
  }
  if (!locked.acquired) {
    const why = visibleText(lockRefusal(env, locked.writeError, lowSpaceNow));
    writeOut(
      io,
      locked.writeError === undefined
        ? `  ✗ ${why}; nothing ran. Run \`omega update\` again when it finishes.\n`
        : `  ✗ not updated: ${why}.\n    ${kept("nothing ran")}.\n`,
    );
    return 1;
  }
  const found = locked.value;
  if (found === undefined) return 1;
  if (
    method.kind === "npm-registry" &&
    latest !== undefined &&
    found === current &&
    isNewerVersion(found, latest)
  ) {
    // A newer version is out, and this npm does not give it yet: the notice stays.
    persistUpdateCheckState(
      withSkipped(
        { lastCheck: Date.now(), latestVersion: latest, updateAvailable: true, installedBy: "npm" },
        env,
      ),
      env,
    );
    const why = await heldBackNote(method.packageName, latest, seams);
    writeOut(io, `  ✗ not updated: npm gave omega ${found} again, the installed version.\n    ${why}\n`);
    return 1;
  }
  persistUpdateCheckState(
    {
      lastCheck: Date.now(),
      latestVersion: found,
      updateAvailable: false,
      installedBy: installedBy(method),
    },
    env,
  );
  if (current !== undefined && found === current) {
    writeOut(io, `  ✓ already up to date (omega ${found}).\n`);
    return 0;
  }
  writeOut(io, `  ✓ updated omega ${current ?? "(unknown)"} → ${found}.\n`);
  if (method.kind === "homebrew") {
    writeOut(
      io,
      `  the replaced version stays in Homebrew's Cellar until \`brew cleanup omega\`.\n`,
    );
  } else if (current !== undefined) {
    writeOut(io, `  \`omega update rollback --yes\` puts ${current} back.\n`);
  }
  if (missing !== undefined && steps[0] !== undefined)
    writeOut(io, `  ! ${missingPackageNote(missing, stepLine(steps[0], platform))}`);
  if (leftover !== undefined)
    writeOut(io, `  ! ${leftoverNote(commandLine(deleteWords(leftover), platform))}`);
  return 0;
}

/** What a person who replaces this install by hand must know about its other Omegas; empty when there are none. */
export function otherSessionsNote(
  method: PackageManagerInstall,
  seams: Pick<PackageManagerSeams, "otherInstallProcesses">,
): string {
  const { open, unclear } = method.kind === "npm-registry" ? otherSessions(method, seams) : {};
  if (open !== undefined) return `  ! ${open}. Restart it afterwards.\n`;
  return unclear === undefined
    ? ""
    : `  ! ${visibleText(unclear)}. If it does, restart it afterwards.\n`;
}

/** The other Omegas of this install as a reason to wait: `open` when one runs, `unclear` when that cannot be told. */
function otherSessions(
  method: PackageManagerInstall,
  seams: Pick<PackageManagerSeams, "otherInstallProcesses">,
): { readonly open?: string; readonly unclear?: string } {
  const others = (seams.otherInstallProcesses ?? otherInstallProcesses)(method);
  if (others !== undefined)
    return others.length === 0 ? {} : { open: "another omega process runs from this install" };
  const installDir = seams.otherInstallProcesses === undefined ? npmInstallDir(method) : undefined;
  return {
    unclear:
      (installDir === undefined ? undefined : unclearSessions(installDir)) ?? CANNOT_TELL,
  };
}

/**
 * Keep what a later check must not forget: the version the user rolled back from and, while the latest version stays
 * the same, the package npm left out of it and whether the user was told why omega did not install it.
 */
export function withSkipped(state: UpdateCheckState, env: NodeJS.ProcessEnv): UpdateCheckState {
  const prior = readUpdateCheckState(env);
  return {
    ...state,
    ...(prior?.skippedVersion === undefined ? {} : { skippedVersion: prior.skippedVersion }),
    ...(prior?.missingPackage === undefined || prior.latestVersion !== state.latestVersion
      ? {}
      : { missingPackage: prior.missingPackage }),
    ...(prior?.sessionsUnclear === undefined || prior.latestVersion !== state.latestVersion
      ? {}
      : { sessionsUnclear: prior.sessionsUnclear }),
    ...(prior?.failedAt === undefined || prior.latestVersion !== state.latestVersion
      ? {}
      : { failedAt: prior.failedAt }),
  };
}

/** Keep `state`, and let one launch say that the background update cannot tell whether another Omega is open. */
function persistUnclear(state: UpdateCheckState, env: NodeJS.ProcessEnv): void {
  const kept = withSkipped(state, env);
  persistUpdateCheckState({ ...kept, sessionsUnclear: kept.sessionsUnclear ?? "new" }, env);
}

const logLine = (text: string): string => `${new Date().toISOString()} omega ${text}\n`;

function writeLog(env: NodeJS.ProcessEnv, line: string): void {
  try {
    writeFileSync(path.join(connectHomeDir(env), AUTO_UPDATE_LOG), line, { mode: 0o600 });
  } catch {
    // the notice stays; there is nowhere to say more
  }
}

/**
 * A standalone bundle that cannot tell whether another Omega runs from it keeps its version `current`. The next launch
 * and the log say why when a newer one is out, as they do for an npm install.
 */
export function keepUnclearBundle(
  env: NodeJS.ProcessEnv,
  installDir: string,
  current: string,
  latest: string | undefined,
): void {
  const state = { ...readUpdateCheckState(env), lastCheck: Date.now() };
  if (latest === undefined) return void persistUpdateCheckState(state, env);
  const checked = { lastCheck: state.lastCheck, latestVersion: latest };
  const updateAvailable = isNewerVersion(current, latest);
  if (!updateAvailable || latest === state.skippedVersion)
    return void persistUpdateCheckState(withSkipped({ ...checked, updateAvailable }, env), env);
  persistUnclear({ ...checked, updateAvailable: true }, env);
  const why = unclearSessions(installDir) ?? CANNOT_TELL;
  writeLog(env, logLine(`${current} was not updated to ${latest}: ${visibleText(why)}. omega ${current} is still installed.`));
}

const NOT_WRITABLE = "the npm prefix is not writable";

/** Why the background refresh does not update this install by itself, or undefined when it may. */
export function backgroundUpdateRefusal(
  method: PackageManagerInstall,
  latest: string,
  env: NodeJS.ProcessEnv,
  context: {
    readonly skippedVersion?: string;
    readonly platform: NodeJS.Platform;
    readonly writable: (dir: string) => boolean;
  },
): string | undefined {
  if (method.kind === "homebrew") return "Homebrew installs update only when asked";
  if (method.prefix === undefined) return "a project's own copy is the project's";
  if (isAutoUpdateDisabled(env, readAutoUpdateConfig(env)) || looksAreOff(env))
    return "automatic updates are turned off";
  if (isCiEnvironment(env)) return "CI";
  if (context.platform === "win32") return "Windows";
  if (latest === context.skippedVersion) return `the user rolled back from ${latest}`;
  const dir = managedDir(method, context.platform);
  if (dir === undefined || !context.writable(dir)) return NOT_WRITABLE;
  return undefined;
}

/**
 * The detached launch refresh. It records what it saw for the next launch's notice and, for a global npm install
 * whose user did not opt out, installs the new version once the launching session has exited. Silent; exits 0.
 */
async function runBackgroundRefresh(
  env: NodeJS.ProcessEnv,
  method: PackageManagerInstall,
  seams: PackageManagerSeams,
): Promise<number> {
  const current = method.version;
  /** The newest version that its program installs now; undefined when that cannot be told, or npm has no file of it yet. */
  const newest = async (): Promise<string | undefined> => {
    const offer = await offerFor(method, seams);
    const version = offer && (offer.ready ?? current ?? offer.latest);
    // A version that a program holds back for a day has its file by then.
    if (version === undefined || method.kind !== "npm-registry" || offer?.times !== undefined) return version;
    if (current === undefined || !isNewerVersion(current, version)) return version;
    const served = await (seams.isServed ?? isServedByNpm)(method.packageName, version);
    return served ? version : undefined;
  };
  const latest = await newest();
  const prior = readUpdateCheckState(env);
  if (latest === undefined) {
    persistUpdateCheckState({ ...(prior ?? {}), lastCheck: Date.now() }, env); // the next look asks again; the notice stays
    return 0;
  }
  const updateAvailable = current !== undefined && isNewerVersion(current, latest);
  const skippedVersion = prior?.skippedVersion;
  const checked = withSkipped(
    {
      lastCheck: Date.now(),
      latestVersion: latest,
      updateAvailable,
      installedBy: installedBy(method),
    },
    env,
  );
  persistUpdateCheckState(checked, env);
  if (!updateAvailable || current === undefined) return 0;
  const platform = seams.platform ?? process.platform;
  const refusal = backgroundUpdateRefusal(method, latest, env, {
    ...(skippedVersion !== undefined ? { skippedVersion } : {}),
    platform,
    writable: seams.writable ?? canWrite,
  });
  const steps = packageManagerSteps(method);
  if (steps === undefined || (refusal !== undefined && refusal !== NOT_WRITABLE)) return 0;
  const logFile = path.join(connectHomeDir(env), AUTO_UPDATE_LOG);
  let aim = latest;
  const notUpdated = (reason: string, kept = true): string =>
    logLine(
      `${current} was not updated to ${aim}: ${visibleText(reason)}.${kept ? ` ${changedNow(method, current) ?? `omega ${current} is still installed`}.` : ""}`,
    );
  // Not knowing counts as busy. Checked before the lock too, so a long `omega update` keeps its lock.
  const othersRunning = (): string | undefined => {
    const { open, unclear } = otherSessions(method, seams);
    if (unclear === undefined) return open;
    persistUnclear(checked, env);
    return unclear;
  };
  const log = (reason: string): void => writeLog(env, notUpdated(reason));
  const busy = (): boolean => {
    const why = othersRunning();
    if (why !== undefined) log(why);
    return why !== undefined;
  };
  // The other refusals are the user's own choice. This one is not, so it is worth a line.
  if (refusal !== undefined) {
    log(refusal);
    return 0;
  }
  const { failedAt } = checked;
  if (failedAt !== undefined && Math.abs(Date.now() - failedAt) < DEFAULT_INTERVAL_MS) return 0;
  if (method.kind === "npm-registry") {
    // Behind a proxy this process's own launcher waits for it. Only the marker in the install tells it from the session.
    const dir = npmPackageDir(method.prefix ?? "", method.packageName);
    const untilAlone = async (isMine: () => boolean): Promise<boolean> => {
      const until = Date.now() + PARENT_WAIT_MS;
      if (!(await (seams.waitForLauncherExit ?? waitForLauncherExit)(dir))) {
        log("the omega session that started this update is still open");
        return false;
      }
      await (seams.waitForOthers ?? waitForOthers)(method, until, isMine);
      return isMine() && !busy();
    };
    const waited = await withUpdateWait(env, dir, untilAlone);
    // Not acquired: another one waits for this install, and installs what is newest then. Or the disk is full.
    const isAlone = waited.acquired
      ? waited.value
      : waited.writeError !== undefined && (await untilAlone(() => true));
    if (!isAlone) return 0;
  }
  const locked = await withAutoUpdateLock(env, async () => {
    // The wait can last hours. Decide again from what is true now: the user may have updated or rolled back by
    // hand, or turned automatic updates off, since this process started, and npm installs what is newest now.
    const now = await newest();
    if (now === undefined) {
      log("npm did not answer, or does not hand out the newest version yet");
      return undefined;
    }
    aim = now;
    const before = installedNpmVersion(method);
    const skippedNow = readUpdateCheckState(env)?.skippedVersion;
    const refusedNow = backgroundUpdateRefusal(method, now, env, {
      ...(skippedNow !== undefined ? { skippedVersion: skippedNow } : {}),
      platform,
      writable: seams.writable ?? canWrite,
    });
    if (
      before === undefined ||
      !isNewerVersion(before, now) ||
      refusedNow !== undefined ||
      busy()
    )
      return undefined;
    if (method.kind === "npm-registry" && method.prefix !== undefined) {
      recordRegistryInstall(env, {
        packageName: method.packageName,
        version: before,
        prefix: method.prefix,
      });
    }
    if (method.kind !== "npm-registry" || method.prefix === undefined) return undefined;
    let fd: number | undefined;
    let moved: { readonly from: string; readonly to: string } | undefined;
    let isOpened = false; // a chat may open while npm runs
    const tryTomorrow = (missing?: string): void => {
      const at = Date.now();
      const failed = withSkipped({ ...checked, lastCheck: at, latestVersion: now }, env);
      persistUpdateCheckState(
        { ...failed, ...(missing === undefined ? {} : { missingPackage: missing }), failedAt: at },
        env,
      );
    };
    try {
      fd = openSync(logFile, "w", 0o600);
      const result = await installWithNpm(method, method.prefix, env, seams, { fd }, {
        timeoutMs: BACKGROUND_STEP_TIMEOUT_MS,
        // npm takes seconds to minutes: a chat opened meanwhile keeps the files it runs from.
        beforeSwap: () => {
          const why = othersRunning();
          isOpened = why !== undefined;
          return why;
        },
      });
      if (result.ok) {
        moved = { from: before, to: result.version };
        if (result.version === before) tryTomorrow(); // its registry does not have the new one yet
        if (result.leftover !== undefined)
          writeSync(
            fd,
            logLine(
              `${before} was updated to ${result.version}, but ${leftoverNote(commandLine(["sudo", "rm", "-rf", result.leftover], platform)).trimEnd()}`,
            ),
          );
        return moved;
      }
      if (!isOpened) tryTomorrow(result.missing);
      const wayOut =
        result.missing === undefined
          ? result.older === undefined
            ? ""
            : `. ${HELD_BACK}`
          : `. Run \`omega update\` to update without it: ${lossWithout(result.missing)} then`;
      writeSync(fd, notUpdated(`${result.reason}${wayOut}`, result.oldCopyKept));
    } catch {
      // the log cannot be written: a refused or failed install changed nothing, and the notice stays
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
    return moved;
  });
  if (!locked.acquired && locked.writeError !== undefined && method.kind === "npm-registry")
    log(
      lockRefusal(env, locked.writeError, () =>
        npmLowSpaceReason(method.prefix ?? "", method.packageName, env, seams.freeBytes),
      ),
    );
  const moved = locked.acquired ? locked.value : undefined;
  if (moved === undefined || moved.to === moved.from) return 0; // the notice stays
  persistUpdateCheckState(
    {
      lastCheck: Date.now(),
      latestVersion: moved.to,
      updateAvailable: false,
      installedBy: installedBy(method),
      autoUpdatedFrom: moved.from,
      autoUpdatedTo: moved.to,
    },
    env,
  );
  return 0;
}
