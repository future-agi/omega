/**
 * `omega update` (U2), the startup notice hook (U1), and install-method awareness (W2-16). The command
 * updates the RUNNING CLI: a source checkout gets fast-forward git pull + rebuild (against the checkout
 * the CLI runs from — never whatever repo the user happens to be standing in); a bundle install
 * self-updates from a self-hosted release server (`omega update --yes`); a Homebrew or global npm install is
 * updated by running that package manager, and a project's own npm copy gets the npm command only
 * (package-manager-update.ts).
 * There is NO default release server: until `OMEGA_RELEASE_BASE_URL` (or `releaseBaseUrl` in
 * `~/.omega/config.json`) names one, the bundle path makes no network request and says so. `--check`
 * reports without mutating and refreshes the per-user cache the startup notice reads
 * (`~/.omega/update-check.json`). Startup shows an INSTANT cached notice and refreshes at most once per
 * 24h in a DETACHED background process (`update --check --background`) so launch never blocks on the
 * network; OMEGA_NO_UPDATE_CHECK turns that refresh off. `omega update rollback` puts back what the last
 * update replaced (bundle-rollback.ts, checkout-rollback.ts).
 */
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { spawn } from "../own-programs.js";
import path from "node:path";
import { hasFlag, writeOut } from "../chat/utils.js";
import type { ChatCommandIo } from "../chat/types.js";
import { behindCount, checkoutAround, decideUpdateAction, gitFetch, gitPullFfOnly, hasUpstream, isGitRepo, rebuildCli, repoToplevel, shortSha } from "./git-update.js";
import { cliVersion } from "../cli-version.js";
import { cachedUpdateNotice, foundFor, installKeyOf, isSkippedVersion, noteNamed, persistUpdateCheckState, readUpdateCheckState, skipVersion, START_LOOK_MS, stateFor, updateCheckDue, wasNamed, type UpdateCheckState } from "./start-notice.js";
import { checkBundleUpdate, performBundleUpdate, type BundleUpdateOutcome, type BundleUpdatePlan, type BundleUpdateSeams } from "./bundle-update.js";
import { isNewerVersion, resolveReleaseSource } from "./release-source.js";
import { readInstallerReleaseSource, withInstallerReleaseSource, type InstallerReleaseSource } from "./installer-release-source.js";
import { currentProcessCommand } from "@omega/studio";
import { parseReleaseIdentity } from "../release-identity.js";
import {
  formatReleaseProofUpdateLine,
  loadReleaseProofPack,
  readReleaseMeta,
  verifyReleaseProofPack,
  type ReleaseMeta
} from "../chat/release-proof.js";
import { previousInstallDir, readInstallIdentity, renderBundleRollback, rollbackBundleInstall } from "./bundle-rollback.js";
import { checkoutHead, recordCheckoutUpdate, renderCheckoutRollback, rollbackCheckout } from "./checkout-rollback.js";
import { otherOwnerOf, ownerInstallCommand, type OtherOwner } from "./other-owner.js";
import { npmPrefixOf, recordRegistryInstall, renderRegistryRollback, rollbackRegistryInstall } from "./registry-rollback.js";

/** How the RUNNING CLI got onto this machine. */
export type InstallMethod =
  /**
   * The self-updating bundle: install.sh's (`<install dir>/node_modules/@omega/cli/omega.mjs`, beside its
   * `.omega-install-owner` receipt) or an unpacked one. It has no npm identity, so nothing derives an npm
   * command from its thin manifest's workspace name (the `@omega/*` names on npm belong to a third party).
   */
  | { readonly kind: "npm-bundle"; readonly version?: string }
  /**
   * The release package npm installed from a registry (its manifest carries the release identity): npm owns its files.
   * `prefix` is the npm prefix of a global install (`<prefix>/lib/node_modules/<package>`); a copy inside a project's
   * node_modules has none. `owner` is set when pnpm, Yarn or bun installed it, and not npm; then there is no `prefix`.
   */
  | { readonly kind: "npm-registry"; readonly packageName: string; readonly version?: string; readonly prefix?: string; readonly owner?: OtherOwner }
  /**
   * Installed by Homebrew into a keg (`<prefix>/Cellar/omega/<version>/`, with Homebrew's install receipt): Homebrew
   * owns its files. `prefix` is the Homebrew prefix whose `bin/brew` manages it.
   */
  | { readonly kind: "homebrew"; readonly formula: string; readonly version?: string; readonly prefix?: string }
  | { readonly kind: "git-checkout"; readonly root: string }
  | { readonly kind: "unknown" };

export interface InstallFacts {
  /** The (realpath-resolved) entry script, e.g. `…/dist/index.js` or `…/omega.mjs`. */
  readonly entryPath?: string;
  /** The package.json found walking up from the entry script, when one exists. */
  readonly nearestPackage?: {
    readonly name?: string;
    readonly version?: string;
    readonly bin?: unknown;
    /** The published name from the manifest's release identity (src/release-identity.ts), when it has one. */
    readonly publishedAs?: string;
  };
  /**
   * True when the package directory holds a valid installer ownership receipt (`.omega-install-owner`
   * beside `node_modules/@omega/cli`, written by `install.sh` or `scripts/install-remote.sh`).
   * An installer-owned bundle self-updates even when the GitHub Releases tarball carries `omegaRelease`.
   */
  readonly ownedByInstaller?: boolean;
  /** Toplevel of the git repo the entry script lives in, when it lives in one. */
  readonly checkoutRoot?: string;
  /** The Homebrew keg the entry lives in, when its receipt is there (package-manager-update.ts homebrewKegOf). */
  readonly homebrewKeg?: HomebrewKeg;
  /** The npm prefix that owns a global registry install (registry-rollback.ts npmPrefixOf); unset for a project's copy. */
  readonly npmGlobalPrefix?: string;
  /** The program that installed a registry copy, when it was not npm (other-owner.ts). */
  readonly otherOwner?: OtherOwner;
}

/**
 * Classify the install from observed facts. Pure. The bundle is unmistakable: its entry is `omega.mjs`
 * and its thin package.json declares `bin.omega = "./omega.mjs"` (the source checkout's is
 * `./dist/index.js`). Which bundle it is follows a positive signal, never the path: an install owned by
 * `install.sh` / `scripts/install-remote.sh` (`.omega-install-owner` receipt) is always a self-updating
 * bundle — even when a GitHub Releases tarball carries a release identity in its manifest. A keg with
 * Homebrew's install receipt is Homebrew's (HOMEBREW_PREFIX alone says nothing: npm's global prefix is often
 * Homebrew's). Otherwise, only the package scripts/release stages for a registry carries a release identity,
 * so only that one is npm's: global when an npm prefix owns it, else a project's. A checkout is anything
 * whose entry lives inside a git repo.
 */
export function classifyInstall(facts: InstallFacts): InstallMethod {
  const entryBase = facts.entryPath === undefined ? undefined : path.basename(facts.entryPath);
  const bin = facts.nearestPackage?.bin;
  const binOmega = bin !== null && typeof bin === "object" ? (bin as Record<string, unknown>)["omega"] : undefined;
  if (entryBase === "omega.mjs" || entryBase === "omega-launch.cjs" || binOmega === "./omega.mjs" || binOmega === "omega.mjs" || binOmega === "./omega-launch.cjs" || binOmega === "omega-launch.cjs" || facts.ownedByInstaller === true) {
    const version = facts.nearestPackage?.version;
    if (facts.ownedByInstaller !== true && facts.homebrewKeg !== undefined) {
      return { kind: "homebrew", formula: HOMEBREW_FORMULA, ...(version !== undefined ? { version } : {}), prefix: facts.homebrewKeg.prefix };
    }
    const publishedAs = facts.nearestPackage?.publishedAs;
    if (publishedAs !== undefined && facts.ownedByInstaller !== true) {
      const prefix = facts.npmGlobalPrefix;
      return { kind: "npm-registry", packageName: publishedAs, ...(version !== undefined ? { version } : {}), ...(facts.otherOwner !== undefined ? { owner: facts.otherOwner } : prefix !== undefined ? { prefix } : {}) };
    }
    return { kind: "npm-bundle", ...(version !== undefined ? { version } : {}) };
  }
  if (facts.checkoutRoot !== undefined) {
    return { kind: "git-checkout", root: facts.checkoutRoot };
  }
  return { kind: "unknown" };
}

