/**
 * What an open chat says about updates: one line for each version, and only once in each window.
 *
 * Every minute the chat asks {@link UpdateWatch.poll}. It reads two or three small files on this computer: the version a
 * new start would run (update/new-start.ts) and what the last daily check found (update/start-notice.ts). When a day has
 * passed it also starts that check in the background, as a launch does, so a chat of a Homebrew or npm install that stays
 * open for days finds updates. It never downloads or tests anything in the chat's own process.
 */
import { accessSync, constants } from "node:fs";
import path from "node:path";
import { connectHomeDir } from "../connect/store.js";
import {
  isAutoUpdateDisabled,
  isOfflineMode,
  readAutoUpdateConfig,
} from "../update/auto-update.js";
import { newStartCommand, newStartVersion } from "../update/new-start.js";
import { besideFolders } from "../update/ready-copy.js";
import { isNewerVersion } from "../update/release-source.js";
import {
  isSkippedVersion,
  lossWithout,
  persistUpdateCheckState,
  readUpdateCheckState,
  updateCheckDue,
  type UpdateCheckState,
} from "../update/start-notice.js";
import {
  detectInstallMethod,
  startUpdateCheck,
  type InstallMethod,
} from "../update/update-command.js";
import { RUNNING_VERSION, rememberStartCommand } from "./restart-surface.js";
import type { RestartNote } from "./restart-note.js";

export const UPDATE_POLL_MS = 60_000;
/** A check that could not take its turn (another update held the lock) is not started again before this long. */
const CHECK_AGAIN_MS = 60 * 60 * 1000;

export interface UpdateWatch {
  /** The line to show now, or undefined. Each line is returned once. */
  readonly poll: () => string | undefined;
  /** The version `/restart` would move this window to, for the status line. */
  readonly ready: () => string | undefined;
}

export interface UpdateWatchInput {
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  /** A version the launch notice has already named. */
  readonly announced?: string | undefined;
  readonly running?: string;
  readonly method?: InstallMethod;
  readonly platform?: NodeJS.Platform;
  readonly now?: () => number;
  readonly startVersion?: () => string | undefined;
  readonly startCheck?: () => void;
  readonly writable?: (dir: string) => boolean;
}

export function createUpdateWatch(input: UpdateWatchInput): UpdateWatch {
  const { env } = input;
  const running = input.running ?? RUNNING_VERSION;
  const now = input.now ?? Date.now;
  const method = input.method ?? detectInstallMethod();
  rememberStartCommand(newStartCommand(method));
  const startVersion = input.startVersion ?? (() => newStartVersion(method));
  const startCheck =
    input.startCheck ??
    (() => startUpdateCheck(input.cwd, env, { detectMethod: () => method, interactive: true }));
  const writable = input.writable ?? canWrite;
  // These take the day before they ask (package-manager-update.ts), so several windows ask once. The updater of an
  // install.sh copy waits for its chat to close and records the day only then: the one the launch started is enough.
  const takesTheDay = method.kind === "npm-registry" || method.kind === "homebrew";
  const said = new Set<string>(
    input.announced === undefined ? [] : [`available ${input.announced}`],
  );
  let ready: string | undefined;
  let checkedAt = Number.NEGATIVE_INFINITY;
  const once = (key: string, line: string | undefined): string | undefined => {
    if (line === undefined || said.has(key)) return undefined;
    said.add(key);
    return line;
  };
  return {
    ready: () => ready,
    poll: () => {
      if ((env["OMEGA_NO_UPDATE_CHECK"] ?? "").length > 0) return undefined;
      const at = now();
      const state = readUpdateCheckState(env);
      // A clock that was set back must not stop the checks until it catches up.
      const waited = at - checkedAt >= CHECK_AGAIN_MS || at < checkedAt;
      if (takesTheDay && waited && updateCheckDue(state, at)) {
        checkedAt = at;
        startCheck();
      }
      const next = startVersion();
      ready = next !== undefined && isNewerVersion(running, next) ? next : undefined;
      if (ready !== undefined)
        return once(`ready ${ready}`, `Omega ${ready} is ready. Restart to use it: /restart`);
      const latest = state?.latestVersion;
      if (
        latest === undefined ||
        isOfflineMode(env) ||
        !isNewerVersion(running, latest) ||
        isSkippedVersion(state, latest)
      )
        return undefined;
      const line = once(
        `available ${latest}`,
        availableLine(
          method,
          latest,
          running,
          state,
          env,
          input.platform ?? process.platform,
          writable,
        ),
      );
      // The next start need not say it again.
      if (line !== undefined && state?.sessionsUnclear === "new")
        persistUpdateCheckState({ ...state, sessionsUnclear: "told" }, env);
      return line;
    },
  };
}

