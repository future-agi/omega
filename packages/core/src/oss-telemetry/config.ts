import { randomUUID } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { regExpTest } from "../own-fields.js";
import { BUILD_POSTHOG_HOST, BUILD_POSTHOG_KEY } from "./build-defaults.js"; import { readManagedTelemetry } from "./managed.js";

/** Environment variable that enables or disables OSS product telemetry (`0` / `false` disables). */
export const OMEGA_TELEMETRY_ENV = "OMEGA_TELEMETRY";
/** Standard Do Not Track environment variable (`1` / `true` disables telemetry). */
export const DO_NOT_TRACK_ENV = "DO_NOT_TRACK";
/** Environment variable holding the optional PostHog project ingest key. */
export const OMEGA_POSTHOG_KEY_ENV = "OMEGA_POSTHOG_KEY";
/** Environment variable overriding the PostHog ingest base URL. */
export const OMEGA_POSTHOG_HOST_ENV = "OMEGA_POSTHOG_HOST";
/** Default PostHog US Cloud ingest host used when no override is configured. */
export const DEFAULT_POSTHOG_HOST = "https://us.i.posthog.com";

/** Precedence source that determined the effective OSS telemetry enabled state. */
export type OssTelemetryDecisionSource =
  | "env:OMEGA_TELEMETRY"
  | "env:DO_NOT_TRACK"
  | "env:OMEGA_OFFLINE"
  | "managed"
  | "env:CI"
  | "env:test"
  | "config"
  | "host"
  | "default";

/** Options for resolving OSS telemetry preferences, config paths, and PostHog settings. */
export interface OssTelemetryConfigOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly configDir?: string;
  readonly apiKey?: string;
  readonly host?: string;
  /** Internal test escape hatch: allows telemetry in unit tests pointing at a local loopback server. */
  readonly allowInTest?: boolean;
}

/** Resolved OSS telemetry configuration status for the current process and user config. */
export interface OssTelemetryStatus {
  readonly enabled: boolean;
  readonly userEnabled: boolean;
  readonly configured: boolean;
  readonly source: OssTelemetryDecisionSource;
  readonly host: string;
}

interface StoredTelemetryConfig {
  readonly telemetry?: boolean;
  readonly installId?: string;
  readonly updatedAt?: string;
}

const DISABLED_VALUES = new Set(["0", "false", "off", "no", "disabled"]);
const ENABLED_DNT_VALUES = new Set(["1", "true", "yes", "on"]);
const FALSE_CI_VALUES = new Set(["", "0", "false", "off", "no"]);
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function ownValue(obj: unknown, key: string): unknown {
  if (obj === null || obj === undefined || typeof obj !== "object") return undefined;
  return Object.hasOwn(obj, key) ? (obj as Record<string, unknown>)[key] : undefined;
}

function ownString(obj: unknown, key: string): string | undefined {
  const val = ownValue(obj, key);
  return typeof val === "string" ? val : undefined;
}

function ownBoolean(obj: unknown, key: string): boolean | undefined {
  const val = ownValue(obj, key);
  return typeof val === "boolean" ? val : undefined;
}

/** Resolve the shared Omega home directory (`$OMEGA_HOME` or `~/.omega`). */
export function resolveOmegaTelemetryDir(options: OssTelemetryConfigOptions = {}): string {
  const explicitDir = ownString(options, "configDir")?.trim();
  if (explicitDir !== undefined && explicitDir.length > 0) {
    return path.resolve(explicitDir);
  }
  const env = (ownValue(options, "env") as Readonly<Record<string, string | undefined>> | undefined) ?? process.env;
  const omegaHome = ownString(env, "OMEGA_HOME")?.trim();
  if (omegaHome !== undefined && omegaHome.length > 0) {
    return path.resolve(omegaHome);
  }
  const home = ownString(env, "HOME")?.trim() || ownString(env, "USERPROFILE")?.trim() || os.homedir();
  return path.join(home, ".omega");
}