/** The file that a command starts: npm's global bins are links into the installed package, and the POSIX installer has a wrapper in `.bin`. */
function startedFile(entryPath: string): string {
  let real = entryPath;
  try {
    real = realpathSync(entryPath);
  } catch { /* keep the raw path */ }
  return resolveInstallerBinEntry(real);
}

/** {@link detectInstallMethod} for an open chat: git is asked without holding the event loop. */
export async function detectInstallMethodBehind(entryPath: string | undefined = process.argv[1]): Promise<InstallMethod> {
  if (entryPath === undefined || entryPath.length === 0) return { kind: "unknown" };
  const checkout = await checkoutAround(path.dirname(startedFile(entryPath)));
  return detectInstallMethod(entryPath, () => checkout);
}

/** Probe the filesystem/git for {@link classifyInstall} facts. Defensive: any failure → "unknown". */
export function detectInstallMethod(
  entryPath: string | undefined = process.argv[1],
  checkoutOf: (dir: string) => string | undefined = (dir) => (isGitRepo(dir) ? repoToplevel(dir) : undefined),
): InstallMethod {
  if (entryPath === undefined || entryPath.length === 0) {
    return { kind: "unknown" };
  }
  const real = startedFile(entryPath);
  const dir = path.dirname(real);
  const foundPackage = readNearestPackageInfo(dir);
  const ownedByInstaller = foundPackage !== undefined && installOwnerVerdict(foundPackage.packageDir).ok;
  const checkoutRoot = checkoutOf(dir);
  const homebrewKeg = homebrewKegOf(real);
  const publishedAs = foundPackage?.manifest.publishedAs;
  const npmGlobalPrefix = foundPackage !== undefined && publishedAs !== undefined ? npmPrefixOf(foundPackage.packageDir, publishedAs) : undefined;
  const otherOwner = foundPackage !== undefined && publishedAs !== undefined ? otherOwnerOf(foundPackage.packageDir, entryPath) : undefined;
  return classifyInstall({
    entryPath: real,
    ...(foundPackage !== undefined ? { nearestPackage: foundPackage.manifest } : {}),
    ...(ownedByInstaller ? { ownedByInstaller: true } : {}),
    ...(checkoutRoot !== undefined ? { checkoutRoot } : {}),
    ...(homebrewKeg !== undefined ? { homebrewKeg } : {}),
    ...(npmGlobalPrefix !== undefined ? { npmGlobalPrefix } : {}),
    ...(otherOwner !== undefined ? { otherOwner } : {})
  });
}

function readNearestPackageInfo(startDir: string): { readonly packageDir: string; readonly manifest: NonNullable<InstallFacts["nearestPackage"]> } | undefined {
  let dir = startDir;
  for (let hop = 0; hop < 4; hop += 1) {
    const candidate = path.join(dir, "package.json");
    if (existsSync(candidate)) {
      try {
        const parsed = JSON.parse(readFileSync(candidate, "utf8")) as Record<string, unknown>;
        const publishedAs = parseReleaseIdentity(parsed)?.name;
        return {
          packageDir: dir,
          manifest: {
            ...(typeof parsed["name"] === "string" ? { name: parsed["name"] } : {}),
            ...(typeof parsed["version"] === "string" ? { version: parsed["version"] } : {}),
            ...(parsed["bin"] !== undefined ? { bin: parsed["bin"] } : {}),
            ...(publishedAs !== undefined ? { publishedAs } : {})
          }
        };
      } catch {
        return undefined;
      }
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      break;
    }
    dir = parent;
  }
  return undefined;
}

function readNearestPackageJson(startDir: string): InstallFacts["nearestPackage"] | undefined {
  return readNearestPackageInfo(startDir)?.manifest;
}

/** The install-matched update instruction. Pure — this exact copy is what the command prints. */
export function updateInstructionFor(method: InstallMethod): string {
  switch (method.kind) {
    case "npm-bundle": {
      const version = method.version !== undefined ? ` ${method.version}` : "";
      // No npm command: this bundle has no npm identity (its thin manifest's workspace name is a
      // third party's on npm). The real route is the self-hosted release server this command talks to.
      return `omega update — installed as a self-updating bundle (omega${version}); it updates from your release server, not from a package registry.\n  update with: \`omega update --yes\` (downloads + verifies the latest release from the release server).\n`;
    }
    case "npm-registry": {
      const version = method.version !== undefined ? ` ${method.version}` : "";
      return method.prefix === undefined
        ? packageManagerAdvice(method)
        : `omega update — installed globally by npm (${method.packageName}${version}); npm manages these files.\n  update with: \`omega update\` (it runs \`npm install -g ${method.packageName}@latest\` for the npm prefix ${method.prefix}).\n`;
    }
    case "homebrew": {
      const version = method.version !== undefined ? ` ${method.version}` : "";
      return method.prefix === undefined
        ? packageManagerAdvice(method)
        : `omega update — installed by Homebrew (${method.formula}${version}); Homebrew manages these files.\n  update with: \`omega update\` (it runs \`brew update\`, then \`brew upgrade ${method.formula}\`).\n`;
    }
    case "git-checkout":
      return `omega update — the running CLI is a source checkout at ${method.root}.\n  update with: \`omega update\` (pulls + rebuilds that checkout) or git -C ${method.root} pull --ff-only, then pnpm --filter @omega/cli build.\n`;
    case "unknown":
      return "omega update — couldn't determine how this CLI was installed. Update it the way it was installed (source checkout: git pull + rebuild · install.sh: `omega update --yes` · a package registry: npm, with the package name it was installed as).\n";
  }
}

/** Test seams for {@link runUpdateCommand}; production uses the real rebuild. */
export interface UpdateCommandSeams {
  /** Rebuild a source checkout's CLI after its commit changed (default: `pnpm --filter @omega/cli build`, git-update.ts). */
  readonly rebuildCli?: (repoRoot: string) => boolean;
  /** A module of the running install (default: omega's own module): a bundle rollback starts only the copy kept beside its package. */
  readonly installAnchor?: string | URL;
  /** The directory of the running registry package (default: found from the running entry script). */
  readonly registryPackageRoot?: string;
  /** Override the bundle install directory (test seam for auto-update / bundle swap). */
  readonly installDir?: string;
  /** Override bundle update seams (fetch, sha256, swap, owner check) in tests. */
  readonly bundleSeams?: BundleUpdateSeams;
  /** Resolves true once the session that started a detached refresh exits. */
  readonly waitForLauncherExit?: () => Promise<boolean>;
  /** Pids of other sessions using a standalone bundle; undefined means the process table was unreadable. */
  readonly otherBundleProcesses?: (installDir: string) => readonly number[] | undefined;
  /** Override latest-version lookup for npm-registry and homebrew in tests. */
  readonly fetchLatestVersion?: PackageManagerSeams["fetchLatestVersion"];
  /** Override the Homebrew and npm runs and probes (package-manager-update.ts) in tests. */
  readonly packageManager?: PackageManagerSeams;
}

/** The npm prefix that owns the running registry install, when it is a global one. */
function registryPrefix(method: Extract<InstallMethod, { kind: "npm-registry" }>, seams: UpdateCommandSeams): string | undefined {
  if (seams.registryPackageRoot === undefined && method.prefix !== undefined) return method.prefix;
  const root = seams.registryPackageRoot ?? packageDirOf(process.argv[1]);
  return root === undefined ? undefined : npmPrefixOf(root, method.packageName);
}

