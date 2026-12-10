/**
 * The release server an installer recorded beside the install it made.
 *
 * The release's `curl | sh` installer (scripts/install-remote.sh, stamped by build-release.mjs) writes
 * `<install dir>/.omega-release-source`, three lines:
 *
 *   omega-release-source-v1
 *   base=<release server base URL>
 *   channel=<release channel>
 *
 * so the copy it installed updates from the server it came from without the user setting
 * OMEGA_RELEASE_BASE_URL. It is the lowest-precedence source: the environment and `~/.omega/config.json`
 * still win (release-source.ts). The file is read only beside an install whose ownership receipt
 * `installOwnerVerdict` accepts, so a stray file next to an unpacked bundle can never redirect an update,
 * and its URL must pass the installer's own rule (https, or plain http on this machine).
 */
import { lstatSync, readFileSync } from "node:fs";
import path from "node:path";
import { installOwnerVerdict } from "./install-owner.js";
import { isValidChannel, normalizeBaseUrl, readReleaseConfig, RELEASE_BASE_URL_ENV, RELEASE_CHANNEL_ENV, resolveReleaseBaseUrl } from "./release-source.js";

export const RELEASE_SOURCE_FILE = ".omega-release-source";
export const RELEASE_SOURCE_VERSION = "omega-release-source-v1";

export interface InstallerReleaseSource {
  readonly baseUrl: string;
  readonly channel: string;
}

const LOOPBACK = new Set(["127.0.0.1", "localhost"]);

/** The installer's URL rule: https, or plain http only on this machine. */
function installerAcceptsUrl(baseUrl: string): boolean {
  const url = new URL(baseUrl);
  return url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK.has(url.hostname));
}

/** Parse the file's text. Pure; undefined for anything that is not exactly the three-line format. */
export function parseInstallerReleaseSource(text: string): InstallerReleaseSource | undefined {
  const lines = text.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  const [version, base, channelLine] = lines;
  if (lines.length !== 3 || version !== RELEASE_SOURCE_VERSION || base?.startsWith("base=") !== true || channelLine?.startsWith("channel=") !== true) {
    return undefined;
  }
  const baseUrl = normalizeBaseUrl(base.slice("base=".length));
  const channel = channelLine.slice("channel=".length);
  if (baseUrl === undefined || !installerAcceptsUrl(baseUrl) || !isValidChannel(channel)) {
    return undefined;
  }
  return { baseUrl, channel };
}

/** The source recorded beside the install that holds `packageDir`, when an installer owns it and wrote one. */
export function readInstallerReleaseSource(packageDir: string): InstallerReleaseSource | undefined {
  const owner = installOwnerVerdict(packageDir);
  if (!owner.ok) {
    return undefined;
  }
  const file = path.join(owner.installRoot, RELEASE_SOURCE_FILE);
  try {
    if (!lstatSync(file).isFile()) {
      return undefined;
    }
    return parseInstallerReleaseSource(readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
}

/**
 * `env`, with the recorded source filled in when neither the environment nor `~/.omega/config.json` names
 * a release server. The channel is filled in only when neither names one either.
 */
export function withInstallerReleaseSource(env: NodeJS.ProcessEnv, packageDir: string | undefined): NodeJS.ProcessEnv {
  if (packageDir === undefined) {
    return env;
  }
  const config = readReleaseConfig(env);
  if (resolveReleaseBaseUrl({ env, config }).length > 0) {
    return env;
  }
  const recorded = readInstallerReleaseSource(packageDir);
  if (recorded === undefined) {
    return env;
  }
  const channelNamed = isValidChannel(env[RELEASE_CHANNEL_ENV]) || isValidChannel(config.releaseChannel);
  return { ...env, [RELEASE_BASE_URL_ENV]: recorded.baseUrl, ...(channelNamed ? {} : { [RELEASE_CHANNEL_ENV]: recorded.channel }) };
}
