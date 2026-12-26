/**
 * Puts one version of omega into a global npm install without touching the installed copy until the new one works.
 *
 * npm replaces a global package in place: it moves the old copy aside, extracts into the live directory and deletes
 * the old copy. On a disk that fills up it can still exit 0 with half-written files, or fail and leave no `omega` at
 * all. So npm installs into a staging directory beside the package, on the same disk. The staged copy must have the
 * files the registry published, start, report its version and load the chat code. Only then is the installed copy
 * renamed aside and the new one renamed into its place; if the installed command does not start after that, the old
 * copy is put back. Every failure before the swap leaves the installed copy as it was. While omega runs from the
 * install, nothing is replaced: the new copy is kept beside the old one and only new starts use it (ready-copy.ts).
 *
 * Used by `omega update`, its background run (package-manager-update.ts) and `omega update rollback`
 * (registry-rollback.ts) for npm installs; the space check and the start check also cover Homebrew.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  accessSync,
  constants,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  statfsSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { open } from "node:fs/promises";
import { homedir, hostname, tmpdir } from "node:os";
import path from "node:path";
import { cutForDisplay } from "../display-cut.js";
import { pathSegment } from "../path-segment.js";
import { regExpExec } from "../own-fields.js";
import {
  autoUpdateLockPath,
  isPidAlive,
  withAutoUpdateLock,
  withLock,
  type LockOutcome,
} from "./auto-update.js";
import {
  attempt,
  commandOf,
  COPY_MARK,
  keepAsReady,
  linkedCopy,
  linkText,
  manifestOf,
  npmPackageDir,
  READY_DIR,
  removeCopy,
  removeTree,
  replaceLink,
  startVersionOf,
  startWith,
  syncDir,
} from "./ready-copy.js";
import { lossWithout } from "./start-notice.js";

/** What the registry says a published version holds, without its dependencies. */
export interface PublishedSize {
  readonly files: number;
  readonly bytes: number;
}

/** Test seams; production asks the disk and the registry. */
export interface StagedInstallSeams {
  /** Free bytes on the disk that holds `dir` (default: statfs); undefined when unknown, which skips the check. */
  readonly freeBytes?: (dir: string) => number | undefined;
  /** The files and bytes of a published version (default: registry.npmjs.org); undefined when unknown. */
  readonly publishedSize?: (
    packageName: string,
    version: string,
  ) => Promise<PublishedSize | undefined>;
}

export type StagedInstallResult =
  /** `version` is installed. `replaced` is false when npm offered the version that was already there. */
  | {
      readonly ok: true;
      readonly version: string;
      readonly replaced: boolean;
      /** An optional package the old copy had and this one lacks: npm left it out. */
      readonly missing?: string;
      /** Where the replaced copy still is, when this account may not delete it. */
      readonly leftover?: string;
    }
  | {
      readonly ok: false;
      readonly reason: string;
      /** False only when the old copy could not be put back; `reason` then says where it is. */
      readonly oldCopyKept: boolean;
      /** npm itself failed, so running its command by hand shows the reason. */
      readonly npmFailed: boolean;
      /** The optional package npm left out, when that is the reason. */
      readonly missing?: string;
      /** The version that was downloaded whole but does not start on this computer: trying it again changes nothing. */
      readonly broken?: string;
    };

/**
 * Where a tested new copy goes: in npm's place (the old one is replaced, so nothing may run from it), beside it for the
 * next start (ready-copy.ts; running windows keep every file they have), or nowhere, with the reason.
 */
export type Placement = "npm" | "ready" | { readonly refuse: string };

const STAGING_NAME = /^\.omega-update-(\d+)-[A-Za-z0-9]{6}$/u;
/** A replaced copy that could not move into the staging directory: that directory's name, then this. */
const BESIDE = ".previous";
/** A directory npm moved aside is removed only after this long, so a running `npm i -g` keeps its own. */
const NPM_LEFTOVER_AGE_MS = 60 * 60 * 1000;
const MB = 1024 * 1024;

/** The marker line proves a staging directory is omega's, and names the machine its process id belongs to. */
function stagingMark(): string {
  return `omega update staging directory on ${hostname()}\n`;
}