function packageDirOf(entry: string | undefined): string | undefined {
  if (entry === undefined || entry.length === 0) return undefined;
  try {
    let dir = path.dirname(realpathSync(entry));
    for (let hop = 0; hop < 4; hop += 1) {
      if (existsSync(path.join(dir, "package.json"))) return dir;
      dir = path.dirname(dir);
    }
  } catch {
    /* not a readable entry */
  }
  return undefined;
}

export async function runUpdateCommand(
  args: readonly string[],
  io: ChatCommandIo = {},
  /** Test seam; production detects from the running entry script. */
  method: InstallMethod = detectInstallMethod(),
  seams: UpdateCommandSeams = {}
): Promise<number> {
  const env = io.env ?? process.env;
  if (args[0] === "rollback") {
    return runRollbackCommand({ args, io, env, method, seams });
  }
  if (args[0] === DAILY_CHECK_FLAG) {
    const [text, code] = switchDailyCheck(args, env, method.kind === "npm-bundle" ? (seams.installDir ?? bundleInstallDir()) : undefined);
    writeOut(io, text);
    return code;
  }
  if (args[0] === PLAIN_START_FLAG) {
    const isNpm = process.platform === "win32" && method.kind === "npm-registry" && method.prefix !== undefined;
    const [text, code] = switchPlainStart(args, env, isNpm ? npmPackageDir(method.prefix, method.packageName) : undefined);
    writeOut(io, text);
    return code;
  }
  const ALLOWED_UPDATE_FLAGS = new Set(["--check", "--yes", "-y", BACKGROUND_REFRESH_FLAG, AUTO_UPDATE_FLAG]);
  const unknownArg = args.find((arg) => !ALLOWED_UPDATE_FLAGS.has(arg));
  if (unknownArg !== undefined) {
    writeOut(io, `omega update — unknown option: ${unknownArg} (supported: --check, --yes, --daily-check on|off, ${process.platform === "win32" ? "--plain on|off, " : ""}rollback)\n`);
    return 2;
  }
  if (method.kind !== "git-checkout" && !hasFlag(args, BACKGROUND_REFRESH_FLAG) && !hasFlag(args, AUTO_UPDATE_FLAG)) {
    const unknown = unknownAutoUpdateSetting(env, readAutoUpdateConfig(env));
    if (unknown !== undefined) writeOut(io, `omega update — automatic updates are off: ${unknown}.\n`);
  }
  if (method.kind === "npm-registry" || method.kind === "homebrew") {
    const lookup = seams.fetchLatestVersion;
    const pmSeams: PackageManagerSeams = { ...(lookup !== undefined ? { fetchLatestVersion: lookup } : {}), ...seams.packageManager };
    return await runPackageManagerUpdate({ args, io, env, method, seams: pmSeams });
  }
  const checkOnly = hasFlag(args, "--check");
  // INTERNAL: the detached chat-launch refresh (maybeShowUpdateNotice) is spawned with this flag. Nobody
  // reads its exit code, so a server it could not reach is not an error there; a user-invoked check is.
  const background = hasFlag(args, BACKGROUND_REFRESH_FLAG);
  const autoUpdate = hasFlag(args, AUTO_UPDATE_FLAG);

  if (method.kind !== "git-checkout") {
    // npm bundle / unknown: self-update from the owner's self-hosted release URL or GitHub Releases (NOT a registry).
    return await runBundleUpdate({ method, args, io, env, checkOnly, background, autoUpdate, seams });
  }

  const gitCheckOnly = checkOnly || (background && autoUpdate);

  const repoDir = method.root;
  if (!hasUpstream(repoDir)) {
    writeOut(io, "omega update — no upstream branch is set (e.g. `git branch --set-upstream-to=origin/<branch>`).\n");
    // Record the check so the startup refresh keeps its 24h cadence instead of re-spawning every launch.
    persistUpdateCheckState({ lastCheck: Date.now() }, env);
    // With no upstream there is nothing to compare against, so the check (or update) did not run: exit 1,
    // as a failed fetch or an unreachable release server does, except for the detached background refresh,
    // whose exit code nobody reads.
    return background ? 0 : 1;
  }

  writeOut(io, "omega update — checking for updates…\n");
  if (!gitFetch(repoDir)) {
    // A failed fetch means `behind` below is measured against a STALE upstream ref — reporting
    // "already up to date" off it is exactly the lie this command exists to prevent. Say the check
    // itself couldn't complete instead (and don't touch the notice cache with a verdict we don't have).
    writeOut(io, "  ✗ couldn't check for updates — the git fetch failed (offline? no access to the remote?). Re-run when the network is back.\n");
    return 1;
  }
  const action = decideUpdateAction({ isGitRepo: true, hasUpstream: true, behind: behindCount(repoDir) });

  if (action.kind === "up-to-date") {
    persistUpdateCheckState({ lastCheck: Date.now(), behind: 0 }, env);
    writeOut(io, "  ✓ already up to date.\n");
    printReleaseProofVerdict(io);
    return 0;
  }
  if (action.kind !== "behind") {
    return 0;
  }

  persistUpdateCheckState({ lastCheck: Date.now(), behind: action.behind }, env);
  writeOut(io, `  ↑ ${action.behind} commit${action.behind === 1 ? "" : "s"} behind upstream.\n`);
  if (gitCheckOnly) {
    writeOut(io, "  run `omega update` (without --check) to pull + rebuild.\n");
    return 0;
  }

  const before = shortSha(repoDir);
  const from = checkoutHead(repoDir);
  writeOut(io, "  pulling (fast-forward only)…\n");
  if (!gitPullFfOnly(repoDir)) {
    writeOut(io, "  ✗ `git pull --ff-only` failed — likely local changes or a diverged branch. Resolve manually, then re-run.\n");
    return 1;
  }
  const recorded = recordCheckoutUpdate(repoDir, from); // what `omega update rollback` undoes
  writeOut(io, "  rebuilding…\n");
  const built = (seams.rebuildCli ?? rebuildCli)(repoDir);
  persistUpdateCheckState({ lastCheck: Date.now(), behind: 0 }, env);
  const after = shortSha(repoDir);
  writeOut(io, `  ✓ updated ${before} → ${after}${built ? "." : " — rebuild had issues; run `pnpm --filter @omega/cli build`."}\n`);
  if (recorded) {
    writeOut(io, `  \`omega update rollback\` moves it back to ${before}.\n`);
  }
  printReleaseProofVerdict(io);
  return 0;
}

// ── Bundle / unknown self-update (self-hosted URL model) ───────────────────────────────

/** The internal flag the detached chat-launch refresh is spawned with (see {@link maybeShowUpdateNotice}). */
const BACKGROUND_REFRESH_FLAG = "--background";
/** Opt-outable automatic self-update flag (`omega update --auto [--background]`). */
const AUTO_UPDATE_FLAG = "--auto";

/**
 * Printed (with no network request) when a bundle/unknown install has no release server configured.
 * There is deliberately no default server: see DEFAULT_RELEASE_BASE_URL in release-source.ts.
 */
const NO_RELEASE_SERVER_MESSAGE =
  "omega update — no release server is configured, so there is nothing to check (no network request was made).\n" +
  "  if installed from a local checkout with `./install.sh`, update via `git pull && ./install.sh` (or switch to the GitHub Releases installer: `curl -fsSL https://raw.githubusercontent.com/future-agi/omega/main/scripts/install-remote.sh | sh -s -- --github`).\n" +
  "  or set OMEGA_RELEASE_BASE_URL (or \"releaseBaseUrl\" in ~/.omega/config.json) to your release host's base URL, then re-run.\n";