function telemetryFilePath(dir: string): string {
  return path.join(dir, "telemetry.json");
}

function legacyConfigFilePath(dir: string): string {
  return path.join(dir, "config.json");
}

/** The object in a JSON file: undefined when there is no such file, null when it is there but cannot be read. */
function readJsonRecord(filePath: string): Record<string, unknown> | null | undefined {
  try {
    if (!statSync(filePath).isFile()) return null; // reading a pipe could wait for ever
    const parsed: unknown = JSON.parse(readFileSync(filePath, "utf8"));
    return typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown> | null) : null;
  } catch {
    return isAbsent(filePath) ? undefined : null;
  }
}

/** A file that is there but cannot be reached or read is not absent: it may turn telemetry off. */
function isAbsent(filePath: string): boolean {
  try {
    return lstatSync(filePath, { throwIfNoEntry: false }) === undefined;
  } catch (error) {
    return ownString(error, "code") === "ENOTDIR";
  }
}

/** The settings file of the project this process runs in; undefined when it has none. */
function readProjectConfig(): Record<string, unknown> | null | undefined {
  let folder: string;
  try {
    folder = process.cwd();
  } catch {
    return undefined; // the folder was removed
  }
  return readJsonRecord(path.join(folder, ".omega", "chat.config.json"));
}

/** A switch that is there and is not `true` counts as off, so `"false"` or `0` is never taken for on. */
function isOff(value: unknown): boolean {
  return value !== undefined && value !== true;
}

function readStoredConfig(dir: string): StoredTelemetryConfig {
  const primary = readJsonRecord(telemetryFilePath(dir));
  const fallback = readJsonRecord(legacyConfigFilePath(dir));

  const settings = [fallback, readProjectConfig()];
  // One off anywhere wins, whatever the other files say, and so does a file that cannot be read.
  const off = primary === null || settings.includes(null) || [
    ownValue(primary, "telemetry"),
    ownValue(primary, "enabled"), // the CLI's own switch in the shared file
    ...settings.flatMap((record) => [ownValue(record, "telemetry"), ownValue(ownValue(record, "chat"), "telemetry")])
  ].some(isOff);
  const telemetry = off ? false : ownBoolean(primary, "telemetry") ?? ownBoolean(fallback, "telemetry");

  const primaryId = ownString(primary, "installId");
  const fallbackId = ownString(fallback, "installId");
  const candidateId = primaryId ?? fallbackId;
  const installId = candidateId !== undefined && regExpTest(UUID_PATTERN, candidateId) ? candidateId : undefined;

  const updatedAt = ownString(primary, "updatedAt");
  return {
    ...(telemetry === undefined ? {} : { telemetry }),
    ...(installId === undefined ? {} : { installId }),
    ...(updatedAt === undefined ? {} : { updatedAt })
  };
}

function writeJsonAtomic(filePath: string, data: Record<string, unknown>): void {
  const dir = path.dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tempPath = path.join(dir, `.telemetry-${randomUUID()}.tmp`);
  const serialized = `${JSON.stringify(data, null, 2)}\n`;
  try {
    writeFileSync(tempPath, serialized, { encoding: "utf8", mode: 0o600 });
    try { chmodSync(tempPath, 0o600); } catch { /* ignore on non-POSIX filesystems */ }
    renameSync(tempPath, filePath);
  } catch (error) {
    try { unlinkSync(tempPath); } catch { /* best-effort cleanup */ }
    throw error;
  }
}

/** A full http(s) address without a user name or password, normalized; undefined for anything else. */
function usableHost(raw: string): string | undefined {
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return undefined;
    if (parsed.username.length > 0 || parsed.password.length > 0) return undefined;
    return `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}`;
  } catch {
    return undefined;
  }
}

/** Validate and normalize a PostHog ingest host URL (defaults to https://us.i.posthog.com). */
export function normalizePostHogHost(raw: string | undefined): string {
  return usableHost(raw ?? "") ?? DEFAULT_POSTHOG_HOST;
}

