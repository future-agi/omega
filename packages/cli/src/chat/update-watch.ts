/**
 * What an open chat says when a newer Omega is out: one line a day at most, and each version once in each window. It
 * reads what the last check found (update/start-notice.ts) and has that check run again: hourly for an install that npm
 * or Homebrew owns, once a day for the others. It installs nothing,
 * and the line does not say that the update is ready: this version replaces its files only while no window is open.
 *
 * When a newer version was installed under the open chat, by `omega update` in another window or by the package manager,
 * it says that instead: `/restart` (restart-surface.ts) runs the file this chat was started with, and that is the new one.
 */
import {
  accessSync,
  constants,
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmdirSync,
} from "node:fs";
import path from "node:path";
import { cliVersion } from "../cli-version.js";
import { isAutoUpdateDisabled, looksAreOff, readAutoUpdateConfig } from "../update/auto-update.js";
import {
  manualCommandFor,
  packageManagerSteps,
  stepLine,
  type PackageManagerInstall,
} from "../update/package-manager-update.js";
import { ownerRunWords } from "../update/other-owner.js";
import { commandLine, visibleText } from "../update/registry-rollback.js";
import { isNewerVersion, releaseConfigPath } from "../update/release-source.js";
import {
  DEFAULT_INTERVAL_MS,
  OPEN_CHAT_LOOK_MS,
  persistUpdateCheckState,
  readUpdateCheckState,
  updateCheckCachePath,
  updateCheckDue,
} from "../update/start-notice.js";
import {
  detectInstallMethod,
  openChatChecks,
  startUpdateCheck,
  type InstallMethod,
} from "../update/update-command.js";

/** The check of the launch gets this long to write what it found. */
const ASK_AGAIN_MS = OPEN_CHAT_LOOK_MS;

/** The line, for the saved chat that is open when it is said; undefined when nothing of the chat is saved. */
export type UpdateLine = (savedChat: string | undefined) => string;

export interface UpdateWatch {
  /** A version nobody has named in this window yet. */
  readonly poll: () => UpdateLine | undefined;
  /** The files that `poll` reads. Without a change of one of them it has to be asked only once an hour. */
  readonly places?: readonly string[];
}

export interface UpdateWatchInput {
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  /** The version the launch notice has already named. */
  readonly announced?: string | undefined;
  readonly running?: string;
  readonly method?: InstallMethod;
  readonly platform?: NodeJS.Platform;
  readonly now?: () => number;
  readonly startCheck?: () => void;
  readonly writable?: (dir: string) => boolean;
  /** The version that `/restart` would run now. */
  readonly installed?: () => string | undefined;
}

export function createUpdateWatch(input: UpdateWatchInput): UpdateWatch {
  const { cwd, env } = input;
  const running = input.running ?? cliVersion();
  const method = input.method ?? detectInstallMethod();
  const now = input.now ?? Date.now;
  const startCheck =
    input.startCheck ??
    (() => startUpdateCheck(cwd, env, { detectMethod: () => method, interactive: true }));
  const named = new Set(input.announced === undefined ? [] : [input.announced]);
  let askedAt = now();
  let namedAt = input.announced === undefined ? undefined : askedAt;
  const every = method.kind === "npm-registry" || method.kind === "homebrew" ? OPEN_CHAT_LOOK_MS : DEFAULT_INTERVAL_MS;
  const installed = input.installed ?? installedVersion;
  const saidInstalled = new Set<string>();
  return {
    places: [...installedPlaces(), releaseConfigPath(env), updateCheckCachePath(env)],
    poll: () => {
      const next = installed();
      if (next !== undefined && isNewerVersion(running, next)) {
        if (saidInstalled.has(next)) return undefined;
        saidInstalled.add(next);
        return () =>
          `Omega ${visibleText(next)} is installed. /restart uses it, this chat goes on.`;
      }
      // Read each time: the person can turn updates off while the chat is open.
      if (isAutoUpdateDisabled(env, readAutoUpdateConfig(env)) || looksAreOff(env)) return undefined;
      const state = readUpdateCheckState(env);
      const at = now();
      if (
        Math.abs(at - askedAt) >= ASK_AGAIN_MS &&
        updateCheckDue(state, at, every) &&
        openChatChecks(method, env)
      ) {
        askedAt = at;
        startCheck();
        // Take the hour, so that the other open windows do not ask as well. The check of an install.sh copy takes it itself.
        if (method.kind !== "npm-bundle") persistUpdateCheckState({ ...state, lastCheck: at }, env);
      }
      const latest = state?.latestVersion;
      if (latest === undefined || named.has(latest) || !isNewerVersion(running, latest))
        return undefined;
      if (namedAt !== undefined && Math.abs(at - namedAt) < DEFAULT_INTERVAL_MS) return undefined;
      // Another install of this account can have written the file. Homebrew can offer a version later than npm.
      const owner =
        method.kind === "npm-registry"
          ? "npm"
          : method.kind === "homebrew"
            ? "homebrew"
            : undefined;
      if (latest === state?.skippedVersion || state?.installedBy !== owner) return undefined;
      // It was installed while this chat was open, or this Node is too old for it.
      if (state?.updateAvailable !== true) return undefined;
      const line = availableLine(
        method,
        latest,
        input.platform ?? process.platform,
        input.writable ?? ((dir) => canWrite(dir, input.platform ?? process.platform)),
      );
      if (line === undefined) return undefined;
      named.add(latest);
      namedAt = at;
      return line;
    },
  };
}