function writeReleaseChannelWarning(io: ChatCommandIo, source: { readonly channel: string; readonly rejectedChannel?: string }): void {
  if (source.rejectedChannel === undefined) return;
  const line = `omega update — invalid release channel ${JSON.stringify(source.rejectedChannel)}; using ${JSON.stringify(source.channel)} instead.\n`;
  if (isChatOutputTty(io)) writeOut(io, line);
  else (io.stderr ?? process.stderr).write(line); // a script's stdout stays as it was
}

/** Was `--yes`/`-y` passed (the confirm gate that lets a bundle update actually download + swap)? */
function confirmedYes(args: readonly string[]): boolean {
  return hasFlag(args, "--yes") || hasFlag(args, "-y");
}

/**
 * The version of the RUNNING install. For an npm-bundle we already classified the thin package.json;
 * for `unknown`, fall back to reading the nearest package.json off the entry script. Undefined only when
 * neither is available (then we can't compare and say so honestly rather than invent a version).
 */
function currentInstalledVersion(method: InstallMethod): string | undefined {
  if (method.kind === "npm-bundle") {
    return method.version;
  }
  const entry = process.argv[1];
  if (entry === undefined || entry.length === 0) {
    return undefined;
  }
  let real = entry;
  try {
    real = realpathSync(entry);
  } catch {
    /* keep the raw path */
  }
  return readNearestPackageJson(path.dirname(real))?.version;
}

/** The install directory to swap: the dir holding the running bundle entry (omega-launch.cjs/omega.mjs). */
function bundleInstallDir(): string | undefined {
  const entry = process.argv[1];
  if (entry === undefined || entry.length === 0) {
    return undefined;
  }
  try {
    return path.dirname(realpathSync(entry));
  } catch {
    return path.dirname(entry);
  }
}

/**
 * `omega update` for a bundle/unknown install. Reads the configured server's `latest.json` over HTTP,
 * compares versions, and — only behind `--yes` and only after the sha256 verifies — downloads + atomically
 * swaps the install. `--check` reports the real remote version and refreshes the per-user cache the startup
 * notice reads. With no release server configured it makes no request and exits 1. A server it cannot
 * reach exits 1 for a user-invoked run and 0 for the detached background refresh. It never crashes a launch.
 */
async function runBundleUpdate(input: {
  readonly method: InstallMethod;
  readonly args: readonly string[];
  readonly io: ChatCommandIo;
  readonly env: NodeJS.ProcessEnv;
  readonly checkOnly: boolean;
  readonly background: boolean;
  readonly autoUpdate: boolean;
  readonly seams: UpdateCommandSeams;
}): Promise<number> {
  const { method, args, io, checkOnly, background, autoUpdate, seams } = input;
  const resolvedInstallDir = seams.installDir ?? bundleInstallDir();
  if (autoUpdate) {
    const offReason = autoUpdateOffReason(input.env, readAutoUpdateConfig(input.env));
    if (offReason !== undefined) {
      if (!background) {
        writeOut(io, `omega update — automatic updates are disabled: ${offReason}.\n`);
      }
      return 0;
    }
    if (method.kind !== "npm-bundle") {
      if (!background) {
        writeOut(io, "omega update — --auto applies only to standalone bundle installs.\n");
      }
      return 0;
    }
  }
  // The environment and ~/.omega/config.json win; otherwise the server the installer recorded beside its
  // install (installer-release-source.ts), read only for an install whose receipt the update accepts.
  const env = withInstallerReleaseSource(input.env, resolvedInstallDir);
  const source = resolveReleaseSource(env);
  if (!background) {
    writeReleaseChannelWarning(io, source);
  }
  if (source.baseUrl.length === 0) {
    if (!background) {
      writeOut(io, NO_RELEASE_SERVER_MESSAGE);
    }
    persistUpdateCheckState({ lastCheck: Date.now() }, env); // cadence honored; no false notice
    return background ? 0 : 1;
  }
  const currentVersion = currentInstalledVersion(method);

  if (currentVersion === undefined) {
    // Can't determine what we're running → can't compare. Stay honest; still point at the install route.
    if (!background) {
      writeOut(io, updateInstructionFor(method));
      writeOut(io, `  release source: ${source.baseUrl} (channel ${source.channel}). set OMEGA_RELEASE_BASE_URL or ~/.omega/config.json to change it.\n`);
    }
    persistUpdateCheckState({ lastCheck: Date.now() }, env);
    if (!background) {
      printReleaseProofVerdict(io);
    }
    return 0;
  }

  // A copy that only its installer gave a server is asked for, and nothing more (daily-check.ts).
  if (background && !autoUpdate && resolveReleaseSource(input.env).baseUrl.length === 0) {
    await runDailyCheck({ currentVersion, env, ...(seams.bundleSeams !== undefined ? { seams: seams.bundleSeams } : {}) });
    return 0;
  }

  // Automatic background self-update: runs for explicit `--auto` (when not opted out) AND for owned
  // standalone bundles during the detached `--check --background` launch refresh (unless opted out via
  // OMEGA_NO_AUTO_UPDATE=1 / OMEGA_AUTO_UPDATE=0 / OMEGA_NO_UPDATE_CHECK=1 / config autoUpdate:false).
  const autoOnBackgroundCheck =
    checkOnly &&
    background &&
    method.kind === "npm-bundle" &&
    !isAutoUpdateDisabled(env, readAutoUpdateConfig(env)) &&
    resolvedInstallDir !== undefined &&
    (seams.bundleSeams?.checkInstallOwner ?? installOwnerVerdict)(resolvedInstallDir).ok;
  if (autoUpdate || autoOnBackgroundCheck) {
    return await runAutoBundleUpdate({
      currentVersion,
      installDir: resolvedInstallDir,
      env,
      io,
      background,
      ...(seams.bundleSeams !== undefined ? { bundleSeams: seams.bundleSeams } : {}),
      ...(seams.waitForLauncherExit !== undefined ? { waitForLauncherExit: seams.waitForLauncherExit } : {}),
      ...(seams.otherBundleProcesses !== undefined ? { otherBundleProcesses: seams.otherBundleProcesses } : {})
    });
  }

  // --check (and the detached refresh when auto-update is opted out): read-only probe, persist cache, never swaps.
  if (checkOnly || !confirmedYes(args)) {
    const result = await checkBundleUpdate({
      currentVersion,
      env,
      ...(seams.bundleSeams !== undefined ? { seams: seams.bundleSeams } : {})
    });
    if (result.kind === "error") {
      if (!background) {
        const what = result.refused === true ? "refused the release at" : "couldn't reach the release server at";
        writeOut(io, `omega update — ${what} ${maskEchoedSpan(result.manifestUrl)}: ${maskEchoedSpan(result.reason)}\n`);
      }
      persistUpdateCheckState({ lastCheck: Date.now() }, env); // cadence honored; no false notice
      // The check itself did not complete: say so in the exit code (as the git path does on a failed
      // fetch), except for the detached refresh, whose exit code nobody reads.
      return background ? 0 : 1;
    }
    const updateAvailable = result.plan.kind === "update-available";
    persistUpdateCheckState(
      { lastCheck: Date.now(), latestVersion: result.remoteVersion, updateAvailable } satisfies UpdateCheckState,
      env
    );
    if (!background) {
      writeOut(io, renderBundleCheckLine(result.plan, result.remoteVersion, currentVersion, source.baseUrl));
      if (result.signer !== undefined) writeOut(io, `  ${signedLine(result.signer)}\n`);
      writeOut(io, dailyCheckOffer(input.env, resolvedInstallDir));
      printReleaseProofVerdict(io);
    }
    return result.plan.kind === "node-too-old" ? (background ? 0 : 1) : 0;
  }

  // `omega update --yes`: do the real download + verify + atomic swap.
  const installDir = resolvedInstallDir;
  if (installDir === undefined) {
    writeOut(io, "omega update — couldn't locate the running install directory to swap. Reinstall via the installer instead.\n");
    return 1;
  }
  writeOut(io, `omega update — checking ${source.baseUrl} (channel ${source.channel})…\n`);
  const outcome = await performBundleUpdate({
    currentVersion,
    installDir,
    confirmed: true,
    onDownload: downloadLines((line) => writeOut(io, line)),
    env,
    ...(seams.bundleSeams !== undefined ? { seams: seams.bundleSeams } : {})
  });
  persistUpdateCheckState({ lastCheck: Date.now(), ...cacheFromOutcome(outcome) }, env);
  const [line, code] = renderBundleOutcome(outcome);
  writeOut(io, line);
  if (outcome.kind === "swapped") {
    if (outcome.signer !== undefined) writeOut(io, `  ${signedLine(outcome.signer)}\n`);
    writeOut(io, renderKeptLine(outcome, previousInstallDir(installDir)));
    printReleaseProofVerdict(io);
  }
  if (code === 0) writeOut(io, dailyCheckOffer(input.env, installDir));
  return code;
}