/** The host somebody set, usable or not: the option, else the environment, else managed settings. */
function chosenHost(options: OssTelemetryConfigOptions): string | undefined {
  const explicit = ownString(options, "host");
  if (explicit !== undefined && explicit.trim().length > 0) return explicit;
  const env = (ownValue(options, "env") as Readonly<Record<string, string | undefined>> | undefined) ?? process.env;
  const fromEnv = ownString(env, OMEGA_POSTHOG_HOST_ENV);
  if (fromEnv !== undefined && fromEnv.trim().length > 0) return fromEnv;
  return ownString(readManagedTelemetry(env), "host");
}

/**
 * Resolve the PostHog ingest project key: the explicit option, else `OMEGA_POSTHOG_KEY`, else the
 * key a release build baked in. Empty everywhere returns undefined (safe no-op).
 */
export function resolvePostHogApiKey(options: OssTelemetryConfigOptions = {}): string | undefined {
  const explicit = ownString(options, "apiKey");
  if (explicit !== undefined) {
    const trimmed = explicit.trim();
    return trimmed.length > 0 && !/\s/.test(trimmed) ? trimmed : undefined;
  }
  const env = (ownValue(options, "env") as Readonly<Record<string, string | undefined>> | undefined) ?? process.env;
  const fromEnv = ownString(env, OMEGA_POSTHOG_KEY_ENV)?.trim();
  const resolved = fromEnv !== undefined && fromEnv.length > 0 ? fromEnv : BUILD_POSTHOG_KEY;
  return resolved.length > 0 && !/\s/.test(resolved) ? resolved : undefined;
}

/** Resolve the PostHog ingest host URL. */
export function resolvePostHogHost(options: OssTelemetryConfigOptions = {}): string {
  return normalizePostHogHost(chosenHost(options) ?? BUILD_POSTHOG_HOST);
}

function isTruthyCi(raw: string | undefined): boolean {
  if (raw === undefined) return false;
  return !FALSE_CI_VALUES.has(raw.trim().toLowerCase());
}

function isTestEnvironment(env: Readonly<Record<string, string | undefined>>): boolean {
  const nodeEnv = ownString(env, "NODE_ENV")?.trim().toLowerCase();
  if (nodeEnv === "test") return true;
  if (isTruthyCi(ownString(env, "VITEST"))) return true;
  if (isTruthyCi(ownString(env, "JEST_WORKER_ID"))) return true;
  if (isTruthyCi(ownString(env, "NODE_TEST_CONTEXT"))) return true;
  if (isTruthyCi(ownString(env, "PYTEST_CURRENT_TEST"))) return true;
  return false;
}

/**
 * Evaluate the effective OSS telemetry status without writing any files.
 * Any opt-out signal (`OMEGA_TELEMETRY=0`, `DO_NOT_TRACK=1`, `OMEGA_OFFLINE=1`, `CI=true`, test env, managed settings, or `telemetry: false` in `~/.omega/`
 * or in the `.omega/chat.config.json` of the folder this process runs in) immediately disables telemetry.
 * So does a PostHog host that was set but cannot be used (source `host`): events never go to the default host instead.
 */