function codeOf(error: unknown): string {
  return error instanceof Error
    ? ((error as NodeJS.ErrnoException).code ?? error.message)
    : "unknown error";
}

/** Regular files under `dir`, their bytes, and the disk space they take. `skip` names top-level entries to leave out. */
function treeSize(dir: string, skip: readonly string[] = []): PublishedSize & { disk: number } {
  let files = 0;
  let bytes = 0;
  let disk = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (skip.includes(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const inner = treeSize(full);
      files += inner.files;
      bytes += inner.bytes;
      disk += inner.disk;
    } else if (entry.isFile()) {
      const stat = lstatSync(full);
      files += 1;
      bytes += stat.size;
      disk += Math.max(stat.blocks * 512, stat.size);
    }
  }
  return { files, bytes, disk };
}

function defaultFreeBytes(dir: string): number | undefined {
  try {
    const stat = statfsSync(dir);
    return stat.bavail * stat.bsize;
  } catch {
    return undefined;
  }
}

function nearestExisting(dir: string): string {
  let at = path.resolve(dir);
  while (!existsSync(at) && path.dirname(at) !== at) at = path.dirname(at);
  return at;
}

/**
 * Why an update of the copy in `installedDir` would run out of space, or undefined when it fits or cannot be told.
 * Measured with a published release: the new copy takes the size of the installed one, and the package manager's
 * downloads 0.62 of it. Each gets about a quarter more. Two needs on one disk are added up.
 */
export function lowSpaceReason(
  installedDir: string,
  cacheDir: string,
  freeBytes: (dir: string) => number | undefined = defaultFreeBytes,
): string | undefined {
  const needs = new Map<number, { readonly dir: string; bytes: number }>();
  try {
    const installed = treeSize(installedDir, [READY_DIR]).disk; // the copies kept inside it do not count
    for (const [dir, share] of [
      [path.dirname(installedDir), 1.25],
      [nearestExisting(cacheDir), 0.75],
    ] as const) {
      const disk = statSync(dir).dev;
      const need = needs.get(disk);
      if (need === undefined) needs.set(disk, { dir, bytes: installed * share });
      else need.bytes += installed * share;
    }
  } catch {
    return undefined;
  }
  for (const { dir, bytes } of needs.values()) {
    const short = shortOf(dir, bytes, freeBytes);
    if (short !== undefined) return short;
  }
  return undefined;
}

function shortOf(
  dir: string,
  bytes: number,
  freeBytes: (dir: string) => number | undefined,
): string | undefined {
  const free = freeBytes(dir);
  return free !== undefined && free < bytes
    ? `it needs about ${Math.ceil(bytes / MB)} MB free on the disk that holds ${dir}, and ${Math.floor(free / MB)} MB is free`
    : undefined;
}