/**
 * After a swap: where the replaced release is kept for `omega update rollback`, or, when it is not there
 * (the swap helper could not keep it), that rollback has nothing to put back, with the helper's reason.
 */
function renderKeptLine(outcome: Extract<BundleUpdateOutcome, { kind: "swapped" }>, keptDir: string): string {
  if (readInstallIdentity(keptDir)?.version === outcome.fromVersion) {
    return `  kept omega ${outcome.fromVersion} at ${keptDir}; \`omega update rollback\` puts it back.\n`;
  }
  const reasons = (outcome.warnings ?? []).map((warning) => `    ${warning}\n`).join("");
  return `  ! omega ${outcome.fromVersion} could not be kept at ${keptDir}, so \`omega update rollback\` has nothing to put back.\n${reasons}`;
}

/**
 * The one-line `--check` status for a bundle install, from the version/Node plan. Pure so the exact copy
 * is testable. `remoteVersion` is the manifest's version (uniform across plan kinds).
 */
export function renderBundleCheckLine(plan: BundleUpdatePlan, remoteVersion: string, currentVersion: string, baseUrl: string): string {
  switch (plan.kind) {
    case "up-to-date":
      return `omega update — ✓ already up to date (omega ${currentVersion}). release source: ${baseUrl}\n`;
    case "node-too-old":
      return `omega update — ↑ omega ${remoteVersion} is available but needs Node >= ${plan.requiredNode} (you have ${plan.haveNode}). Update Node, then re-run \`omega update --yes\`.\n`;
    case "update-available":
      return (
        `omega update — ↑ omega ${remoteVersion} is available (you have ${currentVersion}).\n` +
        "  run `omega update --yes` to download + install (verified by sha256).\n"
      );
  }
}

/** The terminal message + exit code for a download/verify/swap outcome. Pure. */
export function renderBundleOutcome(outcome: BundleUpdateOutcome): readonly [string, number] {
  switch (outcome.kind) {
    case "up-to-date":
      return [`  ✓ already up to date (omega ${outcome.currentVersion}).\n`, 0];
    case "node-too-old":
      return [
        `  ↑ omega ${outcome.remoteVersion} needs Node >= ${outcome.requiredNode} (you have ${outcome.haveNode}). Update Node, then re-run.\n`,
        1
      ];
    case "needs-confirm":
      return [`  ↑ omega ${outcome.manifest.version} available — re-run with --yes to install.\n`, 0];
    case "sha-mismatch":
      return [
        `  ✗ refused to install: the download's sha256 (${outcome.actual.slice(0, 12)}…) does not match the published digest (${outcome.expected.slice(0, 12)}…). Nothing was changed.\n`,
        1
      ];
    case "error":
      return [`  ✗ update failed: ${outcome.reason}\n`, 1];
    case "swapped":
      return [`  ✓ updated omega ${outcome.fromVersion} → ${outcome.toVersion}.\n`, 0];
  }
}

/** Derive the notice-cache fields (latestVersion/updateAvailable) from a swap outcome. Pure. */
export function cacheFromOutcome(outcome: BundleUpdateOutcome): Pick<UpdateCheckState, "latestVersion" | "updateAvailable"> {
  switch (outcome.kind) {
    case "up-to-date":
      return { latestVersion: outcome.remoteVersion, updateAvailable: false };
    case "node-too-old":
      return { latestVersion: outcome.remoteVersion, updateAvailable: true };
    case "needs-confirm":
      return { latestVersion: outcome.manifest.version, updateAvailable: true };
    case "swapped":
      return { latestVersion: outcome.toVersion, updateAvailable: false };
    default:
      return {};
  }
}

/**
 * Load + offline-verify the release proof pack the RUNNING install ships and print a one-line verdict
 * (silent when no pack ships). Verifying the shipped pack must never break the update command, so any
 * failure is swallowed.
 */
function printReleaseProofVerdict(io: ChatCommandIo): void {
  try {
    const loaded = loadReleaseProofPack();
    const line = formatReleaseProofUpdateLine(loaded !== undefined ? verifyReleaseProofPack(loaded.bundle) : undefined);
    if (line !== undefined) {
      writeOut(io, `${line}\n`);
    }
  } catch {
    /* the shipped-pack check is best-effort */
  }
}

// ── Rollback (one step back to what the last update replaced) ─────────────────────────────

/**
 * What `omega update rollback` does, decided from the install method. install.sh's bundle and a source
 * checkout undo the last update themselves (bundle-rollback.ts, checkout-rollback.ts). npm owns a registry
 * install's files, so for it the command names the npm command, with the prior version only when the
 * shipped release proof pack records one: it never guesses a version.
 */
export type RollbackPlan =
  | { readonly kind: "npm-command"; readonly packageName: string; readonly priorVersion: string }
  | { readonly kind: "unknown-prior"; readonly method: "npm-registry"; readonly packageName: string }
  /**
   * install.sh's bundle: swap back the copy `omega update --yes` kept, never an npm command (it has no npm
   * identity). `installer` is the release server the release installer recorded beside the install, when it made it.
   */
  | { readonly kind: "kept-install"; readonly installer?: InstallerReleaseSource }
  /** A source checkout: move its branch back to the commit the last `omega update` pulled from. */
  | { readonly kind: "checkout-record"; readonly root: string }
  | { readonly kind: "homebrew-command"; readonly formula: string }
  | { readonly kind: "unsupported" };

/** Decide the rollback route. Pure. */
export function decideRollback(method: InstallMethod, meta: ReleaseMeta | undefined, installer?: InstallerReleaseSource): RollbackPlan {
  if (method.kind === "npm-registry") {
    const prior = meta?.priorVersion?.trim();
    return prior !== undefined && prior.length > 0
      ? { kind: "npm-command", packageName: method.packageName, priorVersion: prior }
      : { kind: "unknown-prior", method: "npm-registry", packageName: method.packageName };
  }
  if (method.kind === "npm-bundle") {
    return installer === undefined ? { kind: "kept-install" } : { kind: "kept-install", installer };
  }
  if (method.kind === "homebrew") {
    return { kind: "homebrew-command", formula: method.formula };
  }
  if (method.kind === "git-checkout") {
    return { kind: "checkout-record", root: method.root };
  }
  return { kind: "unsupported" };
}

/**
 * The exact copy `omega update rollback` prints for a plan. Pure. For the two routes that roll back by
 * themselves it is the line printed after "nothing to roll back to": how to get another version by hand.
 */
