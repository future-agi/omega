import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  statSync,
} from "node:fs";
import path from "node:path";

/** What the managed settings of an organization say about telemetry. */
export interface ManagedTelemetry {
  readonly off: boolean;
  /** The host as it was set, usable or not. Empty when the setting holds no text. */
  readonly host?: string;
}

/** The CLI refuses a larger managed settings file too. */
const MAX_BYTES = 512 * 1024;

type Env = Readonly<Record<string, string | undefined>>;

function own(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null && Object.hasOwn(value, key)
    ? (value as Record<string, unknown>)[key]
    : undefined;
}

function envPath(env: Env, name: string): string | undefined {
  const value = own(env, name);
  return typeof value === "string" && value.trim().length > 0
    ? path.resolve(value.trim())
    : undefined;
}

/** The same places as the CLI's managed settings (packages/cli/src/chat/managed-settings.ts). */
export function systemManagedSettingsFile(
  env: Env,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform === "darwin") return "/Library/Application Support/Omega/managed-settings.json";
  if (platform !== "win32") return "/etc/omega/managed-settings.json";
  const programData = own(env, "ProgramData");
  return path.join(
    typeof programData === "string" && programData.trim().length > 0
      ? programData.trim()
      : "C:\\ProgramData",
    "Omega",
    "managed-settings.json",
  );
}

/** A file named by an environment variable counts only when root owns it and nobody else can change it. */
function isRootOwned(file: string): boolean {
  if (process.platform === "win32") return false;
  const link = lstatSync(file);
  const target = statSync(file);
  return link.uid === 0 && target.uid === 0 && (target.mode & 0o022) === 0;
}

/** Opens without waiting, so a pipe in place of the file cannot hold the process, and checks what it opened. */
function readRegularFile(file: string): string {
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.size > MAX_BYTES) throw new Error("not a settings file");
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
}

function readOne(file: string, mustBeRootOwned: boolean): ManagedTelemetry | undefined {
  try {
    if (mustBeRootOwned && !isRootOwned(file)) return undefined;
    const settings: unknown = JSON.parse(readRegularFile(file));
    if (typeof settings !== "object" || settings === null || Array.isArray(settings))
      return { off: true };
    const telemetry = own(settings, "telemetry");
    const isObject =
      typeof telemetry === "object" && telemetry !== null && !Array.isArray(telemetry);
    const enabled = isObject ? own(telemetry, "enabled") : telemetry;
    const host = own(telemetry, "posthogHost");
    return {
      off: enabled !== undefined && enabled !== true,
      ...(host === undefined ? {} : { host: typeof host === "string" ? host.trim() : "" }),
    };
  } catch (error) {
    const code = own(error, "code");
    // A file that is there but cannot be read may turn telemetry off, so it counts as off.
    return code === "ENOENT" || code === "ENOTDIR" ? undefined : { off: true };
  }
}

/** Read the managed settings that apply to this process. One of them that says off is enough. */
export function readManagedTelemetry(
  env: Env,
  systemFile: string = systemManagedSettingsFile(env),
): ManagedTelemetry {
  const named = ["OMEGA_MANAGED_SETTINGS_PATH", "OMEGA_MANAGED_POLICY_CACHE_PATH"]
    .map((name) => envPath(env, name))
    .filter((file): file is string => file !== undefined && file !== systemFile);
  const found = [readOne(systemFile, false), ...named.map((file) => readOne(file, true))];
  const host = found
    .map((item) => own(item, "host"))
    .find((item): item is string => typeof item === "string");
  return { off: found.some((item) => item?.off === true), ...(host === undefined ? {} : { host }) };
}