/** The `cache` setting of an npmrc file, with npm's `${NAME}` and `~/` filled in; undefined when it sets none. */
function npmrcCache(file: string, env: NodeJS.ProcessEnv): string | undefined {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
  const value = text
    .split("\n")
    .map((line) => regExpExec(/^\s*cache\s*=\s*(["']?)(.+?)\1\s*$/u, line)?.[2])
    .filter((found) => found !== undefined)
    .at(-1)
    ?.replace(/\$\{(\w+)\}/gu, (whole, name: string) => env[name] ?? whole)
    .replace(/^~(?=\/)/u, homedir());
  return value !== undefined && path.isAbsolute(value) ? value : undefined;
}

/** Where npm keeps its downloads: the environment, the user's npmrc, the prefix's, then npm's default. */
export function npmCacheDir(env: NodeJS.ProcessEnv, prefix: string): string {
  const userconfig =
    env["npm_config_userconfig"] ?? env["NPM_CONFIG_USERCONFIG"] ?? path.join(homedir(), ".npmrc");
  return (
    env["npm_config_cache"] ??
    env["NPM_CONFIG_CACHE"] ??
    npmrcCache(userconfig, env) ??
    npmrcCache(path.join(prefix, "etc", "npmrc"), env) ??
    path.join(homedir(), ".npm")
  );
}

/** {@link lowSpaceReason} for a global npm install. */
export function npmLowSpaceReason(
  prefix: string,
  packageName: string,
  env: NodeJS.ProcessEnv,
  freeBytes?: (dir: string) => number | undefined,
): string | undefined {
  return lowSpaceReason(npmPackageDir(prefix, packageName), npmCacheDir(env, prefix), freeBytes);
}

/**
 * Run `action` under both update locks: the one of this omega home, which older versions take too, and one beside npm's
 * copy, so two homes or two users of one npm prefix never change it at the same time.
 */
export async function withInstallLock<T>(
  env: NodeJS.ProcessEnv,
  prefix: string,
  packageName: string,
  action: () => Promise<T>,
): Promise<LockOutcome<T> & { readonly lock?: string }> {
  const lock = path.join(path.dirname(npmPackageDir(prefix, packageName)), ".omega-update.lock");
  const home = await withAutoUpdateLock(env, () => withLock(lock, action));
  if (!home.acquired) return home;
  return home.value.acquired ? home.value : { ...home.value, lock };
}

/** Why the update lock was not taken. A disk too full to write it is reported as the space an update needs. */
export function lockRefusal(
  env: NodeJS.ProcessEnv,
  writeError: string | undefined,
  lowSpace: () => string | undefined,
  lock: string = autoUpdateLockPath(env),
): string {
  if (writeError === undefined) return `another omega update is running (${lock})`;
  const remedy =
    writeError === "ENOSPC" || writeError === "EDQUOT"
      ? "Free some space there"
      : `Make ${path.dirname(lock)} writable for your account`;
  return (
    lowSpace() ??
    `omega cannot write its update lock ${lock} (${writeError}). ${remedy}, then run \`omega update\` again`
  );
}

/** The version `<bin> --version` reports, or undefined when it does not start. The exit status is the verdict. */
export function defaultProbeVersion(omegaBin: string, env: NodeJS.ProcessEnv): string | undefined {
  if (!existsSync(omegaBin)) return undefined;
  const probe = spawnSync(omegaBin, ["--version"], {
    env: { ...env },
    encoding: "utf8",
    shell: false,
    timeout: 30_000,
  });
  if (probe.status !== 0) return undefined;
  return /\b(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/u.exec(probe.stdout ?? "")?.[1];
}

/**
 * Why `<bin> chat` does not start, or undefined when it does. `--version` loads almost nothing, so this runs a real
 * chat with the offline echo backend and no input: every published version prints its start screen and exits 0. An
 * entry file cut short can also exit 0, but prints nothing. The chat gets its own omega home and working directory
 * and none of the user's OMEGA_ settings: the new version must not migrate or write the user's data before it has
 * been accepted. A release that fails this can never be installed by an update: scripts/release/release-installer-proof.mjs
 * runs the same command.
 */
export function chatStartProblem(omegaBin: string, env: NodeJS.ProcessEnv): string | undefined {
  let scratch: string | undefined;
  try {
    scratch = mkdtempSync(path.join(tmpdir(), "omega-update-check-"));
    const home = path.join(scratch, "home");
    const cwd = path.join(scratch, "work");
    mkdirSync(home);
    mkdirSync(cwd);
    const own = Object.entries(env).filter(([key]) => !key.startsWith("OMEGA_"));
    const chat = spawnSync(omegaBin, ["chat", "--backend", "echo"], {
      cwd,
      env: {
        ...Object.fromEntries(own),
        OMEGA_HOME: home,
        OMEGA_TELEMETRY: "0",
        DO_NOT_TRACK: "1",
        OMEGA_NO_UPDATE_CHECK: "1",
        OMEGA_NO_AUTO_UPDATE: "1",
      },
      encoding: "utf8",
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 60_000,
    });
    if (chat.status === 0)
      return (chat.stdout ?? "").trim().length > 0 ? undefined : "its chat prints nothing";
    const lines = (chat.stderr ?? "").split("\n").map((line) => line.trim());
    const why =
      lines.find((line) => /error|did not start|failed/iu.test(line)) ??
      lines.find((line) => line.length > 0) ??
      (chat.error === undefined ? `exit ${chat.status ?? "signal"}` : codeOf(chat.error));
    return `its chat does not start (${cutForDisplay(why, 300)})`;
  } catch (error) {
    return `its chat could not be checked (${codeOf(error)})`;
  } finally {
    if (scratch !== undefined) rmSync(scratch, { recursive: true, force: true });
  }
}

async function defaultPublishedSize(
  packageName: string,
  version: string,
): Promise<PublishedSize | undefined> {
  try {
    const url = `https://registry.npmjs.org/${pathSegment(packageName)}/${pathSegment(version)}`;
    const res = await fetch(url, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(5_000),
    });
    if (!res.ok) return undefined;
    const { dist } = (await res.json()) as {
      dist?: { fileCount?: unknown; unpackedSize?: unknown };
    };
    return typeof dist?.fileCount === "number" && typeof dist.unpackedSize === "number"
      ? { files: dist.fileCount, bytes: dist.unpackedSize }
      : undefined;
  } catch {
    return undefined;
  }
}

/** The name npm moves `from` to while it replaces it (@npmcli/arborist, lib/retire-path.js). */
export function npmRetiredPath(from: string): string {
  const hash = createHash("sha1")
    .update(from)
    .digest("base64")
    .replace(/[^A-Za-z0-9]+/gu, "");
  return path.join(path.dirname(from), `.${path.basename(from)}-${hash.slice(0, 8)}`);
}

/**
 * Remove what stopped updates of this install left behind: staging directories that carry omega's marker and whose
 * process is gone, and the copy and link npm moved aside, by the exact names npm gives them for this install, or that
 * an update moved aside itself. Nothing else is touched, and nothing is removed unless the installed copy is there.
 */
function clearLeftovers(prefix: string, packageName: string): void {
  const live = npmPackageDir(prefix, packageName);
  if (manifestOf(live).name !== packageName) return;
  const ours = (file: string): boolean => lstatSync(file).uid === process.getuid?.();
  const old = (file: string): boolean => Date.now() - lstatSync(file).ctimeMs > NPM_LEFTOVER_AGE_MS;
  const removeRetired = (dir: string): void => {
    if (!lstatSync(dir).isDirectory() || !ours(dir) || !old(dir)) return;
    // package.json goes with the rest, so a half-deleted copy may have none; another package's name refuses.
    const { name } = manifestOf(dir);
    if (name === undefined || name === packageName) removeTree(dir);
  };
  // An attempt fails when the file is absent, or not ours to read or remove.
  attempt(() => {
    for (const name of readdirSync(path.dirname(live))) {
      const beside = name.endsWith(BESIDE);
      const pid = regExpExec(STAGING_NAME, beside ? name.slice(0, -BESIDE.length) : name)?.[1];
      if (pid === undefined || isPidAlive(Number(pid))) continue;
      const dir = path.join(path.dirname(live), name);
      attempt(() => {
        if (beside) return removeRetired(dir);
        if (!lstatSync(dir).isDirectory() || !ours(dir)) return;
        if (readFileSync(path.join(dir, COPY_MARK), "utf8") === stagingMark())
          removeCopy(dir, packageName);
      });
    }
  });
  attempt(() => removeRetired(npmRetiredPath(live)));
  attempt(() => {
    const retired = npmRetiredPath(path.join(prefix, "bin", "omega"));
    const target = path.resolve(path.dirname(retired), readlinkSync(retired));
    if (target.startsWith(live + path.sep) && ours(retired) && old(retired)) unlinkSync(retired);
  });
}

/** An optional package the installed copy has and the new one asks for, that npm left out: it does so without an error. */
function droppedPackage(live: string, staged: string): string | undefined {
  const { optionalDependencies } = manifestOf(staged);
  const has = (dir: string, name: string): boolean =>
    existsSync(path.join(dir, "node_modules", name, "package.json"));
  return Object.keys(optionalDependencies ?? {}).find(
    (name) => has(live, name) && !has(staged, name),
  );
}

/** What to print when an update went on without `missing`; `npmLine` is the npm command that installs it again. */
export function missingPackageNote(missing: string, npmLine: string): string {
  return `npm left out ${missing}, so ${lossWithout(missing)}. When npm can install it again, this puts it back:\n    ${npmLine}\n`;
}

/** What to print when the replaced copy could not be deleted; `rmLine` is the command that deletes it. */
export function leftoverNote(rmLine: string): string {
  return `the replaced copy could not be deleted (you may not change its files). omega does not need it any more; this deletes it:\n    ${rmLine}\n`;
}

/** Why the staged copy may not replace the installed one, or undefined when it may. */
async function stagedCopyProblem(
  stagedDir: string,
  stagedBin: string,
  packageName: string,
  version: string,
  env: NodeJS.ProcessEnv,
  publishedSize: NonNullable<StagedInstallSeams["publishedSize"]>,
): Promise<{ readonly why: string; readonly broken: boolean } | undefined> {
  const published = await publishedSize(packageName, version);
  if (published !== undefined) {
    const found = treeSize(stagedDir, ["node_modules"]);
    if (found.files !== published.files || found.bytes !== published.bytes)
      return {
        why: `npm wrote an incomplete copy (${found.files} of ${published.files} files, ${found.bytes} of ${published.bytes} bytes); the disk may have filled up`,
        broken: false,
      };
  }
  const why = copyStartProblem(stagedBin, version, env);
  if (why === undefined) return undefined;
  // Blame the version only when it was whole and had room to start: a full disk fails any version, and passes.
  const room = [stagedDir, tmpdir()].every((dir) => (defaultFreeBytes(dir) ?? Infinity) > 50 * MB);
  return { why, broken: published !== undefined && room && !why.includes("could not be checked") };
}

/** Why the copy whose command is `omegaBin` cannot be used as `version`, or undefined when it starts and its chat loads. */
export function copyStartProblem(
  omegaBin: string,
  version: string,
  env: NodeJS.ProcessEnv,
): string | undefined {
  const reported = defaultProbeVersion(omegaBin, env);
  if (reported !== version)
    return reported === undefined
      ? "the new copy does not start"
      : `the new copy reported ${reported}, not ${version}`;
  const chat = chatStartProblem(omegaBin, env);
  return chat === undefined ? undefined : `the new copy starts, but ${chat}`;
}

/** Answers of a file system that has no way to sync a file; there is nothing more to do on it. */
const NO_SYNC = new Set(["EINVAL", "ENOSYS", "ENOTSUP", "EOPNOTSUPP"]);

/**
 * Write every file under `dir` through to the disk. A rename can reach the disk before the contents of a new file do,
 * and a power cut between the two would leave an omega of empty files where the old copy was.
 */
async function syncFiles(dir: string): Promise<void> {
  const files = readdirSync(dir, { recursive: true, withFileTypes: true }).filter((entry) =>
    entry.isFile(),
  );
  let next = 0;
  const worker = async (): Promise<void> => {
    for (let entry = files[next++]; entry !== undefined; entry = files[next++]) {
      const file = await open(path.join(entry.parentPath, entry.name), "r");
      try {
        await file.sync();
      } catch (error) {
        if (!NO_SYNC.has(codeOf(error))) throw error;
      } finally {
        await file.close();
      }
    }
  };
  await Promise.all(Array.from({ length: 8 }, worker));
}

/** What a new start runs now, when that is no longer version `before`: someone else may install one meanwhile. */
export function changedInstall(
  prefix: string,
  packageName: string,
  before: string | undefined,
): string | undefined {
  const version = startVersionOf(prefix, packageName);
  if (version === before) return undefined;
  return version !== undefined
    ? `omega ${version} is installed now`
    : "no complete omega is installed at this moment, as while an npm runs; check with `omega --version`";
}

/** Swap the staged copy in. Returns why it could not, after putting the old copy back. */
function swapIn(input: {
  readonly live: string;
  readonly bin: string;
  readonly staged: string;
  readonly binTarget: string;
  readonly previous: string;
  /** Used instead of `previous` when this account may not move the old copy into another directory. */
  readonly beside: string;
  readonly version: string;
  readonly env: NodeJS.ProcessEnv;
  readonly freeBytes: (dir: string) => number | undefined;
}): { readonly reason: string; readonly keepStaging: boolean } | undefined {
  const { live, bin, staged, binTarget, version, env, freeBytes } = input;
  let { previous } = input;
  const oldTarget = linkText(bin);
  /** True once `previous` holds the whole old copy; until then `live` still does. */
  let aside = false;
  let problem: string;
  try {
    // After an automatic update the link names a ready copy inside `live`, which moves away now. Point it at npm's own
    // copy first: stopped at any moment from here on, it names a file that is there, or is there again after the renames.
    const own = commandOf(live);
    const named = oldTarget === undefined ? own : path.resolve(path.dirname(bin), oldTarget);
    if (own !== undefined && named !== own && existsSync(own)) {
      replaceLink(bin, path.relative(path.dirname(bin), own));
      syncDir(path.dirname(bin));
    }
    try {
      try {
        renameSync(live, previous);
      } catch (error) {
        // Moving a directory to another parent needs write access to the directory itself, which one that root made
        // with `sudo npm i -g` does not give. A new name in the same parent, as npm does it, does not need that.
        if (!["EACCES", "EPERM"].includes(codeOf(error))) throw error;
        previous = input.beside;
        renameSync(live, previous);
      }
      aside = true;
    } catch (error) {
      // An overlay filesystem refuses to rename a directory of a container image's layer. Copy it, then remove it.
      if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
      accessSync(live, constants.W_OK); // else it can be copied, but not removed
      const short = shortOf(path.dirname(live), treeSize(live).disk * 1.05, freeBytes);
      if (short !== undefined) throw new Error(short);
      cpSync(live, previous, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true });
      aside = true;
      rmSync(live, { recursive: true });
    }
    renameSync(staged, live);
    if (linkText(bin) !== binTarget) replaceLink(bin, binTarget);
    const reported = defaultProbeVersion(bin, env);
    if (reported === version) return undefined;
    problem = `the new copy did not start from its place (it reported ${reported ?? "no version"})`;
  } catch (error) {
    problem = `the new copy could not be put in place (${codeOf(error)})`;
  }
  try {
    if (aside) {
      rmSync(live, { recursive: true, force: true });
      renameSync(previous, live);
    }
    if (oldTarget !== undefined && linkText(bin) !== oldTarget) replaceLink(bin, oldTarget);
    return { reason: problem, keepStaging: false };
  } catch (error) {
    return {
      reason: `${problem}, and the old copy could not be put back (${codeOf(error)}). It is in ${previous}; move it to ${live}`,
      keepStaging: true,
    };
  }
}

/**
 * Install `packageName` into the global npm prefix `prefix` with `runNpm`, which must run npm for the prefix it is
 * given and return why it failed, or undefined. `ok` with `replaced` means a new start of omega runs the new version.
 */
export async function installStagedNpm(input: {
  readonly prefix: string;
  readonly packageName: string;
  readonly env: NodeJS.ProcessEnv;
  readonly runNpm: (stagingPrefix: string, env: NodeJS.ProcessEnv) => string | undefined;
  /** Asked once the new copy is tested, with its package directory: where it goes (default: npm's place). */
  readonly place?: (stagedDir: string) => Placement;
  /** Go on when npm left out an optional package the installed copy has: a person asked for this version. */
  readonly acceptMissing?: boolean;
  readonly seams?: StagedInstallSeams;
}): Promise<StagedInstallResult> {
  const { prefix, packageName, env, runNpm } = input;
  const seams = input.seams ?? {};
  const live = npmPackageDir(prefix, packageName);
  const bin = path.join(prefix, "bin", "omega");
  const refuse = (
    reason: string,
    npmFailed = false,
  ): Extract<StagedInstallResult, { readonly ok: false }> => ({
    ok: false,
    reason,
    oldCopyKept: !keepStaging,
    npmFailed,
  });
  /** The version a new start runs. npm, typed in another terminal, takes no lock of omega's and can change it. */
  const installedNow = (): string | undefined => startVersionOf(prefix, packageName);
  let staging: string | undefined;
  let keepStaging = false;
  clearLeftovers(prefix, packageName);
  const lowSpace = npmLowSpaceReason(prefix, packageName, env, seams.freeBytes);
  if (lowSpace !== undefined) return refuse(lowSpace);
  try {
    staging = mkdtempSync(path.join(path.dirname(live), `.omega-update-${process.pid}-`));
    writeFileSync(path.join(staging, COPY_MARK), stagingMark());
    // npm reads `<prefix>/etc/npmrc` (a registry, a proxy) by its --prefix; keep it on the real one's.
    const npmrc = path.join(prefix, "etc", "npmrc");
    const before = installedNow();
    const npmProblem = runNpm(staging, {
      ...(existsSync(npmrc) ? { npm_config_globalconfig: npmrc } : {}),
      ...env,
    });
    if (npmProblem !== undefined) return refuse(npmProblem, true);
    const staged = npmPackageDir(staging, packageName);
    const stagedBin = path.join(staging, "bin", "omega");
    const { name, version } = manifestOf(staged);
    const binTarget = linkText(stagedBin);
    if (name !== packageName || typeof version !== "string" || binTarget === undefined)
      return refuse(`npm finished, but did not install ${packageName} with an omega command`);
    if (version === installedNow()) return { ok: true, version, replaced: false };
    const oldTarget = linkText(bin);
    if (
      oldTarget === undefined
        ? existsSync(bin)
        : !path.resolve(path.dirname(bin), oldTarget).startsWith(live + path.sep)
    )
      return refuse(`${bin} is not the link npm made for this install`);
    const missing = droppedPackage(linkedCopy(prefix, packageName) ?? live, staged);
    if (missing !== undefined && input.acceptMissing !== true)
      return { ...refuse(`npm left out ${missing}, which the installed copy has`), missing };
    const problem = await stagedCopyProblem(
      staged,
      stagedBin,
      packageName,
      version,
      env,
      seams.publishedSize ?? defaultPublishedSize,
    );
    if (problem !== undefined)
      return { ...refuse(problem.why), ...(problem.broken ? { broken: version } : {}) };
    await syncFiles(staged);
    // The download and the check take a while. A version somebody installed by hand meanwhile is their choice.
    const now = installedNow();
    if (now === version) return { ok: true, version, replaced: false };
    if (now !== before)
      return refuse(
        now !== undefined
          ? `omega ${now} was installed while this ran`
          : `${live} was changed while this ran`,
      );
    const place = input.place?.(staged) ?? "npm";
    if (typeof place !== "string") return refuse(place.refuse);
    if (place === "ready") {
      const copy = keepAsReady(staging, prefix, packageName, version);
      staging = copy.root;
      const failed = startWith(copy, prefix, packageName, (at) => defaultProbeVersion(at, env));
      if (failed !== undefined) {
        // The link was put back; if even that failed, it still needs the new copy.
        keepStaging = linkText(bin)?.includes(path.basename(copy.root)) === true;
        return { ...refuse(failed.why), ...(failed.broken ? { broken: version } : {}) };
      }
      staging = undefined;
      return { ok: true, version, replaced: true, ...(missing === undefined ? {} : { missing }) };
    }
    const previous = path.join(staging, "previous");
    const beside = `${staging}${BESIDE}`;
    const failure = swapIn({
      live,
      bin,
      staged,
      binTarget,
      previous,
      beside,
      version,
      env,
      freeBytes: seams.freeBytes ?? defaultFreeBytes,
    });
    if (failure === undefined)
      return {
        ok: true,
        version,
        replaced: true,
        ...(missing === undefined ? {} : { missing }),
        ...(existsSync(beside) && !removeTree(beside) ? { leftover: beside } : {}),
      };
    keepStaging = failure.keepStaging;
    return refuse(failure.reason);
  } catch (error) {
    return refuse(`the new copy could not be prepared (${codeOf(error)})`);
  } finally {
    if (staging !== undefined && !keepStaging) {
      try {
        removeCopy(staging, packageName);
      } catch {
        // the next update removes it
      }
    }
  }
}