export function formatRollbackInstruction(plan: RollbackPlan): string {
  switch (plan.kind) {
    case "npm-command":
      return `omega rollback — roll back to the prior release ${plan.priorVersion}.\n  run: npm i -g ${plan.packageName}@${plan.priorVersion}\n`;
    case "unknown-prior":
      // Name only the package this CLI was installed as: the @omega/* names on the public registry
      // belong to a third party, so a hard-coded name here would send the reader to a stranger's package.
      return `omega rollback — the shipped release proof pack records no prior version, so there's nothing to roll back to automatically. Install a specific version explicitly (npm i -g ${plan.packageName}@<version>).\n`;
    case "kept-install":
      return plan.installer !== undefined
        ? `  To install a specific version, run \`${installerCommand(plan.installer, "<version>")}\`.\n`
        : "  To install a specific version, check out that release in the Omega checkout you installed from and run `sh install.sh` again.\n";
    case "homebrew-command":
      return `omega rollback — Homebrew manages these files. Reinstall or pin a prior version with Homebrew (e.g. \`brew reinstall ${plan.formula}\`).\n`;
    case "checkout-record":
      return `  To go back to an earlier commit, check it out and rebuild: git -C ${plan.root} checkout <commit>, then pnpm install && pnpm build.\n`;
    case "unsupported":
      return "omega rollback — couldn't determine how this CLI was installed, so automatic rollback isn't available. Reinstall the prior version the way you installed it.\n";
  }
}

/** The release installer's command for one version, from the server (and channel) it recorded. */
function installerCommand(source: InstallerReleaseSource, version: string): string {
  if (source.channel === "github") {
    return `curl -fsSL https://raw.githubusercontent.com/future-agi/omega/main/scripts/install-remote.sh | sh -s -- --github --version ${version}`;
  }
  const channel = source.channel === "stable" ? "" : ` --channel ${source.channel}`;
  return `curl -fsSL ${source.baseUrl}/install.sh | sh -s -- --version ${version}${channel}`;
}

/**
 * `omega update rollback`. A source checkout moves its branch back and rebuilds; install.sh's bundle swaps the
 * kept copy back in; either way the startup-notice cache is rewritten to what is true afterwards. A registry
 * install, or one omega cannot classify, gets the instruction only.
 */
async function runRollbackCommand(input: {
  readonly args: readonly string[];
  readonly io: ChatCommandIo;
  readonly env: NodeJS.ProcessEnv;
  readonly method: InstallMethod;
  readonly seams: UpdateCommandSeams;
}): Promise<number> {
  const { io, env, method, seams } = input;
  if (method.kind === "npm-registry" && method.owner !== undefined) {
    writeOut(io, `omega update rollback — installed by ${method.owner.manager}, so omega changes nothing itself. To go back, install the version you want: ${ownerInstallCommand(method.owner, method.packageName, "<version>")}\n`);
    return confirmedYes(input.args) ? 1 : 0;
  }
  const installDir = method.kind === "npm-bundle" ? (seams.installDir ?? bundleInstallDir()) : undefined;
  const loaded = method.kind === "npm-registry" ? loadReleaseProofPack() : undefined;
  const meta = loaded !== undefined ? readReleaseMeta(loaded.bundle) : undefined;
  const plan = decideRollback(method, meta, installDir === undefined ? undefined : readInstallerReleaseSource(installDir));

  if (plan.kind === "checkout-record") {
    const outcome = rollbackCheckout(plan.root, seams.rebuildCli ?? rebuildCli);
    if (outcome.kind === "rolled-back") {
      persistUpdateCheckState({ lastCheck: Date.now(), behind: behindCount(plan.root) }, env);
    }
    const [text, code] = renderCheckoutRollback(outcome, formatRollbackInstruction(plan));
    writeOut(io, text);
    return code;
  }
  if (plan.kind === "kept-install") {
    if (installDir === undefined) {
      writeOut(io, "omega update rollback — couldn't locate the running install directory, so there is nothing to roll back.\n");
      return 1;
    }
    const outcome = rollbackBundleInstall(installDir, seams.installAnchor === undefined ? {} : { anchor: seams.installAnchor });
    if (outcome.kind === "rolled-back") {
      // Rolled back from a newer release: keep showing the notice, but skip that version, so
      // automatic background updates do not silently reinstall the version the user just reverted.
      const older = isNewerVersion(outcome.toVersion, outcome.fromVersion);
      if (older) skipVersion(outcome.fromVersion, env);
      persistUpdateCheckState(older ? { lastCheck: Date.now(), latestVersion: outcome.fromVersion, updateAvailable: true } : {}, env);
    }
    const [text, code] = renderBundleRollback(outcome, formatRollbackInstruction(plan));
    writeOut(io, text);
    return code;
  }
  const prefix = method.kind === "npm-registry" ? registryPrefix(method, seams) : undefined;
  if (method.kind === "npm-registry" && prefix !== undefined) {
    const yes = confirmedYes(input.args);
    const pmSeams = seams.packageManager ?? {};
    const windows = openWindowsPlace({ ...method, prefix }, pmSeams, env);
    // Written first, so a background update in this moment, or a stop half way, does not bring the version back.
    const unskip = yes && method.version !== undefined ? skipVersion(method.version, env) : undefined;
    const outcome = await rollbackRegistryInstall({
      env, packageName: method.packageName, runningVersion: method.version, prefix, yes, seams: pmSeams, place: windows.place,
      useKept: (copy) => useKeptCopy(copy, prefix, method.packageName, env, true)
    });
    if (outcome.kind !== "rolled-back") unskip?.();
    // Again: a second rollback typed in the same moment found the skip there and took it back when it was refused.
    else if (method.version !== undefined) skipVersion(method.version, env);
    if (outcome.kind !== "nothing-recorded" || plan.kind !== "npm-command") {
      const [text, code] = renderRegistryRollback(outcome, method.packageName);
      writeOut(io, text);
      if (outcome.kind === "rolled-back") writeOut(io, windows.note());
      const newest = readUpdateCheckState(env)?.skippedVersion;
      if (outcome.kind === "rolled-back" && newest !== undefined) {
        persistUpdateCheckState({ lastCheck: Date.now(), latestVersion: newest, updateAvailable: true, installedBy: "npm" }, env);
      }
      return code;
    }
  }
  writeOut(io, formatRollbackInstruction(plan));
  if (plan.kind === "npm-command" && confirmedYes(input.args)) {
    // --yes asked for a rollback and none ran: `omega update` recorded nothing for this install.
    writeOut(io, "  nothing was run: `omega update` has not recorded an earlier version for this install.\n");
    return 1;
  }
  return plan.kind === "npm-command" ? 0 : 1;
}

/**
 * Startup hook: print the instant cached update notice (no network, per-user cache), and if a refresh is
 * due (at each start for a Homebrew or npm install, once in 24 hours for the others), kick off a DETACHED `omega update --check --background` so the cache is fresh next
 * launch — never blocking this one. A source checkout's refresh runs `git fetch` against that checkout's
 * own remote; a bundle/unknown install refreshes only when a release server is configured (there is no
 * default), and otherwise nothing is spawned; a Homebrew or npm install refreshes only for a person at a
 * terminal outside CI, because for a global npm install the refresh may update it. Opt out with
 * OMEGA_NO_UPDATE_CHECK (any non-empty value).
 */