/**
 * The version in the package of the file this process was started with. An update in place changes it under the open chat;
 * where the package manager keeps each version in a folder of its own (Homebrew, pnpm), it stays, and `/restart` too.
 */
export function installedVersion(entry: string | undefined = process.argv[1]): string | undefined {
  try {
    const file = packageFileOf(entry);
    if (file === undefined) return undefined;
    const { version } = JSON.parse(readFileSync(file, "utf8")) as { readonly version?: unknown };
    return typeof version === "string" ? version : undefined;
  } catch {
    // an update is replacing it at this moment: the next look finds it
  }
  return undefined;
}

function packageFileOf(entry: string | undefined): string | undefined {
  if (entry === undefined) return undefined;
  let dir = path.dirname(realpathSync(entry));
  for (let hop = 0; hop < 4; hop += 1, dir = path.dirname(dir)) {
    const file = path.join(dir, "package.json");
    if (existsSync(file)) return file;
  }
  return undefined;
}

/** The file this process was started with, which can be a link to another version later, and the package it lies in. */
function installedPlaces(entry = process.argv[1]): readonly string[] {
  try {
    return [entry, packageFileOf(entry)].filter((place) => place !== undefined);
  } catch {
    return entry === undefined ? [] : [entry];
  }
}

function canWrite(dir: string, platform: NodeJS.Platform): boolean {
  try {
    // On Windows access() knows the read-only attribute and not who may write there. Making a folder tells it.
    if (platform === "win32") rmdirSync(mkdtempSync(path.join(dir, ".omega-update-")));
    else accessSync(dir, constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/** How a person moves this chat to `latest`; undefined for an install that has no command for it. */
export function availableLine(
  method: InstallMethod,
  latest: string,
  platform: NodeJS.Platform,
  writable: (dir: string) => boolean,
): UpdateLine | undefined {
  const found = `Omega ${visibleText(latest)} is available.`;
  const line =
    (close: string, run: string, omega = ["omega"]): UpdateLine =>
    (savedChat) =>
      `${found} To use it: ${close}, run ${run}, then ${
        savedChat === undefined
          ? `start ${omega.join(" ")} again`
          : `open this chat again with: ${commandLine([...omega, "chat", "--session", savedChat], platform)}`
      }`;
  switch (method.kind) {
    case "npm-bundle":
      return line("close this chat", "omega update --yes");
    case "homebrew":
      return line(
        "close this chat",
        method.prefix === undefined
          ? `brew update && ${manualCommandFor(method)}`
          : `omega update (it runs ${manualCommandFor(method)})`,
      );
    case "npm-registry":
      return npmLine(method, line, found, platform, writable);
    default:
      return undefined;
  }
}

function npmLine(
  method: Extract<PackageManagerInstall, { kind: "npm-registry" }>,
  line: (close: string, run: string, omega?: string[]) => UpdateLine,
  found: string,
  platform: NodeJS.Platform,
  writable: (dir: string) => boolean,
): UpdateLine | undefined {
  if (method.owner !== undefined)
    return line(
      "close this chat",
      `${manualCommandFor(method)}${method.owner.global ? "" : " in that project"}`,
      [...ownerRunWords(method.owner)],
    );
  const step = packageManagerSteps(method)?.[0];
  if (method.prefix === undefined || step === undefined)
    return line("close this chat", `${manualCommandFor(method)} in that project`, ["npx", "omega"]);
  const folder = path.join(method.prefix, ...(platform === "win32" ? [] : ["lib"]), "node_modules");
  if (!writable(folder))
    return () =>
      `${found} You cannot write to ${visibleText(folder)}, so ask its owner to run: ${stepLine(step, platform)}`;
  // Windows does not let npm replace the files of a window that is open.
  return platform === "win32"
    ? line("close all Omega windows", stepLine(step, platform))
    : line("close your Omega windows", "omega update"); // it changes the files of every window of this install
}