function canWrite(dir: string): boolean {
  try {
    accessSync(dir, constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/** The line for a version Omega does not put in use by itself, or undefined when it is still working on it. Pure but for `writable`. */
export function availableLine(
  method: InstallMethod,
  latest: string,
  running: string,
  state: UpdateCheckState | undefined,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  writable: (dir: string) => boolean,
): string | undefined {
  const found = `Omega ${latest} is available.`;
  if (method.kind === "homebrew" && state?.installedBy === "homebrew")
    return method.prefix === undefined
      ? undefined
      : `${found} Update it in another terminal with: omega update  Then: /restart`;
  if (method.kind !== "npm-registry" || state?.installedBy !== "npm") return undefined;
  // These commands replace files that open windows still use, so the windows close first.
  if (method.prefix === undefined)
    return `${found} Close all Omega windows, then run in your project folder: npm install ${method.packageName}@latest`;
  const install = `npm install -g ${method.packageName}@latest`;
  if (platform === "win32") return `${found} Close all Omega windows, then run: ${install}`;
  const folder = path.join(method.prefix, "lib", "node_modules");
  if (!writable(folder))
    return `${found} You cannot write to ${folder}. Ask its owner to close all Omega windows and run: ${install}`;
  if (state.notReady?.version === latest)
    return state.notReady.why === "data"
      ? `${found} It stores data in a new way, so close all Omega windows, then run: omega update`
      : `Omega ${latest} did not start on this computer, so you keep Omega ${running}. Omega will not try ${latest} again. Details: ${path.join(connectHomeDir(env), "auto-update.log")}`;
  // With no window open the new version takes npm's place, and the command need not change.
  if (!besideFolders(method.prefix, method.packageName).every(writable))
    return `${found} Close all Omega windows, then run: omega update`;
  const byHand = `${found} Update it in another terminal with: omega update`;
  if (isAutoUpdateDisabled(env, readAutoUpdateConfig(env))) return byHand;
  if (state.missingPackage !== undefined)
    return `${byHand}  npm left out ${state.missingPackage}, so Omega did not install it by itself (${lossWithout(state.missingPackage)} then).`;
  return state.sessionsUnclear === "new"
    ? `${byHand}  Omega cannot tell whether another Omega is open, so it did not install it by itself. Details: ${path.join(connectHomeDir(env), "auto-update.log")}`
    : undefined;
}

/** The first line of a chat that `/restart` started. Pure. */
export function restartedLine(note: RestartNote, running: string = RUNNING_VERSION): string {
  const version =
    running === note.fromVersion
      ? `Restarted. This is still Omega ${running}.`
      : `You are now on Omega ${running} (before: ${note.fromVersion}). /changelog shows what changed.`;
  return [
    version,
    ...(note.changedElsewhere === true
      ? ["Another window also wrote in this chat. You now see its messages too."]
      : []),
    ...(note.fullAccessEnded === true
      ? ["Full access is off after a restart. To turn it on: /mode full-access"]
      : []),
  ].join("\n");
}