export function maybeShowUpdateNotice(
  io: ChatCommandIo,
  cwd: string,
  env: NodeJS.ProcessEnv,
  /** Test seams; production spawns the real detached child and detects the running install. */
  seams: {
    readonly spawn?: (command: string, args: readonly string[], options: { readonly cwd: string; readonly env: NodeJS.ProcessEnv }) => { unref(): void; on?(event: "error", listener: () => void): unknown };
    readonly detectMethod?: () => InstallMethod;
    /** A person at a terminal (default: stdin and stdout are TTYs). Homebrew and npm installs refresh only then. */
    readonly interactive?: boolean;
    /** The version that runs. */
    readonly running?: string;
    /** Start the check this much later: the full screen is still being built then, and a second program would slow it. */
    readonly laterMs?: number;
  } = {}
): string | undefined {
  if ((env.OMEGA_NO_UPDATE_CHECK ?? "").length > 0) {
    return undefined;
  }
  const found = readUpdateCheckState(env);
  const key = cachedUpdateNotice(found) === undefined ? undefined : installKey(seams.detectMethod ?? (() => detectInstallMethod()));
  const state = foundFor(seams.running ?? cliVersion(), stateFor(found, key));
  const isNews = state?.updateAvailable === true && !alreadyInstalled(state);
  // What a script writes into a file nobody has read: it stays as it was, and the person still hears of the version.
  const isRead = seams.interactive ?? process.stdout.isTTY === true;
  const isKnown = (state?.updateAvailable === true && !isNews) || (isRead && wasNamed(state));
  const notice = isKnown ? undefined : cachedUpdateNotice(state);
  if (notice !== undefined) {
    writeOut(io, `${notice}\n`);
    if (isNews && isRead) noteNamed(state, env);
    if (state?.sessionsUnclear === "new" || (state?.installedBy !== undefined && state.autoUpdatedTo !== undefined)) {
      // What a package manager's background update did, or why any did nothing, is announced once, on the next launch.
      const { autoUpdatedFrom: _from, autoUpdatedTo: _to, ...rest } = state;
      persistUpdateCheckState({ ...rest, ...(state.sessionsUnclear === undefined ? {} : { sessionsUnclear: "told" }) }, env);
    }
  }
  if (seams.laterMs === undefined) startUpdateCheck(cwd, env, seams);
  else setTimeout(() => startUpdateCheck(cwd, env, seams), seams.laterMs).unref();
  return isNews ? state.latestVersion : undefined;
}

/**
 * Usage data is off, so Omega does not look for a new version (auto-update.ts, looksAreOff). An npm or Homebrew install
 * says so once, with the way to change it: it could stay on an old version without a word.
 */
export function sayLooksAreOff(
  io: ChatCommandIo,
  env: NodeJS.ProcessEnv,
  seams: { readonly detectMethod?: () => InstallMethod; readonly interactive?: boolean } = {}
): void {
  const state = readUpdateCheckState(env);
  const interactive = seams.interactive ?? (process.stdin.isTTY === true && process.stdout.isTTY === true);
  if (state?.looksOffTold === true || !interactive || isCiEnvironment(env)) return;
  if (isAutoUpdateDisabled(env, readAutoUpdateConfig(env)) || !ownedByPackageManager(seams.detectMethod ?? (() => detectInstallMethod()))) return;
  // One that cannot be written down would be said at every start.
  if (!persistUpdateCheckState({ ...state, looksOffTold: true }, env)) return;
  const file = (env["OMEGA_HOME"] ?? "").trim() === "" ? "~/.omega/config.json" : releaseConfigPath(env);
  writeOut(io, `Omega does not look for new versions, because usage data is off ("telemetry": false). To let it: set "autoUpdate": true in ${file}.\n`);
}

/** Is this install.sh copy at the version the last check found? The installer, run again by hand, writes no check. */
function alreadyInstalled(state: UpdateCheckState | undefined): boolean {
  const dir = state?.updateAvailable === true && state.installedBy === undefined ? bundleInstallDir() : undefined;
  if (dir === undefined || !installOwnerVerdict(dir).ok) return false;
  const version = readNearestPackageJson(dir)?.version;
  return version !== undefined && state?.latestVersion !== undefined && !isNewerVersion(version, state.latestVersion);
}

/**
 * Whether a chat that stays open has the check run again. Not for a copy that updates itself: that updater looks
 * only after its window is closed, and a second one would stop it.
 */
export function openChatChecks(method: InstallMethod, env: NodeJS.ProcessEnv): boolean {
  if (method.kind !== "npm-bundle") return method.kind === "npm-registry" || method.kind === "homebrew";
  const dir = bundleInstallDir();
  return dir !== undefined && dailyCheckRuns(env, dir, true);
}

/** Starts the check in the background when it is due: at a launch, and from a chat that stays open. */
export function startUpdateCheck(cwd: string, env: NodeJS.ProcessEnv, seams: NonNullable<Parameters<typeof maybeShowUpdateNotice>[3]> = {}): void {
  const found = readUpdateCheckState(env);
  const now = Date.now();
  const entry = process.argv[1];
  let detected: InstallMethod | undefined;
  const detectMethod = (): InstallMethod => (detected ??= (seams.detectMethod ?? (() => detectInstallMethod(entry)))());
  const key = found?.lookedFor === undefined && !updateCheckDue(found, now, START_LOOK_MS) ? undefined : installKey(detectMethod);
  const state = stateFor(found, key);
  if (updateCheckDue(state, now, START_LOOK_MS)) {
    // A checkout's own remote, or the server that a person or an installer named, is asked once a day.
    if (!updateCheckDue(state, now) && !ownedByPackageManager(detectMethod)) return;
    if (entry !== undefined && entry.length > 0) {
      const interactive = seams.interactive ?? (process.stdin.isTTY === true && process.stdout.isTTY === true);
      const childCommand = selectBackgroundUpdateArgs(env, detectMethod, interactive);
      if (childCommand !== undefined) {
        try {
          const spawnChild =
            seams.spawn ??
            ((command: string, childArgs: readonly string[], options: { readonly cwd: string; readonly env: NodeJS.ProcessEnv }) =>
              spawn(command, [...childArgs], { cwd: options.cwd, detached: true, stdio: "ignore", env: options.env, windowsHide: true }));
          // This same program again (module-scope.ts), never a script found anywhere else.
          const again = currentProcessCommand(childCommand);
          const isOwned = ownedByPackageManager(detectMethod);
          // Windows that open together ask once: the first one takes this look before npm has answered.
          if (isOwned) persistUpdateCheckState({ ...state, lastCheck: now, ...(key === undefined ? {} : { lookedFor: key }) }, env);
          const child = spawnChild(again.command, again.args, isOwned ? ownFolder(env) : { cwd, env });
          // In a chat that is open for days, its folder or this Node can be gone. That is told later, as an event.
          child.on?.("error", () => undefined);
          child.unref();
        } catch {
          /* background refresh is best-effort */
        }
      }
    }
  }
}

/**
 * Omega's own folder for a process that can wait for hours. In the folder of the chat it would keep that folder from
 * being renamed or deleted on Windows, and a disk from being taken out, long after the chat is closed.
 */
function ownFolder(env: NodeJS.ProcessEnv): { readonly cwd: string; readonly env: NodeJS.ProcessEnv } {
  const home = path.resolve(connectHomeDir(env));
  const named = env["OMEGA_HOME"]?.trim(); // a relative one still means the same folder there
  return {
    cwd: existsSync(home) ? home : homedir(),
    env: named === undefined || named === "" ? env : { ...env, OMEGA_HOME: path.resolve(named) }
  };
}

/**
 * Decide which detached background update command to spawn on `omega chat` launch, or undefined when
 * nothing should be spawned. A bundle install contacts the host its installer recorded only when the daily check
 * is on for it (daily-check.ts), or when the user explicitly opted into automatic updates (`OMEGA_AUTO_UPDATE=1` /
 * `config.json` `autoUpdate: true`). With the check off, a configured release server is not asked either.
 */
