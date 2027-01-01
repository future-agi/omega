import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { mayClose } from "./chat/omega-dir.js";

export const DEFAULT_GATEWAY_URL = "https://gateway.futureagi.com";
export const GATEWAY_AUTH_FILENAME = "auth.json";

export interface GatewayAuthUserProfile {
  readonly id: string;
  readonly email: string;
  readonly name: string;
}

export interface GatewayAuthOrgProfile {
  readonly id: string;
  readonly name: string;
  readonly plan: string;
}

/** Effective monthly credit ceiling returned by the Gateway billing contract. */
export interface GatewayMonthlyQuota {
  readonly ceilingUsd: number;
  readonly spentUsd: number;
  readonly remainingUsd: number;
  readonly source: string;
  readonly warning: boolean;
}

export interface StoredGatewayAuth {
  readonly version: 1;
  readonly gatewayUrl: string;
  /**
   * Omega auth server origin hosting `/v1/auth/device/*`, `/v1/auth/token/refresh`, and `/v1/auth/logout`.
   * Stored separately from `gatewayUrl` (the inference gateway) so subsequent `omega login` and token
   * refreshes always target the auth server. Optional for backwards compatibility with older auth files
   * (falls back to `gatewayUrl`).
   */
  readonly authUrl?: string;
  readonly authMode: "device" | "api_key";
  /** Stored strictly on disk with `0600` permissions; never echoed or printed to stdout/stderr/logs. */
  readonly accessToken: string;
  /** Single-use rotating refresh token bound to `deviceId`; stored `0600` on disk, never echoed or printed. */
  readonly refreshToken?: string;
  /** Stable device identifier bound to `refreshToken`. */
  readonly deviceId?: string;
  /** Optional server-tracked refresh token family identifier. */
  readonly familyId?: string;
  readonly user: GatewayAuthUserProfile;
  readonly org: GatewayAuthOrgProfile;
  readonly defaultModel?: string;
  readonly cachedBalanceUsd?: number;
  readonly cachedMonthlySpendUsd?: number | undefined;
  readonly monthlyQuota?: GatewayMonthlyQuota;
  readonly topUpUrl?: string;
  readonly savedAt: string;
  readonly expiresAt?: string;
  readonly refreshExpiresAt?: string;
}

/** Display-safe projection of {@link StoredGatewayAuth} that NEVER contains `accessToken` or `refreshToken`. */
export interface PublicGatewayAuthSummary {
  readonly authenticated: true;
  readonly gatewayUrl: string;
  readonly authUrl?: string;
  readonly authMode: "device" | "api_key";
  readonly deviceId?: string;
  readonly user: GatewayAuthUserProfile;
  readonly org: GatewayAuthOrgProfile;
  readonly defaultModel?: string;
  readonly cachedBalanceUsd?: number;
  readonly cachedMonthlySpendUsd?: number;
  readonly monthlyQuota?: GatewayMonthlyQuota;
  readonly topUpUrl?: string;
  readonly savedAt: string;
  readonly expiresAt?: string;
  readonly refreshExpiresAt?: string;
}

export function resolveGatewayAuthDir(env: NodeJS.ProcessEnv = process.env): string {
  const omegaHome = env["OMEGA_HOME"]?.trim();
  if (omegaHome) return path.resolve(omegaHome);
  const home = env["HOME"]?.trim() || env["USERPROFILE"]?.trim() || os.homedir();
  return path.join(path.resolve(home), ".omega");
}

export function resolveGatewayAuthPath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(resolveGatewayAuthDir(env), GATEWAY_AUTH_FILENAME);
}

export function normalizeGatewayUrl(raw: string | undefined): string {
  const trimmed = (raw ?? "").trim().replace(/\/+$/u, "");
  if (!trimmed) return DEFAULT_GATEWAY_URL;
  // Strip trailing `/v1` if user passed `https://host/v1` so endpoints always compose cleanly.
  return trimmed.endsWith("/v1") ? trimmed.slice(0, -3) : trimmed;
}

export function gatewayCompletionsBaseUrl(gatewayUrl: string): string {
  return `${normalizeGatewayUrl(gatewayUrl)}/v1`;
}

/**
 * Resolve the Omega auth server origin for a stored login (falling back to `gatewayUrl` for older
 * `~/.omega/auth.json` files that predate separate `authUrl` persistence).
 */
export function resolveGatewayAuthUrl(
  auth: Pick<StoredGatewayAuth, "authUrl" | "gatewayUrl"> | undefined
): string {
  if (auth === undefined) return DEFAULT_GATEWAY_URL;
  return normalizeGatewayUrl(auth.authUrl ?? auth.gatewayUrl);
}