export function readOssTelemetryStatus(options: OssTelemetryConfigOptions = {}): OssTelemetryStatus {
  const env = (ownValue(options, "env") as Readonly<Record<string, string | undefined>> | undefined) ?? process.env;
  const allowInTest = ownBoolean(options, "allowInTest") === true;
  const dir = resolveOmegaTelemetryDir(options);
  const stored = readStoredConfig(dir);
  const userEnabled = stored.telemetry !== false;
  const configured = resolvePostHogApiKey(options) !== undefined;
  const host = resolvePostHogHost(options);

  const omegaTelemetry = ownString(env, OMEGA_TELEMETRY_ENV)?.trim().toLowerCase();
  if (omegaTelemetry !== undefined && DISABLED_VALUES.has(omegaTelemetry)) {
    return { enabled: false, userEnabled, configured, source: "env:OMEGA_TELEMETRY", host };
  }

  const dnt = ownString(env, DO_NOT_TRACK_ENV)?.trim().toLowerCase();
  if (dnt !== undefined && ENABLED_DNT_VALUES.has(dnt)) {
    return { enabled: false, userEnabled, configured, source: "env:DO_NOT_TRACK", host };
  }

  if (isTruthyCi(ownString(env, "OMEGA_OFFLINE"))) {
    return { enabled: false, userEnabled, configured, source: "env:OMEGA_OFFLINE", host };
  }

  if (isTruthyCi(ownString(env, "CI"))) {
    return { enabled: false, userEnabled, configured, source: "env:CI", host };
  }

  if (!allowInTest && isTestEnvironment(env)) {
    return { enabled: false, userEnabled, configured, source: "env:test", host };
  }

  if (readManagedTelemetry(env).off) {
    return { enabled: false, userEnabled, configured, source: "managed", host };
  }

  if (stored.telemetry === false) {
    return { enabled: false, userEnabled: false, configured, source: "config", host };
  }

  const chosen = chosenHost(options);
  if (chosen !== undefined && usableHost(chosen) === undefined) {
    return { enabled: false, userEnabled, configured, source: "host", host };
  }

  return {
    enabled: true,
    userEnabled,
    configured,
    source: stored.telemetry === true ? "config" : "default",
    host
  };
}

/**
 * Persist the user telemetry opt-in/opt-out preference in `~/.omega/telemetry.json`.
 * If `~/.omega/config.json` already carries a `telemetry` boolean field, keeps it synchronized.
 */
export function setOssTelemetryEnabled(enabled: boolean, options: OssTelemetryConfigOptions = {}): OssTelemetryStatus {
  const dir = resolveOmegaTelemetryDir(options);
  const existing = readStoredConfig(dir);
  const existingPrimary = readJsonRecord(telemetryFilePath(dir)) ?? {};
  const installId = existing.installId ?? (enabled ? randomUUID() : undefined);
  const nextPrimary: Record<string, unknown> = {
    ...existingPrimary,
    telemetry: Boolean(enabled),
    ...(ownValue(existingPrimary, "enabled") === undefined ? {} : { enabled: Boolean(enabled) }),
    ...(installId === undefined ? {} : { installId }),
    updatedAt: new Date().toISOString()
  };
  writeJsonAtomic(telemetryFilePath(dir), nextPrimary);

  // Sync `~/.omega/config.json` only if it already exists with a boolean `telemetry` field.
  const legacyPath = legacyConfigFilePath(dir);
  const legacy = readJsonRecord(legacyPath);
  if (legacy !== undefined && legacy !== null && ownBoolean(legacy, "telemetry") !== undefined) {
    try {
      writeJsonAtomic(legacyPath, { ...legacy, telemetry: Boolean(enabled) });
    } catch {
      /* best-effort sync */
    }
  }

  return readOssTelemetryStatus(options);
}

/**
 * Return the anonymous persisted install UUID (`~/.omega/telemetry.json`).
 * Creates and persists a fresh random UUIDv4 only when `persist` is true.
 * Never derives an identifier from email, username, hostname, or repository name.
 */
export function getOrCreateOssInstallId(
  options: OssTelemetryConfigOptions = {},
  persist = true
): string {
  const dir = resolveOmegaTelemetryDir(options);
  const existing = readStoredConfig(dir);
  if (existing.installId !== undefined) return existing.installId;

  const freshId = randomUUID();
  if (!persist) return freshId;

  try {
    const existingPrimary = readJsonRecord(telemetryFilePath(dir));
    if (existingPrimary === null) return freshId; // never replace a file that may say off
    writeJsonAtomic(telemetryFilePath(dir), {
      ...existingPrimary,
      installId: freshId,
      updatedAt: new Date().toISOString()
    });
  } catch {
    /* read-only or restricted home directory: fall back to ephemeral UUIDv4 */
  }
  return freshId;
}