function selectBackgroundUpdateArgs(env: NodeJS.ProcessEnv, detectMethod: () => InstallMethod, interactive: boolean): readonly string[] | undefined {
  if (ownedByPackageManager(detectMethod)) {
    // The refresh may update a global npm install by itself (package-manager-update.ts): only for a person at a
    // terminal, never in CI or a script, and it never reaches the network under OMEGA_OFFLINE.
    return interactive && !isCiEnvironment(env) && !isOfflineMode(env) ? ["update", "--check", BACKGROUND_REFRESH_FLAG] : undefined;
  }
  try {
    const checkArgs = ["update", "--check", BACKGROUND_REFRESH_FLAG];
    const auto = isAutoUpdateExplicitlyEnabled(env, readAutoUpdateConfig(env));
    const installDir = detectMethod().kind === "npm-bundle" ? bundleInstallDir() : undefined;
    if (!bundleRefreshWithoutServer(env, detectMethod)) {
      return !auto && installDir !== undefined && dailyCheckOf(installDir) === "off" ? undefined : checkArgs;
    }
    if (installDir === undefined || readInstallerReleaseSource(installDir) === undefined) {
      return undefined;
    }
    if (auto) return ["update", AUTO_UPDATE_FLAG, BACKGROUND_REFRESH_FLAG];
    return dailyCheckRuns(env, installDir, interactive) ? checkArgs : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Execute an atomic, SHA-256-verified self-update for an owned standalone bundle install under a
 * non-blocking lock. Keeps the replaced release at `.cli.previous` so `omega update rollback` always
 * reverts in one command. In background mode every failure is silent and exits 0.
 */
async function runAutoBundleUpdate(input: {
  readonly currentVersion: string;
  readonly installDir: string | undefined;
  readonly env: NodeJS.ProcessEnv;
  readonly io: ChatCommandIo;
  readonly background: boolean;
  readonly bundleSeams?: BundleUpdateSeams;
  readonly waitForLauncherExit?: () => Promise<boolean>;
  readonly otherBundleProcesses?: (installDir: string) => readonly number[] | undefined;
}): Promise<number> {
  const { currentVersion, installDir, env, io, background, bundleSeams, waitForLauncherExit, otherBundleProcesses } = input;
  if (installDir === undefined) {
    if (!background) {
      writeOut(io, "omega update — couldn't locate the running install directory to swap. Reinstall via the installer instead.\n");
    }
    return background ? 0 : 1;
  }
  if (background && !(await (waitForLauncherExit ?? (() => defaultWaitForLauncherExit(installDir)))())) {
    return 0;
  }
  const bundleProcesses = otherBundleProcesses ?? defaultOtherBundleProcesses;
  const anotherBundleSessionIsRunning = async (): Promise<boolean> => {
    const others = bundleProcesses(installDir);
    if (others !== undefined) return others.length > 0;
    const found = await checkBundleUpdate({ currentVersion, env, ...(bundleSeams !== undefined ? { seams: bundleSeams } : {}) });
    keepUnclearBundle(env, installDir, currentVersion, found.kind === "error" ? undefined : found.remoteVersion);
    return true;
  };
  if (background && (await anotherBundleSessionIsRunning())) {
    return 0;
  }
  const locked = await withAutoUpdateLock(env, async () => {
    // The launching session can exit while the lock is acquired. Re-check so a second chat cannot be swapped
    // underneath after the first process-table read.
    if (background && (await anotherBundleSessionIsRunning())) return undefined;
    let opened = false; // a chat may open during the download
    const mayReplace = async (): Promise<boolean> => !(opened = background && (await anotherBundleSessionIsRunning()));
    const result = await performBundleUpdate({
      currentVersion,
      installDir,
      confirmed: true,
      mayReplace,
      // Another start takes the update over when this one has not ended after ten minutes.
      downloadLimitMs: AUTO_DOWNLOAD_LIMIT_MS,
      ...(background ? {} : { onDownload: downloadLines((line) => writeOut(io, line)) }),
      isSkipped: (version) => isSkippedVersion(readUpdateCheckState(env), version),
      env,
      ...(bundleSeams !== undefined ? { seams: bundleSeams } : {})
    });
    return opened ? undefined : result; // nothing is recorded, so the next launch tries again
  });
  if (!locked.acquired || locked.value === undefined) {
    return 0;
  }
  const outcome = locked.value;
  if (outcome.kind === "swapped") {
    persistUpdateCheckState(
      {
        lastCheck: Date.now(),
        latestVersion: outcome.toVersion,
        updateAvailable: false,
        autoUpdatedFrom: outcome.fromVersion,
        autoUpdatedTo: outcome.toVersion
      },
      env
    );
    if (!background) {
      const [line] = renderBundleOutcome(outcome);
      writeOut(io, line);
      writeOut(io, renderKeptLine(outcome, previousInstallDir(installDir)));
      printReleaseProofVerdict(io);
    }
    return 0;
  }
  persistUpdateCheckState(
    {
      lastCheck: Date.now(),
      ...cacheFromOutcome(outcome)
    },
    env
  );
  if (!background) {
    const [line, code] = renderBundleOutcome(outcome);
    writeOut(io, line);
    return code;
  }
  return 0;
}

/**
 * True when the refresh would be a bundle/unknown check with no release server configured — a child that
 * could only report "no release server is configured", so it is not spawned. The install is probed only
 * when no server is configured (a source checkout still refreshes via its own git remote).
 */
function installKey(detectMethod: () => InstallMethod): string | undefined {
  try {
    const method = detectMethod();
    return method.kind === "npm-registry" || method.kind === "homebrew" ? installKeyOf(method) : undefined;
  } catch {
    return undefined;
  }
}

function ownedByPackageManager(detectMethod: () => InstallMethod): boolean {
  try {
    const kind = detectMethod().kind;
    return kind === "npm-registry" || kind === "homebrew";
  } catch {
    return false;
  }
}

function bundleRefreshWithoutServer(env: NodeJS.ProcessEnv, detectMethod: () => InstallMethod): boolean {
  try {
    const kind = detectMethod().kind;
    if (resolveReleaseSource(env).baseUrl.length > 0) {
      return false;
    }
    return kind !== "git-checkout";
  } catch {
    return false; // fail-soft: never let the probe break chat startup
  }
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { homedir } from "node:os";
import { connectHomeDir } from "../connect/store.js";
import { maskEchoedSpan } from "../environment-variable-name.js";
import { installOwnerVerdict } from "./install-owner.js";
import { signedLine } from "./release-signature.js";
import { AUTO_DOWNLOAD_LIMIT_MS, downloadLines } from "./slow-download.js";
import { releaseConfigPath } from "./release-source.js";
import { autoUpdateOffReason, isAutoUpdateDisabled, isAutoUpdateExplicitlyEnabled, isOfflineMode, readAutoUpdateConfig, unknownAutoUpdateSetting, withAutoUpdateLock } from "./auto-update.js";
import { DAILY_CHECK_FLAG, dailyCheckOf, dailyCheckOffer, dailyCheckRuns, runDailyCheck, switchDailyCheck } from "./daily-check.js";
import { npmPackageDir } from "./ready-copy.js";
import { PLAIN_START_FLAG, switchPlainStart } from "./use-file.js";

import { HOMEBREW_FORMULA, homebrewTapFormulaUrl, parseHomebrewFormulaVersion } from "./homebrew-formula.js";
import {
  homebrewKegOf,
  keepUnclearBundle,
  otherBundleProcesses as defaultOtherBundleProcesses,
  openWindowsPlace,
  packageManagerAdvice,
  runPackageManagerUpdate,
  useKeptCopy,
  waitForLauncherExit as defaultWaitForLauncherExit,
  type HomebrewKeg,
  type PackageManagerSeams
} from "./package-manager-update.js";
import { isCiEnvironment } from "../telemetry/config.js";
import { isChatOutputTty } from "../chat/terminal-io.js";
export { homebrewTapFormulaUrl, parseHomebrewFormulaVersion };

/**
 * Map a POSIX wrapper script at `<install>/node_modules/.bin/omega` back to its sibling
 * `omega-launch.cjs` so `detectInstallMethod(binPath)` classifies it identically to the entry.
 */
function resolveInstallerBinEntry(real: string): string {
  const binDir = path.dirname(real);
  const nodeModules = path.dirname(binDir);
  if (path.basename(binDir) !== ".bin" || path.basename(nodeModules) !== "node_modules") {
    return real;
  }
  for (const pkgPath of [path.join(nodeModules, "@omega", "cli"), path.join(nodeModules, "@future-agi", "omega")]) {
    const candidate = path.join(pkgPath, "omega-launch.cjs");
    if (existsSync(candidate) && existsSync(path.join(pkgPath, "package.json"))) {
      return candidate;
    }
  }
  return real;
}
