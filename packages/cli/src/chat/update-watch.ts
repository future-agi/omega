/**
 * What an open chat says when a newer Omega is out: one line for each version, once in each window. It reads what the
 * last check found (update/start-notice.ts) and has that check run once a day, as a launch does. It installs nothing,
 * and the line does not say that the update is ready: this version replaces its files only while no window is open.
 */
import { accessSync, constants, mkdtempSync, rmdirSync } from "node:fs";
import path from "node:path";
import { cliVersion } from "../cli-version.js";
import { isAutoUpdateDisabled, readAutoUpdateConfig } from "../update/auto-update.js";
import {
  manualCommandFor,
  packageManagerSteps,
  stepLine,
  type PackageManagerInstall,
} from "../update/package-manager-update.js";
import { commandLine, visibleText } from "../update/registry-rollback.js";
import { isNewerVersion } from "../update/release-source.js";
import {
  persistUpdateCheckState,
  readUpdateCheckState,
  updateCheckDue,
} from "../update/start-notice.js";
import {
  detectInstallMethod,
  openChatChecks,
  startUpdateCheck,
  type InstallMethod,
} from "../update/update-command.js";

/** The check of the launch gets this long to write what it found. Two checks for one window would stop each other. */
const ASK_AGAIN_MS = 60 * 60 * 1000;

/** The line, for the saved chat that is open when it is said; undefined when nothing of the chat is saved. */
export type UpdateLine = (savedChat: string | undefined) => string;

export interface UpdateWatch {
  /** A version nobody has named in this window yet. */
  readonly poll: () => UpdateLine | undefined;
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
  return {
    poll: () => {
      // Read each time: the person can turn updates off while the chat is open.
      if (isAutoUpdateDisabled(env, readAutoUpdateConfig(env))) return undefined;
      const state = readUpdateCheckState(env);
      const at = now();
      if (
        Math.abs(at - askedAt) >= ASK_AGAIN_MS &&
        updateCheckDue(state, at) &&
        openChatChecks(method, env)
      ) {
        askedAt = at;
        startCheck();
        // Take the day, so that the other open windows do not ask as well. The check of an install.sh copy takes it itself.
        if (method.kind !== "npm-bundle") persistUpdateCheckState({ ...state, lastCheck: at }, env);
      }
      const latest = state?.latestVersion;
      if (latest === undefined || named.has(latest) || !isNewerVersion(running, latest))
        return undefined;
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
      if (line !== undefined) named.add(latest);
      return line;
    },
  };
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
    : line("close this chat", "omega update");
}