/** Strip secrets completely so no CLI output, JSON receipt, or TUI frame can ever leak `accessToken` or `refreshToken`. */
export function redactGatewayAuth(auth: StoredGatewayAuth): PublicGatewayAuthSummary {
  return {
    authenticated: true,
    gatewayUrl: auth.gatewayUrl,
    ...(auth.authUrl !== undefined ? { authUrl: auth.authUrl } : {}),
    authMode: auth.authMode,
    ...(auth.deviceId !== undefined ? { deviceId: auth.deviceId } : {}),
    user: auth.user,
    org: auth.org,
    ...(auth.defaultModel !== undefined ? { defaultModel: auth.defaultModel } : {}),
    ...(auth.cachedBalanceUsd !== undefined ? { cachedBalanceUsd: auth.cachedBalanceUsd } : {}),
    ...(auth.cachedMonthlySpendUsd !== undefined ? { cachedMonthlySpendUsd: auth.cachedMonthlySpendUsd } : {}),
    ...(auth.monthlyQuota !== undefined ? { monthlyQuota: auth.monthlyQuota } : {}),
    ...(auth.topUpUrl !== undefined ? { topUpUrl: auth.topUpUrl } : {}),
    savedAt: auth.savedAt,
    ...(auth.expiresAt !== undefined ? { expiresAt: auth.expiresAt } : {}),
    ...(auth.refreshExpiresAt !== undefined ? { refreshExpiresAt: auth.refreshExpiresAt } : {})
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function ownProp(obj: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(obj, key) ? obj[key] : undefined;
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Persist Future AGI Gateway credentials atomically to `~/.omega/auth.json` with strict `0600`
 * permissions (and a `0700` parent directory when that is Omega's own). Never prints or logs the token.
 */
export function saveGatewayAuth(
  auth: Omit<StoredGatewayAuth, "version" | "savedAt" | "gatewayUrl"> & {
    readonly gatewayUrl: string;
    readonly savedAt?: string;
  },
  env: NodeJS.ProcessEnv = process.env
): string {
  const filePath = resolveGatewayAuthPath(env);
  const dir = path.dirname(filePath);
  const made = mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    if (mayClose(dir, made)) chmodSync(dir, 0o700);
  } catch {
    // Best-effort on non-POSIX filesystems.
  }

  let existingMultiProvider: Record<string, unknown> = {};
  if (existsSync(filePath)) {
    try {
      const prev: unknown = JSON.parse(readFileSync(filePath, "utf8"));
      if (isRecord(prev)) {
        if (typeof prev["schemaVersion"] === "number") existingMultiProvider["schemaVersion"] = prev["schemaVersion"];
        if (typeof prev["activeProvider"] === "string") existingMultiProvider["activeProvider"] = prev["activeProvider"];
        if (isRecord(prev["providers"])) existingMultiProvider["providers"] = { ...prev["providers"] };
      }
    } catch {
      existingMultiProvider = {};
    }
  }

  const normalizedAuthUrl = nonEmptyString(auth.authUrl) !== undefined ? normalizeGatewayUrl(auth.authUrl) : undefined;
  const normalizedRefreshToken = nonEmptyString(auth.refreshToken);
  const normalizedDeviceId = nonEmptyString(auth.deviceId);
  const normalizedFamilyId = nonEmptyString(auth.familyId);
  const normalizedExpiresAt = nonEmptyString(auth.expiresAt);
  const normalizedRefreshExpiresAt = nonEmptyString(auth.refreshExpiresAt);

  const record: StoredGatewayAuth = {
    version: 1,
    gatewayUrl: normalizeGatewayUrl(auth.gatewayUrl),
    ...(normalizedAuthUrl !== undefined ? { authUrl: normalizedAuthUrl } : {}),
    authMode: auth.authMode,
    accessToken: auth.accessToken.trim(),
    ...(normalizedRefreshToken !== undefined ? { refreshToken: normalizedRefreshToken } : {}),
    ...(normalizedDeviceId !== undefined ? { deviceId: normalizedDeviceId } : {}),
    ...(normalizedFamilyId !== undefined ? { familyId: normalizedFamilyId } : {}),
    user: auth.user,
    org: auth.org,
    ...(auth.defaultModel !== undefined ? { defaultModel: auth.defaultModel } : {}),
    ...(auth.cachedBalanceUsd !== undefined ? { cachedBalanceUsd: auth.cachedBalanceUsd } : {}),
    ...(auth.cachedMonthlySpendUsd !== undefined ? { cachedMonthlySpendUsd: auth.cachedMonthlySpendUsd } : {}),
    ...(auth.monthlyQuota !== undefined ? { monthlyQuota: auth.monthlyQuota } : {}),
    ...(auth.topUpUrl !== undefined ? { topUpUrl: auth.topUpUrl } : {}),
    savedAt: auth.savedAt ?? new Date().toISOString(),
    ...(normalizedExpiresAt !== undefined ? { expiresAt: normalizedExpiresAt } : {}),
    ...(normalizedRefreshExpiresAt !== undefined ? { refreshExpiresAt: normalizedRefreshExpiresAt } : {})
  };

  const mergedProviders = isRecord(existingMultiProvider["providers"])
    ? {
        ...existingMultiProvider["providers"],
        "future-agi": {
          provider: "future-agi",
          label: "Future AGI Gateway",
          authMethod: record.authMode === "api_key" ? "api_key" : "oauth_device",
          accessToken: record.accessToken,
          ...(record.refreshToken !== undefined ? { refreshToken: record.refreshToken } : {}),
          ...(record.authUrl !== undefined ? { tokenEndpoint: `${record.authUrl}/v1/auth/token/refresh` } : {}),
          baseUrl: record.gatewayUrl,
          accountLabel: record.user.email,
          orgName: record.org.name,
          plan: record.org.plan,
          ...(record.expiresAt !== undefined ? { expiresAt: record.expiresAt } : {}),
          connectedAt: record.savedAt,
          updatedAt: record.savedAt
        }
      }
    : undefined;

  const diskPayload = mergedProviders
    ? {
        ...record,
        schemaVersion: 2,
        activeProvider: existingMultiProvider["activeProvider"] ?? "future-agi",
        providers: mergedProviders
      }
    : record;

  const tmpPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmpPath, `${JSON.stringify(diskPayload, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    chmodSync(tmpPath, 0o600); renameSync(tmpPath, filePath);
  } catch (error) { rmSync(tmpPath, { force: true }); throw error; } // it has keys in it
  chmodSync(filePath, 0o600);
  return filePath;
}

/**
 * Strictly read `~/.omega/auth.json` for gateway credentials.
 * Returns `undefined` when the file is absent or contains a valid non-gateway document,
 * and throws when the file exists but cannot be read or parsed.
 */
export function loadGatewayAuthStrict(env: NodeJS.ProcessEnv = process.env): StoredGatewayAuth | undefined {
  const filePath = resolveGatewayAuthPath(env);
  if (!existsSync(filePath)) return undefined;
  const raw = readFileSync(filePath, "utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw new Error("not valid JSON");
    }
    throw error;
  }
  if (!isRecord(parsed)) {
    throw new Error("Expected a JSON object in auth store.");
  }
  if (ownProp(parsed, "version") !== 1) return undefined;
  const rawAccessToken = ownProp(parsed, "accessToken");
  const rawGatewayUrl = ownProp(parsed, "gatewayUrl");
  const accessToken = typeof rawAccessToken === "string" ? rawAccessToken.trim() : "";
  const gatewayUrl = typeof rawGatewayUrl === "string" ? normalizeGatewayUrl(rawGatewayUrl) : "";
  if (!accessToken || !gatewayUrl) return undefined;
  const rawAuthUrl = nonEmptyString(ownProp(parsed, "authUrl"));
  const authUrl = rawAuthUrl !== undefined ? normalizeGatewayUrl(rawAuthUrl) : undefined;
  const refreshToken = nonEmptyString(ownProp(parsed, "refreshToken"));
  const deviceId = nonEmptyString(ownProp(parsed, "deviceId"));
  const familyId = nonEmptyString(ownProp(parsed, "familyId"));
  const expiresAt = nonEmptyString(ownProp(parsed, "expiresAt"));
  const refreshExpiresAt = nonEmptyString(ownProp(parsed, "refreshExpiresAt"));
  const rawUser = ownProp(parsed, "user");
  const rawOrg = ownProp(parsed, "org");
  const userObj = isRecord(rawUser) ? rawUser : {};
  const orgObj = isRecord(rawOrg) ? rawOrg : {};
  const rawDefaultModel = nonEmptyString(ownProp(parsed, "defaultModel"));
  const rawCachedBalance = ownProp(parsed, "cachedBalanceUsd");
  const rawCachedSpend = ownProp(parsed, "cachedMonthlySpendUsd");
  const rawMonthlyQuota = ownProp(parsed, "monthlyQuota");
  const rawTopUpUrl = ownProp(parsed, "topUpUrl");
  const rawSavedAt = ownProp(parsed, "savedAt");
  return {
    version: 1,
    gatewayUrl,
    ...(authUrl !== undefined ? { authUrl } : {}),
    authMode: ownProp(parsed, "authMode") === "api_key" ? "api_key" : "device",
    accessToken,
    ...(refreshToken !== undefined ? { refreshToken } : {}),
    ...(deviceId !== undefined ? { deviceId } : {}),
    ...(familyId !== undefined ? { familyId } : {}),
    user: {
      id: typeof ownProp(userObj, "id") === "string" ? (ownProp(userObj, "id") as string) : "usr_unknown",
      email: typeof ownProp(userObj, "email") === "string" ? (ownProp(userObj, "email") as string) : "unknown@example.com",
      name: typeof ownProp(userObj, "name") === "string" ? (ownProp(userObj, "name") as string) : "Future AGI User"
    },
    org: {
      id: typeof ownProp(orgObj, "id") === "string" ? (ownProp(orgObj, "id") as string) : "org_default",
      name: typeof ownProp(orgObj, "name") === "string" ? (ownProp(orgObj, "name") as string) : "Workspace",
      plan: typeof ownProp(orgObj, "plan") === "string" ? (ownProp(orgObj, "plan") as string) : "developer"
    },
    ...(rawDefaultModel !== undefined ? { defaultModel: rawDefaultModel } : {}),
    ...(typeof rawCachedBalance === "number" && Number.isFinite(rawCachedBalance)
      ? { cachedBalanceUsd: rawCachedBalance }
      : {}),
    ...(typeof rawCachedSpend === "number" && Number.isFinite(rawCachedSpend)
      ? { cachedMonthlySpendUsd: rawCachedSpend }
      : {}),
    ...(isRecord(rawMonthlyQuota) &&
    typeof ownProp(rawMonthlyQuota, "ceilingUsd") === "number" && Number.isFinite(ownProp(rawMonthlyQuota, "ceilingUsd") as number) &&
    typeof ownProp(rawMonthlyQuota, "spentUsd") === "number" && Number.isFinite(ownProp(rawMonthlyQuota, "spentUsd") as number) &&
    typeof ownProp(rawMonthlyQuota, "remainingUsd") === "number" && Number.isFinite(ownProp(rawMonthlyQuota, "remainingUsd") as number) &&
    typeof ownProp(rawMonthlyQuota, "source") === "string" &&
    typeof ownProp(rawMonthlyQuota, "warning") === "boolean"
      ? { monthlyQuota: rawMonthlyQuota as unknown as GatewayMonthlyQuota }
      : {}),
    ...(typeof rawTopUpUrl === "string" ? { topUpUrl: rawTopUpUrl } : {}),
    savedAt: typeof rawSavedAt === "string" ? rawSavedAt : new Date().toISOString(),
    ...(expiresAt !== undefined ? { expiresAt } : {}),
    ...(refreshExpiresAt !== undefined ? { refreshExpiresAt } : {})
  };
}

/** Read `~/.omega/auth.json` if present and well-formed, or `undefined`. Never throws on missing/corrupt files. */
export function loadGatewayAuth(env: NodeJS.ProcessEnv = process.env): StoredGatewayAuth | undefined {
  try {
    return loadGatewayAuthStrict(env);
  } catch {
    return undefined;
  }
}

/** Update cached balance / default model on disk without disturbing `0600` permissions or token. */
export function updateStoredGatewayBalance(
  updates: { readonly balanceUsd?: number; readonly monthlySpendUsd?: number | undefined; readonly monthlyQuota?: GatewayMonthlyQuota; readonly defaultModel?: string },
  env: NodeJS.ProcessEnv = process.env
): void {
  const existing = loadGatewayAuth(env);
  if (!existing) return;
  saveGatewayAuth(
    {
      ...existing,
      ...(updates.balanceUsd !== undefined ? { cachedBalanceUsd: updates.balanceUsd } : {}),
      ...(updates.monthlySpendUsd !== undefined ? { cachedMonthlySpendUsd: updates.monthlySpendUsd } : {}),
      ...(updates.monthlyQuota !== undefined ? { monthlyQuota: updates.monthlyQuota } : {}),
      ...(updates.defaultModel !== undefined ? { defaultModel: updates.defaultModel } : {})
    },
    env
  );
}

/** Delete `~/.omega/auth.json`. Returns true if a file was removed. */
export function clearGatewayAuth(env: NodeJS.ProcessEnv = process.env): boolean {
  const filePath = resolveGatewayAuthPath(env);
  if (!existsSync(filePath)) return false;
  try {
    unlinkSync(filePath);
    return true;
  } catch {
    return false;
  }
}

/** Inspect file permissions on `~/.omega/auth.json` (returns octal mode e.g. `0o600` or `undefined`). */
export function gatewayAuthFileMode(env: NodeJS.ProcessEnv = process.env): number | undefined {
  const filePath = resolveGatewayAuthPath(env);
  if (!existsSync(filePath)) return undefined;
  return statSync(filePath).mode & 0o777;
}
