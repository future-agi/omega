/**
 * The daily check of a copy that scripts/install-remote.sh installed: does the server it came from have a newer version?
 *
 * Such a copy contacts nobody by itself unless the check was switched on. The installer does that for a new copy and
 * says so; `omega update --daily-check on|off` changes it later. The choice is a file of its own beside the install's
 * receipt, because older versions of omega read `.omega-release-source` only when it has exactly three lines.
 *
 * The check only asks. It keeps the version it was told in `~/.omega/update-check.json`, where the open chat and the next
 * start read it, and it never downloads or replaces anything.
 */
import { lstatSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { isCiEnvironment } from "../telemetry/config.js";
import {
  isAutoUpdateDisabled,
  isAutoUpdateExplicitlyEnabled,
  readAutoUpdateConfig,
  withAutoUpdateLock,
} from "./auto-update.js";
import { checkBundleUpdate, type BundleUpdateSeams } from "./bundle-update.js";
import { installOwnerVerdict } from "./install-owner.js";
import { readInstallerReleaseSource } from "./installer-release-source.js";
import { withSkipped } from "./package-manager-update.js";
import { resolveReleaseSource } from "./release-source.js";
import {
  DEFAULT_INTERVAL_MS,
  persistUpdateCheckState,
  readUpdateCheckState,
  updateCheckDue,
} from "./start-notice.js";

export const DAILY_CHECK_FLAG = "--daily-check";
export const DAILY_CHECK_FILE = ".omega-daily-check";
/** The first line of the file. The installer looks for it in a bundle to see whether that version has the check. */
export const DAILY_CHECK_VERSION = "omega-daily-check-v1";
/** After a check that failed, the next one waits this long and not a whole day. */
const RETRY_MS = 60 * 60 * 1000;

export type DailyCheck = "on" | "off";

/** The choice for the copy that holds `packageDir`; undefined when nobody chose, or when no installer recorded a server. */
export function dailyCheckOf(packageDir: string): DailyCheck | undefined {
  const owner = installOwnerVerdict(packageDir);
  if (!owner.ok || readInstallerReleaseSource(packageDir) === undefined) return undefined;
  const file = path.join(owner.installRoot, DAILY_CHECK_FILE);
  try {
    if (!lstatSync(file).isFile()) return undefined;
    const [version, choice] = readFileSync(file, "utf8").split("\n");
    return version === DAILY_CHECK_VERSION && (choice === "on" || choice === "off")
      ? choice
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Does a chat of this copy ask? Only at a terminal, outside CI, and when no switch against updates is set. A copy that
 * updates itself, or whose server the person named, has its own background run, and one of them a day is enough.
 */
export function dailyCheckRuns(
  env: NodeJS.ProcessEnv,
  packageDir: string,
  interactive: boolean,
): boolean {
  const config = readAutoUpdateConfig(env);
  return (
    interactive &&
    !isCiEnvironment(env) &&
    !isAutoUpdateDisabled(env, config) &&
    !isAutoUpdateExplicitlyEnabled(env, config) &&
    resolveReleaseSource(env).baseUrl.length === 0 &&
    dailyCheckOf(packageDir) === "on"
  );
}

/**
 * Ask the server once and keep its answer. Several windows can start this at the same moment: the lock lets one ask, and
 * the next one finds that the day is taken. A server that cannot be reached does not take the day.
 */
export async function runDailyCheck(input: {
  readonly currentVersion: string;
  readonly env: NodeJS.ProcessEnv;
  readonly seams?: BundleUpdateSeams;
}): Promise<void> {
  const { currentVersion, env, seams } = input;
  await withAutoUpdateLock(env, async () => {
    if (!updateCheckDue(readUpdateCheckState(env), Date.now())) return;
    const result = await checkBundleUpdate({
      currentVersion,
      env,
      ...(seams !== undefined ? { seams } : {}),
    });
    if (result.kind === "error") {
      const lastCheck = Date.now() - DEFAULT_INTERVAL_MS + RETRY_MS;
      persistUpdateCheckState({ ...readUpdateCheckState(env), lastCheck }, env);
      return;
    }
    const checked = {
      lastCheck: Date.now(),
      latestVersion: result.remoteVersion,
      updateAvailable: result.plan.kind === "update-available",
    };
    const kept = withSkipped(checked, env);
    // The version the person went back from is not news.
    const updateAvailable =
      checked.updateAvailable && kept.skippedVersion !== checked.latestVersion;
    persistUpdateCheckState({ ...kept, updateAvailable }, env);
  });
}

/** `omega update --daily-check on|off`: the text to print and the exit code. */
export function switchDailyCheck(
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  packageDir: string | undefined,
): readonly [string, number] {
  const choice = args[1];
  if (args.length !== 2 || (choice !== "on" && choice !== "off"))
    return [`omega update — say on or off: omega update ${DAILY_CHECK_FLAG} on\n`, 2];
  const owner = packageDir === undefined ? undefined : installOwnerVerdict(packageDir);
  const source = packageDir === undefined ? undefined : readInstallerReleaseSource(packageDir);
  if (owner?.ok !== true || source === undefined)
    return [
      `omega update — ${DAILY_CHECK_FLAG} is only for a copy that scripts/install-remote.sh installed. Nothing was changed.\n`,
      1,
    ];
  const file = path.join(owner.installRoot, DAILY_CHECK_FILE);
  const next = `${file}.${process.pid}`;
  try {
    writeFileSync(next, `${DAILY_CHECK_VERSION}\n${choice}\n`, { mode: 0o644 });
    renameSync(next, file);
  } catch (error) {
    rmSync(next, { force: true });
    const code = (error as NodeJS.ErrnoException).code ?? "failed";
    return [`omega update — could not write ${file} (${code}). Nothing was changed.\n`, 1];
  }
  if (choice === "off")
    return [
      "omega update — the daily check is off. This copy asks for a newer version only when you run omega update.\n",
      0,
    ];
  const silent = isAutoUpdateDisabled(env, readAutoUpdateConfig(env))
    ? '  It stays silent for now, because OMEGA_NO_UPDATE_CHECK, OMEGA_NO_AUTO_UPDATE, OMEGA_AUTO_UPDATE=0, OMEGA_OFFLINE or "autoUpdate": false is set.\n'
    : "";
  return [
    `omega update — the daily check is on. When you open a chat, Omega asks ${source.baseUrl} at most once a day for a newer version and tells you in the chat.\n${silent}`,
    0,
  ];
}

/** After `omega update` that the person ran: offer the check once to a copy nobody chose for. Empty when there is nothing to offer. */
export function dailyCheckOffer(env: NodeJS.ProcessEnv, packageDir: string | undefined): string {
  const config = readAutoUpdateConfig(env);
  if (
    packageDir === undefined ||
    resolveReleaseSource(env).baseUrl.length > 0 ||
    isAutoUpdateDisabled(env, config) ||
    isAutoUpdateExplicitlyEnabled(env, config) ||
    readInstallerReleaseSource(packageDir) === undefined ||
    dailyCheckOf(packageDir) !== undefined
  )
    return "";
  return `  Omega can look for a newer version once a day and tell you in the chat. Turn it on: omega update ${DAILY_CHECK_FLAG} on\n`;
}
