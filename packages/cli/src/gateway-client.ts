import { randomUUID } from "node:crypto";
import { closeSync, mkdirSync, openSync, writeSync } from "node:fs";
import { readFile, stat, unlink } from "node:fs/promises";
import path from "node:path";
import {
  loadGatewayAuth,
  normalizeGatewayUrl,
  resolveGatewayAuthPath,
  resolveGatewayAuthUrl,
  saveGatewayAuth,
  type GatewayAuthOrgProfile,
  type GatewayAuthUserProfile,
  type GatewayMonthlyQuota,
  type StoredGatewayAuth
} from "./gateway-auth-store.js";
import { removeGatewayCredentialOnly, scrubAuthKeyringBackup } from "./auth/keyring.js";
import { FUTURE_AGI_TOPUP_URL } from "./auth/plans.js";
import { savedGatewayLoginRefusal } from "./gateway-rules.js";

export interface GatewayDeviceStartResponse {
  readonly deviceCode: string;
  readonly userCode: string;
  readonly verificationUri: string;
  readonly verificationUriComplete?: string;
  readonly expiresIn: number;
  readonly interval: number;
}

export type GatewayDevicePollResponse =
  | { readonly status: "authorization_pending"; readonly interval: number }
  | { readonly status: "expired"; readonly error?: string }
  | { readonly status: "invalid"; readonly error?: string }
  | {
      readonly status: "device_limit_exceeded";
      readonly error?: string;
      readonly message?: string;
      readonly activeDevices?: number;
      readonly maxDevices?: number;
    }
  | {
      readonly status: "approved";
      readonly accessToken: string;
      readonly refreshToken?: string;
      readonly deviceId?: string;
      readonly familyId?: string;
      readonly generation?: number;
      readonly tokenType: string;
      readonly expiresIn?: number;
      readonly expiresAt?: string;
      readonly refreshExpiresIn?: number;
      readonly refreshExpiresAt?: string;
      readonly user: GatewayAuthUserProfile;
      readonly org: GatewayAuthOrgProfile;
      readonly scopes?: readonly string[];
      readonly balanceUsd?: number;
      readonly monthlySpendUsd?: number;
      readonly monthlyLimitUsd?: number;
      readonly monthlyLimitSource?: string;
      readonly plan?: string;
      /** Omega server origin hosting `/v1/auth/device/*` and `/v1/auth/token/refresh`. */
      readonly authUrl?: string;
      /** Inference gateway URL (may also arrive as `inferenceUrl`). */
      readonly gatewayUrl?: string;
      readonly inferenceUrl?: string;
    };

export interface GatewayTokenRefreshResponse {
  readonly accessToken: string;
  readonly refreshToken?: string;
  readonly tokenType: string;
  readonly expiresIn?: number;
  readonly expiresAt?: string;
  readonly refreshExpiresIn?: number;
  readonly refreshExpiresAt?: string;
  readonly deviceId?: string;
  readonly familyId?: string;
  readonly generation?: number;
  readonly user?: GatewayAuthUserProfile;
  readonly org?: GatewayAuthOrgProfile;
  readonly scopes?: readonly string[];
  readonly authUrl?: string;
  readonly gatewayUrl?: string;
  readonly inferenceUrl?: string;
}

/** Pre-expiry skew window (60 seconds) for automatic rotating device-token refresh. */
export const GATEWAY_TOKEN_REFRESH_SKEW_MS = 60_000;

/** Default stale-lock expiry (30 seconds) for cross-process refresh lockfiles. */
export const GATEWAY_REFRESH_LOCK_STALE_MS = 30_000;

/** Default maximum wait (10 seconds) for a sibling CLI process holding the refresh lock. */
export const GATEWAY_REFRESH_LOCK_WAIT_MS = 10_000;

export interface GatewayTokenRefreshErrorOptions {
  readonly code?: string;
  readonly familyRevoked?: boolean;
  readonly familyId?: string;
}

/** Typed failure from `POST <authUrl>/v1/auth/token/refresh`; never carries secret material. */
export class GatewayTokenRefreshError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly familyRevoked: boolean;
  readonly familyId?: string;

  constructor(status: number, message: string, options: GatewayTokenRefreshErrorOptions = {}) {
    super(message);
    this.name = "GatewayTokenRefreshError";
    this.status = status;
    if (options.code !== undefined) this.code = options.code;
    this.familyRevoked = options.familyRevoked === true;
    if (options.familyId !== undefined) this.familyId = options.familyId;
  }
}

/** True when `error` indicates refresh-token reuse or family revocation. */
export function isGatewayTokenFamilyRevokedError(error: unknown): boolean {
  if (error instanceof GatewayTokenRefreshError && error.familyRevoked) return true;
  return readAuthRefreshFailure(error)?.familyRevoked === true;
}

/** True when an ISO `expiresAt` instant is within `skewMs` of `nowMs` (or already past). */
export function isGatewayTokenExpiringSoon(
  expiresAt: string | undefined,
  nowMs = Date.now(),
  skewMs = GATEWAY_TOKEN_REFRESH_SKEW_MS
): boolean {
  if (expiresAt === undefined) return false;
  const parsed = Date.parse(expiresAt);
  if (!Number.isFinite(parsed)) return false;
  return parsed - nowMs <= skewMs;
}

export interface GatewayWhoamiResponse {
  readonly authenticated: true;
  readonly kind: string;
  readonly user: GatewayAuthUserProfile;
  readonly org: GatewayAuthOrgProfile;
  readonly plan: string;
  readonly balanceUsd: number;
  readonly monthlySpendUsd: number;
  /** Effective monthly ceiling after the Gateway applies plan/workspace/key caps. */
  readonly monthlyLimitUsd?: number;
  readonly monthlyLimitSource?: string;
  readonly topUpUrl?: string;
  readonly scopes?: readonly string[];
  readonly expiresAt?: string;
  readonly gatewayUrl?: string;
  readonly bundleStatus?: OmegaBillingBundleStatus;
}

export interface GatewayCreditTransactionView {
  readonly id: string;
  /** Such as "topup" or "usage"; any other word of the gateway is kept. */
  readonly type: string;
  readonly amountUsd: number;
  /** Absent when the gateway does not say it. */
  readonly balanceAfterUsd?: number;
  readonly createdAt: string;
  readonly model?: string;
  readonly promptTokens?: number;
  readonly completionTokens?: number;
  readonly note?: string;
}

export interface GatewayCreditsResponse {
  readonly orgId: string;
  /** Empty when the gateway does not say it. */
  readonly plan: string;
  readonly currency: string;
  readonly balanceUsd: number;
  /** Absent when the gateway does not say it. */
  readonly monthlySpendUsd?: number;
  /** Effective monthly ceiling, if the Gateway exposes plan/workspace/key caps. */
  readonly monthlyLimitUsd?: number;
  readonly monthlyLimitSource?: string;
  readonly reservedUsd?: number;
  readonly topUpUrl: string;
  readonly transactions: readonly GatewayCreditTransactionView[];
  readonly bundleStatus?: OmegaBillingBundleStatus;
}

export interface GatewayCatalogModel {
  readonly id: string;
  readonly provider: string;
  readonly displayName?: string;
  readonly contextWindow?: number;
  readonly pricing?: {
    readonly inputPerM: number;
    readonly outputPerM: number;
  };
  readonly capabilities?: readonly string[];
  readonly description?: string;
  readonly tierBadge?: OmegaModelTierBadge;
  readonly tierBadgeLabel?: string;
  readonly zdrVerified?: boolean;
}

export interface GatewayCatalogTool {
  readonly id: string;
  readonly name: string;
  readonly connector: string;
  readonly category: string;
  readonly description: string;
}

export interface GatewayClientOptions {
  readonly gatewayUrl: string;
  /** Optional Omega auth server origin (when distinct from the inference `gatewayUrl`). */
  readonly authUrl?: string;
  readonly accessToken?: string;
  readonly fetchImpl?: typeof fetch;
}

/** A request with the saved login, which the company's rules may forbid. */
export interface SavedLoginOptions extends GatewayClientOptions {
  /** The environment of the command or the chat. It names the organization, also that of `omega chat --org`. */
  readonly env: NodeJS.ProcessEnv;
}

/** The managed settings do not permit the login: nothing was sent. The message says so to the person. */
export class GatewayLoginForbiddenError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GatewayLoginForbiddenError";
  }
}

/** The headers of every request but those of a login and a logout. */
function savedLoginHeaders({ accessToken, env }: SavedLoginOptions): Record<string, string> {
  const refusal = accessToken ? savedGatewayLoginRefusal(env) : undefined;
  if (refusal !== undefined) throw new GatewayLoginForbiddenError(refusal);
  return authHeaders(accessToken);
}

function authHeaders(accessToken?: string): Record<string, string> {
  return accessToken ? { authorization: `Bearer ${accessToken}` } : {};
}

const DEFAULT_TOP_UP_URL = FUTURE_AGI_TOPUP_URL;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function ownProp(obj: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(obj, key) ? obj[key] : undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function asNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim().length > 0) {
    const parsed = Number(value.trim());
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function unwrapEnvelope(body: unknown): Record<string, unknown> | undefined {
  if (!isRecord(body)) return undefined;
  const data = ownProp(body, "data");
  if (isRecord(data)) return data;
  const result = ownProp(body, "result");
  if (isRecord(result)) return result;
  return body;
}

function balanceUsdFromCallerKey(data: Record<string, unknown>): number {
  const credits = ownProp(data, "credits");
  if (isRecord(credits)) {
    const direct = asNumber(ownProp(credits, "balance_usd")) ?? asNumber(ownProp(credits, "balanceUsd"));
    if (direct !== undefined) return direct;
    const micros = asNumber(ownProp(credits, "balance_micros")) ?? asNumber(ownProp(credits, "balanceMicros"));
    if (micros !== undefined) return micros / 1_000_000;
  }
  return asNumber(ownProp(data, "balance_usd")) ?? asNumber(ownProp(data, "balanceUsd")) ?? 0;
}

type MonthlyLimitDetails = Readonly<{ limitUsd: number; source: string }>;

function monthlyLimitFromRecord(data: Record<string, unknown>): MonthlyLimitDetails | undefined {
  const candidates: MonthlyLimitDetails[] = [];
  const add = (value: unknown, source: string): void => {
    const limitUsd = asNumber(value);
    if (limitUsd !== undefined && limitUsd >= 0) candidates.push({ limitUsd, source });
  };
  const addRecord = (value: unknown, source: string, keys: readonly string[]): void => {
    if (!isRecord(value)) return;
    for (const key of keys) {
      const candidate = asNumber(ownProp(value, key));
      if (candidate !== undefined) {
        add(candidate, source);
        return;
      }
    }
  };

  const explicitSource = asString(ownProp(data, "monthly_limit_source")) ?? asString(ownProp(data, "monthlyLimitSource"));
  add(ownProp(data, "monthly_limit_usd"), explicitSource ?? "monthly cap");
  add(ownProp(data, "monthlyLimitUsd"), explicitSource ?? "monthly cap");
  add(ownProp(data, "monthly_spend_limit_usd"), "workspace cap");
  add(ownProp(data, "monthlySpendLimitUsd"), "workspace cap");
  add(ownProp(data, "monthly_cap_usd"), "workspace cap");
  add(ownProp(data, "monthlyCapUsd"), "workspace cap");
  const topLevelCents = asNumber(ownProp(data, "monthly_console_allowance_usd_cents")) ?? asNumber(ownProp(data, "monthlyConsoleAllowanceUsdCents"));
  if (topLevelCents !== undefined && topLevelCents >= 0) candidates.push({ limitUsd: topLevelCents / 100, source: "plan allowance" });
  const plan = ownProp(data, "plan");
  addRecord(plan, "plan allowance", ["monthly_console_allowance_usd", "monthlyAllowanceUsd", "monthly_limit_usd", "monthlyLimitUsd"]);
  if (isRecord(plan)) {
    const cents = asNumber(ownProp(plan, "monthly_console_allowance_usd_cents")) ?? asNumber(ownProp(plan, "monthlyConsoleAllowanceUsdCents"));
    if (cents !== undefined && cents >= 0) candidates.push({ limitUsd: cents / 100, source: "plan allowance" });
  }
  const org = ownProp(data, "organization") ?? ownProp(data, "org");
  for (const [value, source] of [[ownProp(data, "personal"), "personal cap"], [ownProp(data, "account"), "personal cap"], [ownProp(data, "user"), "personal cap"]] as const) {
    addRecord(value, source, ["monthly_spend_limit_usd", "monthlySpendLimitUsd", "monthly_cap_usd", "monthlyCapUsd"]);
  }
  if (isRecord(org)) {
    add(ownProp(org, "monthly_spend_limit_usd"), "workspace cap");
    add(ownProp(org, "monthlySpendLimitUsd"), "workspace cap");
    const settings = ownProp(org, "settings");
    if (isRecord(settings)) {
      add(ownProp(settings, "monthly_spend_limit_usd"), "workspace cap");
      add(ownProp(settings, "monthlySpendLimitUsd"), "workspace cap");
    }
  }
  const gateway = ownProp(data, "gateway");
  addRecord(gateway, "workspace cap", ["monthly_limit_usd", "monthlyLimitUsd", "monthly_spend_limit_usd", "monthlySpendLimitUsd"]);
  const budget = ownProp(data, "budget");
  if (isRecord(budget)) {
    const period = (asString(ownProp(budget, "period")) ?? "monthly").toLowerCase();
    if (period === "month" || period === "monthly") {
      addRecord(budget, "Gateway budget", ["limit_usd", "limitUsd"]);
      const micros = asNumber(ownProp(budget, "limit_micros")) ?? asNumber(ownProp(budget, "limitMicros"));
      if (micros !== undefined && micros >= 0) candidates.push({ limitUsd: micros / 1_000_000, source: "Gateway budget" });
    }
  }
  return candidates.length > 0
    ? candidates.reduce((lowest, candidate) => candidate.limitUsd < lowest.limitUsd ? candidate : lowest)
    : undefined;
}

/** Convert a server-reported monthly ceiling and spend into one display-safe quota row. */
export function gatewayMonthlyQuota(
  limitUsd: number | undefined,
  spentUsd: number | undefined,
  source = "monthly cap"
): GatewayMonthlyQuota | undefined {
  if (limitUsd === undefined || !Number.isFinite(limitUsd) || limitUsd < 0) return undefined;
  const spent = spentUsd !== undefined && Number.isFinite(spentUsd) ? Math.max(0, spentUsd) : 0;
  const remaining = Math.max(0, limitUsd - spent);
  return {
    ceilingUsd: limitUsd,
    spentUsd: spent,
    remainingUsd: remaining,
    source,
    warning: remaining === 0 || (limitUsd > 0 && remaining / limitUsd <= 0.1)
  };
}

function monthlyFields(details: MonthlyLimitDetails | undefined): Pick<GatewayWhoamiResponse, "monthlyLimitUsd" | "monthlyLimitSource"> {
  return details === undefined
    ? {}
    : { monthlyLimitUsd: details.limitUsd, monthlyLimitSource: details.source };
}

function bundleStatusField(
  data: Record<string, unknown>
): { readonly bundleStatus?: OmegaBillingBundleStatus } {
  const candidate =
    ownProp(data, "bundleStatus") ?? ownProp(data, "bundle_status") ?? ownProp(data, "bundle") ?? data;
  const parsed = parseOmegaBillingBundleStatus(candidate);
  return parsed !== undefined ? { bundleStatus: parsed } : {};
}

function mapCallerKeyToWhoami(body: unknown, base: string): GatewayWhoamiResponse | undefined {
  const data = unwrapEnvelope(body);
  if (!data) return undefined;
  const id = asString(ownProp(data, "id"));
  const keyPrefix = asString(ownProp(data, "key_prefix"));
  const status = asString(ownProp(data, "status"));
  // Recognize real agentcc-gateway GET /v1/key payload shape.
  if (!id && !keyPrefix && !status) return undefined;
  const owner = asString(ownProp(data, "owner"));
  const keyName = asString(ownProp(data, "name"));
  const orgId = asString(ownProp(data, "org_id")) ?? "org_default";
  const orgName = asString(ownProp(data, "org_name")) ?? orgId;
  const isManaged = ownProp(data, "is_managed") === true;
  const keyType = asString(ownProp(data, "key_type")) ?? "api_key";
  const plan = asString(ownProp(data, "plan")) ?? (isManaged ? "managed" : keyType);
  const balanceUsd = balanceUsdFromCallerKey(data);
  const monthlySpendUsd = asNumber(ownProp(data, "monthly_spend_usd")) ?? asNumber(ownProp(data, "monthlySpendUsd")) ?? 0;
  const monthlyLimit = monthlyLimitFromRecord(data);
  const rawScopes = ownProp(data, "allowed_models");
  const scopes = Array.isArray(rawScopes)
    ? rawScopes.filter((item): item is string => typeof item === "string")
    : undefined;
  const expiresAt = asString(ownProp(data, "expires_at")) ?? asString(ownProp(data, "expiresAt"));
  const email = owner && owner.includes("@") ? owner : (owner ?? keyName ?? `${keyPrefix ?? "gateway"}@futureagi.com`);
  const displayName = keyName ?? owner ?? "Future AGI Gateway Key";
  return {
    authenticated: true,
    kind: keyType,
    user: { id: id ?? "key_gateway", email, name: displayName },
    org: { id: orgId, name: orgName, plan },
    plan,
    balanceUsd,
    monthlySpendUsd,
    ...monthlyFields(monthlyLimit),
    topUpUrl: DEFAULT_TOP_UP_URL,
    ...(scopes !== undefined && scopes.length > 0 ? { scopes } : {}),
    ...(expiresAt !== undefined ? { expiresAt } : {}),
    ...bundleStatusField(data),
    gatewayUrl: base
  };
}

function mapCallerKeyToCredits(body: unknown): GatewayCreditsResponse | undefined {
  const data = unwrapEnvelope(body);
  if (!data) return undefined;
  const id = asString(ownProp(data, "id"));
  const keyPrefix = asString(ownProp(data, "key_prefix"));
  const status = asString(ownProp(data, "status"));
  if (!id && !keyPrefix && !status) return undefined;
  const orgId = asString(ownProp(data, "org_id")) ?? "org_default";
  const isManaged = ownProp(data, "is_managed") === true;
  const keyType = asString(ownProp(data, "key_type")) ?? "api_key";
  const plan = asString(ownProp(data, "plan")) ?? (isManaged ? "managed" : keyType);
  const budget = ownProp(data, "budget");
  const currency = (isRecord(budget) ? asString(ownProp(budget, "currency")) : undefined) ?? "USD";
  const balanceUsd = balanceUsdFromCallerKey(data);
  const monthlySpendUsd = asNumber(ownProp(data, "monthly_spend_usd")) ?? asNumber(ownProp(data, "monthlySpendUsd")) ?? 0;
  const monthlyLimit = monthlyLimitFromRecord(data);
  return {
    orgId,
    plan,
    currency,
    balanceUsd,
    monthlySpendUsd,
    ...monthlyFields(monthlyLimit),
    topUpUrl: DEFAULT_TOP_UP_URL,
    transactions: [],
    ...bundleStatusField(data)
  };
}

function mapDjangoUserInfoToWhoami(
  body: unknown,
  base: string,
  creditsSummary?: {
    readonly balanceUsd: number;
    readonly monthlySpendUsd: number;
    readonly plan?: string;
    readonly monthlyLimitUsd?: number;
    readonly monthlyLimitSource?: string;
  }
): GatewayWhoamiResponse | undefined {
  const data = unwrapEnvelope(body);
  if (!data) return undefined;
  const email = asString(ownProp(data, "email"));
  const id = asString(ownProp(data, "id")) ?? (typeof ownProp(data, "id") === "number" ? String(ownProp(data, "id")) : undefined);
  if (!email && !id) return undefined;
  const firstName = asString(ownProp(data, "first_name")) ?? "";
  const lastName = asString(ownProp(data, "last_name")) ?? "";
  const fullName = asString(ownProp(data, "full_name")) ?? ([firstName, lastName].filter(Boolean).join(" ") || email || "Future AGI User");
  const orgObj = ownProp(data, "organization");
  const orgRecord = isRecord(orgObj) ? orgObj : undefined;
  const orgId = (orgRecord ? asString(ownProp(orgRecord, "id")) : undefined) ?? "org_default";
  const orgName =
    (orgRecord ? asString(ownProp(orgRecord, "display_name")) ?? asString(ownProp(orgRecord, "name")) : undefined) ??
    "Future AGI";
  const plan = creditsSummary?.plan ?? asString(ownProp(data, "organization_role")) ?? "managed";
  return {
    authenticated: true,
    kind: "account",
    user: { id: id ?? "usr_account", email: email ?? "account@example.com", name: fullName },
    org: { id: orgId, name: orgName, plan },
    plan,
    balanceUsd: creditsSummary?.balanceUsd ?? 0,
    monthlySpendUsd: creditsSummary?.monthlySpendUsd ?? 0,
    ...(creditsSummary?.monthlyLimitUsd !== undefined ? { monthlyLimitUsd: creditsSummary.monthlyLimitUsd } : {}),
    ...(creditsSummary?.monthlyLimitSource !== undefined ? { monthlyLimitSource: creditsSummary.monthlyLimitSource } : {}),
    topUpUrl: DEFAULT_TOP_UP_URL,
    gatewayUrl: base
  };
}

/** The first of these fields that can be read, by its name in either spelling. */
function either<T>(row: Record<string, unknown>, read: (value: unknown) => T | undefined, ...names: readonly string[]): T | undefined {
  for (const name of names) {
    const value = read(ownProp(row, name));
    if (value !== undefined) return value;
  }
  return undefined;
}

/** The rows of the ledger as the screen can show them. One without an amount is left out; a field of the wrong kind too. */
function creditTransactions(rows: unknown): GatewayCreditTransactionView[] {
  const shown: GatewayCreditTransactionView[] = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    const amountUsd = isRecord(row) ? either(row, asNumber, "amountUsd", "amount_usd") : undefined;
    if (!isRecord(row) || amountUsd === undefined) continue;
    const view: Record<string, unknown> = {
      ...row,
      id: asString(ownProp(row, "id")) ?? `tx_${shown.length + 1}`,
      type: asString(ownProp(row, "type")) ?? (amountUsd >= 0 ? "topup" : "usage"),
      amountUsd,
      createdAt: either(row, asString, "createdAt", "created_at", "occurred_at") ?? ""
    };
    for (const key of ["model", "note"]) if (asString(ownProp(row, key)) === undefined) delete view[key];
    for (const [key, other] of [["balanceAfterUsd", "balance_after_usd"], ["promptTokens", "prompt_tokens"], ["completionTokens", "completion_tokens"]] as const) {
      const value = either(row, asNumber, key, other);
      if (value === undefined) delete view[key];
      else view[key] = value;
    }
    shown.push(view as unknown as GatewayCreditTransactionView);
  }
  return shown;
}

/** Undefined without a balance. */
function normalizeCreditsResponse(body: unknown): GatewayCreditsResponse | undefined {
  const data = unwrapEnvelope(body);
  if (!data) return undefined;
  const balanceUsd = asNumber(ownProp(data, "balanceUsd")) ?? asNumber(ownProp(data, "balance_usd"));
  const monthlySpendUsd = asNumber(ownProp(data, "monthlySpendUsd")) ?? asNumber(ownProp(data, "monthly_spend_usd"));
  const orgId = asString(ownProp(data, "orgId")) ?? asString(ownProp(data, "org_id"));
  const plan = asString(ownProp(data, "plan"));
  const currency = asString(ownProp(data, "currency"));
  if (balanceUsd === undefined) return undefined;
  const limit = monthlyLimitFromRecord(data);
  const reservedUsd = asNumber(ownProp(data, "reservedUsd"));
  return {
    orgId: orgId ?? "org_default",
    plan: plan ?? "",
    currency: currency ?? "USD",
    balanceUsd,
    ...(monthlySpendUsd !== undefined ? { monthlySpendUsd } : {}),
    ...monthlyFields(limit),
    ...(reservedUsd !== undefined ? { reservedUsd } : {}),
    topUpUrl: asString(ownProp(data, "topUpUrl")) ?? DEFAULT_TOP_UP_URL,
    transactions: creditTransactions(ownProp(data, "transactions")),
    ...bundleStatusField(data)
  };
}

function mapDjangoManagedCredits(
  body: unknown,
  entriesBody?: unknown
): GatewayCreditsResponse | undefined {
  const data = unwrapEnvelope(body);
  if (!data) return undefined;
  const availableUsd = asNumber(ownProp(data, "available_usd"));
  const settledSpendUsd = asNumber(ownProp(data, "settled_spend_usd"));
  const gatewayObj = ownProp(data, "gateway");
  const gatewayRec = isRecord(gatewayObj) ? gatewayObj : undefined;
  const gwAvailable = gatewayRec ? asNumber(ownProp(gatewayRec, "available_usd")) : undefined;
  const gwSpent = gatewayRec ? asNumber(ownProp(gatewayRec, "spent_usd")) : undefined;
  const gwHeld = gatewayRec ? asNumber(ownProp(gatewayRec, "held_usd")) : undefined;
  const monthlyLimit = monthlyLimitFromRecord(data);
  if (availableUsd === undefined && gwAvailable === undefined && ownProp(data, "enabled") === undefined) {
    return undefined;
  }
  const enabled = ownProp(data, "enabled") === true;
  const transactions: GatewayCreditTransactionView[] = [];
  const entriesContainer = unwrapEnvelope(entriesBody);
  const rawItems = entriesContainer
    ? ownProp(entriesContainer, "entries") ?? ownProp(entriesContainer, "results") ?? (Array.isArray(entriesBody) ? entriesBody : undefined)
    : Array.isArray(entriesBody)
      ? entriesBody
      : undefined;
  if (Array.isArray(rawItems)) {
    for (const item of rawItems) {
      if (!isRecord(item)) continue;
      const amount = asNumber(ownProp(item, "amount_usd")) ?? 0;
      const kind = asString(ownProp(item, "kind")) ?? (amount >= 0 ? "topup" : "usage");
      const model = asString(ownProp(item, "model"));
      const provider = asString(ownProp(item, "provider"));
      transactions.push({
        id: asString(ownProp(item, "id")) ?? `tx_${transactions.length + 1}`,
        type: amount >= 0 ? "topup" : "usage",
        amountUsd: amount,
        balanceAfterUsd: availableUsd ?? gwAvailable ?? 0,
        createdAt: asString(ownProp(item, "occurred_at")) ?? new Date(0).toISOString(),
        ...(model !== undefined ? { model } : {}),
        ...(provider !== undefined && model === undefined ? { note: `${kind} (${provider})` } : { note: kind })
      });
    }
  }
  return {
    orgId: asString(ownProp(data, "org_id")) ?? "org_default",
    plan: enabled ? "managed" : "free",
    currency: "USD",
    balanceUsd: gwAvailable ?? availableUsd ?? 0,
    monthlySpendUsd: gwSpent ?? settledSpendUsd ?? 0,
    ...monthlyFields(monthlyLimit),
    ...(gwHeld !== undefined ? { reservedUsd: gwHeld } : {}),
    topUpUrl: DEFAULT_TOP_UP_URL,
    transactions,
    ...bundleStatusField(data)
  };
}

export async function startGatewayDeviceAuth(
  options: GatewayClientOptions
): Promise<GatewayDeviceStartResponse> {
  const fetchFn = tokenRequestFetch(options.fetchImpl ?? fetch);
  const base = normalizeGatewayUrl(options.authUrl ?? options.gatewayUrl);
  const res = await fetchFn(`${base}/v1/auth/device/start`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({})
  });
  if (res.status === 401 || res.status === 404 || res.status === 405) {
    throw new Error(
      `Gateway device login is not available on ${base} (HTTP ${res.status}). ` +
        `Create a Gateway API key in Future AGI (AI Gateway > API Keys) and run: omega login --api-key <key> --gateway-url ${base}`
    );
  }
  if (!res.ok) {
    throw new Error(`Gateway device login start failed (HTTP ${res.status}).`);
  }
  return (await res.json()) as GatewayDeviceStartResponse;
}

function parseUserProfile(raw: unknown): GatewayAuthUserProfile | undefined {
  if (!isRecord(raw)) return undefined;
  const id = asString(ownProp(raw, "id"));
  const email = asString(ownProp(raw, "email"));
  const name = asString(ownProp(raw, "name"));
  if (!id && !email && !name) return undefined;
  return {
    id: id ?? "usr_unknown",
    email: email ?? "unknown@example.com",
    name: name ?? email ?? "Future AGI User"
  };
}

function parseOrgProfile(raw: unknown): GatewayAuthOrgProfile | undefined {
  if (!isRecord(raw)) return undefined;
  const id = asString(ownProp(raw, "id"));
  const name = asString(ownProp(raw, "name"));
  const plan = asString(ownProp(raw, "plan"));
  if (!id && !name && !plan) return undefined;
  return {
    id: id ?? "org_default",
    name: name ?? "Workspace",
    plan: plan ?? "developer"
  };
}

function isoFromExpiry(
  explicitIso: string | undefined,
  expiresInSeconds: number | undefined,
  nowMs: number
): string | undefined {
  if (explicitIso !== undefined) return explicitIso;
  if (expiresInSeconds !== undefined && Number.isFinite(expiresInSeconds) && expiresInSeconds > 0) {
    return new Date(nowMs + expiresInSeconds * 1000).toISOString();
  }
  return undefined;
}

function parseStringArray(raw: unknown): readonly string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const items = raw.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
  return items.length > 0 ? items : undefined;
}

function normalizeDevicePollResponse(raw: unknown, nowMs: number): GatewayDevicePollResponse | undefined {
  if (!isRecord(raw)) return undefined;
  const status = asString(ownProp(raw, "status"));
  if (status === "authorization_pending") {
    return { status: "authorization_pending", interval: asNumber(ownProp(raw, "interval")) ?? 2 };
  }
  if (status === "expired") {
    const error = asString(ownProp(raw, "error"));
    return { status: "expired", ...(error !== undefined ? { error } : {}) };
  }
  if (status === "invalid") {
    const error = asString(ownProp(raw, "error"));
    return { status: "invalid", ...(error !== undefined ? { error } : {}) };
  }
  if (status === "device_limit_exceeded") {
    const error = asString(ownProp(raw, "code")) ?? asString(ownProp(raw, "error"));
    const message = asString(ownProp(raw, "message"));
    const activeDevices = asNumber(ownProp(raw, "activeDevices"));
    const maxDevices = asNumber(ownProp(raw, "maxDevices"));
    return {
      status: "device_limit_exceeded",
      ...(error !== undefined ? { error } : {}),
      ...(message !== undefined ? { message } : {}),
      ...(activeDevices !== undefined ? { activeDevices } : {}),
      ...(maxDevices !== undefined ? { maxDevices } : {})
    };
  }
  if (status !== "approved") return undefined;

  const accessToken = either(raw, asString, "accessToken", "access_token");
  if (accessToken === undefined) return undefined;
  const refreshToken = either(raw, asString, "refreshToken", "refresh_token");
  const deviceId = either(raw, asString, "deviceId", "device_id");
  const familyId = either(raw, asString, "familyId", "family_id", "tokenFamilyId", "token_family_id");
  const generation = asNumber(ownProp(raw, "generation"));
  const tokenType = either(raw, asString, "tokenType", "token_type") ?? "Bearer";
  const expiresIn = either(raw, asNumber, "expiresIn", "expires_in");
  const expiresAt = isoFromExpiry(either(raw, asString, "expiresAt", "expires_at"), expiresIn, nowMs);
  const refreshExpiresIn = either(raw, asNumber, "refreshExpiresIn", "refresh_expires_in");
  const refreshExpiresAt = isoFromExpiry(
    either(raw, asString, "refreshExpiresAt", "refresh_expires_at"),
    refreshExpiresIn,
    nowMs
  );
  const user = parseUserProfile(ownProp(raw, "user")) ?? {
    id: "usr_unknown",
    email: "unknown@example.com",
    name: "Future AGI User"
  };
  const org = parseOrgProfile(ownProp(raw, "org")) ?? {
    id: "org_default",
    name: "Workspace",
    plan: asString(ownProp(raw, "plan")) ?? "developer"
  };
  const scopes = parseStringArray(ownProp(raw, "scopes"));
  const balanceUsd = either(raw, asNumber, "balanceUsd", "balance_usd");
  const monthlySpendUsd = either(raw, asNumber, "monthlySpendUsd", "monthly_spend_usd");
  const monthlyLimit = monthlyLimitFromRecord(raw);
  const plan = asString(ownProp(raw, "plan"));
  const rawAuthUrl = either(raw, asString, "authUrl", "auth_url");
  const rawInferenceUrl = either(raw, asString, "inferenceUrl", "inference_url");
  const rawGatewayUrl = either(raw, asString, "gatewayUrl", "gateway_url") ?? rawInferenceUrl;
  const authUrl = rawAuthUrl !== undefined ? normalizeGatewayUrl(rawAuthUrl) : undefined;
  const inferenceUrl = rawInferenceUrl !== undefined ? normalizeGatewayUrl(rawInferenceUrl) : undefined;
  const gatewayUrl = rawGatewayUrl !== undefined ? normalizeGatewayUrl(rawGatewayUrl) : undefined;

  return {
    status: "approved",
    accessToken,
    ...(refreshToken !== undefined ? { refreshToken } : {}),
    ...(deviceId !== undefined ? { deviceId } : {}),
    ...(familyId !== undefined ? { familyId } : {}),
    ...(generation !== undefined ? { generation } : {}),
    tokenType,
    ...(expiresIn !== undefined ? { expiresIn } : {}),
    ...(expiresAt !== undefined ? { expiresAt } : {}),
    ...(refreshExpiresIn !== undefined ? { refreshExpiresIn } : {}),
    ...(refreshExpiresAt !== undefined ? { refreshExpiresAt } : {}),
    user,
    org,
    ...(scopes !== undefined ? { scopes } : {}),
    ...(balanceUsd !== undefined ? { balanceUsd } : {}),
    ...(monthlySpendUsd !== undefined ? { monthlySpendUsd } : {}),
    ...monthlyFields(monthlyLimit),
    ...(plan !== undefined ? { plan } : {}),
    ...(authUrl !== undefined ? { authUrl } : {}),
    ...(gatewayUrl !== undefined ? { gatewayUrl } : {}),
    ...(inferenceUrl !== undefined ? { inferenceUrl } : {})
  };
}

export async function pollGatewayDeviceAuth(
  options: GatewayClientOptions & {
    readonly deviceCode: string;
    readonly deviceId?: string;
    readonly now?: () => number;
  }
): Promise<GatewayDevicePollResponse> {
  const fetchFn = tokenRequestFetch(options.fetchImpl ?? fetch);
  const base = normalizeGatewayUrl(options.authUrl ?? options.gatewayUrl);
  const trimmedDeviceId = options.deviceId?.trim();
  const payload =
    trimmedDeviceId !== undefined && trimmedDeviceId.length > 0
      ? { deviceCode: options.deviceCode, deviceId: trimmedDeviceId }
      : { deviceCode: options.deviceCode };
  const res = await askDeviceServer((signal) =>
    fetchFn(`${base}/v1/auth/device/poll`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
      signal
    })
  );
  // No answer says nothing about the code: the caller asks again, as while the approval is pending.
  if (res === undefined || isNoAnswer(res.status)) {
    return { status: "authorization_pending", interval: 2 };
  }
  if (res.status === 202) {
    const body = await res.json().catch(() => ({}));
    const interval = isRecord(body) ? asNumber(ownProp(body, "interval")) : undefined;
    return { status: "authorization_pending", interval: interval ?? 2 };
  }
  if (res.status === 410) {
    return { status: "expired", error: "expired_token" };
  }
  if (res.status === 403) {
    const body = await res.json().catch(() => undefined);
    const parsed = normalizeDevicePollResponse(body, options.now?.() ?? Date.now());
    if (parsed !== undefined && parsed.status === "device_limit_exceeded") return parsed;
    return { status: "invalid", error: "http_403" };
  }
  if (!res.ok) {
    return { status: "invalid", error: `http_${res.status}` };
  }
  // An answer cut short, or a page in its place (a hotel's own sign-in page), is no answer either.
  const rawBody: unknown = await res.json().catch(() => undefined);
  return normalizeDevicePollResponse(rawBody, options.now?.() ?? Date.now()) ?? {
    status: "authorization_pending",
    interval: 2
  };
}

function isFamilyRevokedCode(rawCode: string | undefined): boolean {
  if (rawCode === undefined) return false;
  const normalized = rawCode.trim().toLowerCase();
  return (
    normalized === "refresh_token_reused" ||
    normalized === "refresh_token_revoked" ||
    normalized === "refresh_token_reuse_detected" ||
    normalized === "token_family_revoked" ||
    normalized === "tui_session_revoked"
  );
}

function scrubSecretFromMessage(message: string, secrets: readonly string[]): string {
  let cleaned = message;
  for (const secret of secrets) {
    if (secret.length > 0 && cleaned.includes(secret)) {
      cleaned = cleaned.split(secret).join("[REDACTED]");
    }
  }
  return cleaned;
}

/**
 * Exchange a single-use device-bound rotating refresh token via `POST <authUrl>/v1/auth/token/refresh`.
 * Never retries automatically — replaying a consumed single-use refresh token triggers family revocation.
 */
export async function refreshGatewayToken(options: {
  readonly authUrl: string;
  readonly refreshToken: string;
  readonly deviceId: string;
  readonly fetchImpl?: typeof fetch;
  readonly now?: () => number;
}): Promise<GatewayTokenRefreshResponse> {
  const refreshToken = options.refreshToken.trim();
  const deviceId = options.deviceId.trim();
  if (refreshToken.length === 0) {
    throw new GatewayTokenRefreshError(400, "A non-empty refreshToken is required to refresh gateway auth.");
  }
  if (deviceId.length === 0) {
    throw new GatewayTokenRefreshError(400, "A stable deviceId is required to refresh gateway auth.");
  }
  const fetchFn = tokenRequestFetch(options.fetchImpl ?? fetch);
  const base = normalizeGatewayUrl(options.authUrl);
  const res = await fetchFn(`${base}/v1/auth/token/refresh`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ refreshToken, deviceId })
  });
  const nowMs = options.now?.() ?? Date.now();
  if (!res.ok) {
    const rawBody: unknown = await res.json().catch(() => undefined);
    const body = isRecord(rawBody) ? rawBody : undefined;
    const nestedError = body !== undefined && isRecord(ownProp(body, "error"))
      ? (ownProp(body, "error") as Record<string, unknown>)
      : undefined;
    const code =
      (nestedError !== undefined ? asString(ownProp(nestedError, "code")) : undefined) ??
      (body !== undefined ? asString(ownProp(body, "code")) ?? asString(ownProp(body, "error_code")) : undefined);
    const familyId =
      body !== undefined
        ? either(body, asString, "familyId", "family_id", "tokenFamilyId", "token_family_id")
        : undefined;
    const parsedFailure = rawBody !== undefined ? readAuthRefreshFailure({ status: res.status, body: rawBody }) : undefined;
    const familyRevoked = isFamilyRevokedCode(code) || parsedFailure?.familyRevoked === true;
    const rawMessage =
      (nestedError !== undefined ? asString(ownProp(nestedError, "message")) : undefined) ??
      (body !== undefined ? asString(ownProp(body, "message")) : undefined) ??
      (familyRevoked
        ? "Session revoked: refresh token reuse or revocation detected. Local credentials were cleared; run `omega login --device` to sign in again."
        : `Gateway token refresh failed (HTTP ${res.status}).`);
    const safeMessage = scrubSecretFromMessage(rawMessage, [refreshToken]);
    throw new GatewayTokenRefreshError(res.status, safeMessage, {
      ...(code !== undefined ? { code } : parsedFailure?.code !== undefined ? { code: parsedFailure.code } : {}),
      familyRevoked,
      ...(familyId !== undefined ? { familyId } : {})
    });
  }
  const rawBody: unknown = await res.json().catch(() => undefined);
  const data = unwrapEnvelope(rawBody);
  if (!data) {
    throw new GatewayTokenRefreshError(502, "Gateway token refresh returned a non-JSON response.");
  }
  const accessToken = either(data, asString, "accessToken", "access_token");
  if (accessToken === undefined) {
    throw new GatewayTokenRefreshError(502, "Gateway token refresh response omitted accessToken.");
  }
  const nextRefreshToken = either(data, asString, "refreshToken", "refresh_token");
  const nextDeviceId = either(data, asString, "deviceId", "device_id");
  const familyId = either(data, asString, "familyId", "family_id", "tokenFamilyId", "token_family_id");
  const generation = asNumber(ownProp(data, "generation"));
  const tokenType = either(data, asString, "tokenType", "token_type") ?? "Bearer";
  const expiresIn = either(data, asNumber, "expiresIn", "expires_in");
  const expiresAt = isoFromExpiry(either(data, asString, "expiresAt", "expires_at"), expiresIn, nowMs);
  const refreshExpiresIn = either(data, asNumber, "refreshExpiresIn", "refresh_expires_in");
  const refreshExpiresAt = isoFromExpiry(
    either(data, asString, "refreshExpiresAt", "refresh_expires_at"),
    refreshExpiresIn,
    nowMs
  );
  const user = parseUserProfile(ownProp(data, "user"));
  const org = parseOrgProfile(ownProp(data, "org"));
  const scopes = parseStringArray(ownProp(data, "scopes"));
  const rawAuthUrl = either(data, asString, "authUrl", "auth_url");
  const rawInferenceUrl = either(data, asString, "inferenceUrl", "inference_url");
  const rawGatewayUrl = either(data, asString, "gatewayUrl", "gateway_url") ?? rawInferenceUrl;
  const authUrl = rawAuthUrl !== undefined ? normalizeGatewayUrl(rawAuthUrl) : undefined;
  const inferenceUrl = rawInferenceUrl !== undefined ? normalizeGatewayUrl(rawInferenceUrl) : undefined;
  const gatewayUrl = rawGatewayUrl !== undefined ? normalizeGatewayUrl(rawGatewayUrl) : undefined;

  return {
    accessToken,
    ...(nextRefreshToken !== undefined ? { refreshToken: nextRefreshToken } : {}),
    tokenType,
    ...(expiresIn !== undefined ? { expiresIn } : {}),
    ...(expiresAt !== undefined ? { expiresAt } : {}),
    ...(refreshExpiresIn !== undefined ? { refreshExpiresIn } : {}),
    ...(refreshExpiresAt !== undefined ? { refreshExpiresAt } : {}),
    ...(nextDeviceId !== undefined ? { deviceId: nextDeviceId } : {}),
    ...(familyId !== undefined ? { familyId } : {}),
    ...(generation !== undefined ? { generation } : {}),
    ...(user !== undefined ? { user } : {}),
    ...(org !== undefined ? { org } : {}),
    ...(scopes !== undefined ? { scopes } : {}),
    ...(authUrl !== undefined ? { authUrl } : {}),
    ...(gatewayUrl !== undefined ? { gatewayUrl } : {}),
    ...(inferenceUrl !== undefined ? { inferenceUrl } : {})
  };
}

export interface EnsureFreshGatewayAuthOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly fetchImpl?: typeof fetch;
  readonly now?: () => number;
  readonly skewMs?: number;
  readonly forceRefresh?: boolean;
  readonly authUrl?: string;
  /** Override stale-lock expiry in milliseconds (default 30s). */
  readonly lockStaleMs?: number;
  /** Override maximum wait for a sibling process lock in milliseconds (default 10s). */
  readonly lockWaitMs?: number;
}

const inFlightGatewayRefreshes = new Map<string, Promise<StoredGatewayAuth>>();

const sleepLockMs = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });

function hasErrorCode(error: unknown, expected: string): boolean {
  return isRecord(error) && ownProp(error, "code") === expected;
}

function adoptedDiskRotation(
  stored: StoredGatewayAuth,
  onDisk: StoredGatewayAuth | undefined,
  nowMs: number,
  skewMs: number
): StoredGatewayAuth | undefined {
  if (
    onDisk === undefined ||
    onDisk.authMode !== "device" ||
    onDisk.deviceId !== stored.deviceId ||
    onDisk.user.id !== stored.user.id ||
    onDisk.refreshToken === undefined
  ) {
    return undefined;
  }
  const diskWasRotated =
    onDisk.accessToken !== stored.accessToken || onDisk.refreshToken !== stored.refreshToken;
  if (diskWasRotated && !isGatewayTokenExpiringSoon(onDisk.expiresAt, nowMs, skewMs)) {
    return onDisk;
  }
  return undefined;
}

/**
 * Resolve the cross-process refresh lockfile path (`<authFile>.refresh.lock`) for `env`.
 */
export function resolveGatewayRefreshLockPath(env: NodeJS.ProcessEnv = process.env): string {
  return `${resolveGatewayAuthPath(env)}.refresh.lock`;
}

async function isRefreshLockStale(
  lockPath: string,
  nowMs: number,
  staleMs: number
): Promise<boolean> {
  try {
    const raw = await readFile(lockPath, "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (isRecord(parsed)) {
      const createdAtMs = asNumber(ownProp(parsed, "createdAtMs"));
      if (createdAtMs !== undefined) {
        return nowMs - createdAtMs >= staleMs;
      }
    }
  } catch {
    // Fall back to mtime when lockfile is empty, partially written, or non-JSON.
  }
  try {
    const info = await stat(lockPath);
    const realWallMs = performance.timeOrigin + performance.now();
    return realWallMs - info.mtimeMs >= staleMs;
  } catch (error) {
    return hasErrorCode(error, "ENOENT");
  }
}

async function releaseRefreshLock(lockPath: string, ownerId: string): Promise<void> {
  try {
    const raw = await readFile(lockPath, "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (isRecord(parsed) && asString(ownProp(parsed, "owner")) !== ownerId) {
      return;
    }
  } catch {
    // If already removed or unreadable, attempt best-effort unlink below only when not ENOENT.
  }
  try {
    await unlink(lockPath);
  } catch {
    // Best-effort unlock.
  }
}

async function acquireRefreshLock(
  lockPath: string,
  options: {
    readonly now: () => number;
    readonly staleMs: number;
    readonly waitMs: number;
    readonly canShortCircuit: () => boolean;
  }
): Promise<{ readonly acquired: true; readonly ownerId: string } | { readonly acquired: false }> {
  const ownerId = `${process.pid}-${randomUUID()}`;
  const dir = path.dirname(lockPath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const deadlineMonoMs = performance.now() + Math.max(0, options.waitMs);
  let backoffMs = 25;

  for (;;) {
    try {
      const fd = openSync(lockPath, "wx", 0o600);
      try {
        writeSync(
          fd,
          `${JSON.stringify({ pid: process.pid, owner: ownerId, createdAtMs: options.now() })}\n`,
          undefined,
          "utf8"
        );
      } finally {
        closeSync(fd);
      }
      return { acquired: true, ownerId };
    } catch (error) {
      if (!hasErrorCode(error, "EEXIST")) {
        throw error;
      }
      if (options.canShortCircuit()) {
        return { acquired: false };
      }
      if (await isRefreshLockStale(lockPath, options.now(), options.staleMs)) {
        try {
          await unlink(lockPath);
        } catch {
          // Sibling already unlinked or replaced it; retry acquisition.
        }
        continue;
      }
      const remainingMs = deadlineMonoMs - performance.now();
      if (remainingMs <= 0) {
        return { acquired: false };
      }
      await sleepLockMs(Math.min(backoffMs, remainingMs));
      backoffMs = Math.min(100, backoffMs + 25);
    }
  }
}

/**
 * Ensure a stored gateway device login has a fresh access token before expiry (60s skew by default).
 * Calls `POST <authUrl>/v1/auth/token/refresh` with `{ refreshToken, deviceId }` and atomically persists
 * the rotated `{ accessToken, refreshToken, expiresAt, ... }` back to `~/.omega/auth.json` without ever
 * overwriting `authUrl` with `gatewayUrl`/`inferenceUrl`.
 *
 * Uses both in-process deduplication and a cross-process lockfile (`<authFile>.refresh.lock` with
 * stale-lock expiry) and re-reads disk after acquiring the lock so parallel CLI terminals adopt a
 * sibling process's freshly rotated token instead of replaying a consumed single-use refresh token.
 * Purges local gateway credentials immediately on token-family revocation (`REFRESH_TOKEN_REUSED` /
 * `token_family_revoked`).
 */
export async function ensureFreshGatewayAuth(
  stored: StoredGatewayAuth,
  options: EnsureFreshGatewayAuthOptions = {}
): Promise<StoredGatewayAuth> {
  if (stored.authMode !== "device" || stored.refreshToken === undefined || stored.deviceId === undefined) {
    return stored;
  }
  const env = options.env ?? process.env;
  const now = options.now ?? Date.now;
  const nowMs = now();
  const skewMs = options.skewMs ?? GATEWAY_TOKEN_REFRESH_SKEW_MS;
  const needsRefresh =
    options.forceRefresh === true || isGatewayTokenExpiringSoon(stored.expiresAt, nowMs, skewMs);
  if (!needsRefresh) {
    return stored;
  }

  // Fast pre-lock check: if another process already rotated this single-use refresh token, adopt it.
  let source = stored;
  const preLockDisk = loadGatewayAuth(env);
  const adoptedBeforeLock = adoptedDiskRotation(stored, preLockDisk, nowMs, skewMs);
  if (adoptedBeforeLock !== undefined) {
    return adoptedBeforeLock;
  }
  if (
    preLockDisk !== undefined &&
    preLockDisk.authMode === "device" &&
    preLockDisk.deviceId === stored.deviceId &&
    preLockDisk.user.id === stored.user.id &&
    preLockDisk.refreshToken !== undefined
  ) {
    source = preLockDisk;
  }

  const preRefreshToken = source.refreshToken;
  const preDeviceId = source.deviceId;
  if (preRefreshToken === undefined || preDeviceId === undefined) {
    return source;
  }

  const authPath = resolveGatewayAuthPath(env);
  const authBaseUrl = normalizeGatewayUrl(options.authUrl ?? resolveGatewayAuthUrl(source));
  const flightKey = `${authPath}::${authBaseUrl}::${preDeviceId}::${preRefreshToken}`;
  const existingFlight = inFlightGatewayRefreshes.get(flightKey);
  if (existingFlight !== undefined) {
    return await existingFlight;
  }

  const lockPath = resolveGatewayRefreshLockPath(env);
  const lockStaleMs = options.lockStaleMs ?? GATEWAY_REFRESH_LOCK_STALE_MS;
  const lockWaitMs = options.lockWaitMs ?? GATEWAY_REFRESH_LOCK_WAIT_MS;

  const work = (async (): Promise<StoredGatewayAuth> => {
    const lock = await acquireRefreshLock(lockPath, {
      now,
      staleMs: lockStaleMs,
      waitMs: lockWaitMs,
      canShortCircuit: () => adoptedDiskRotation(stored, loadGatewayAuth(env), now(), skewMs) !== undefined
    });

    if (!lock.acquired) {
      const adoptedAfterWait = adoptedDiskRotation(stored, loadGatewayAuth(env), now(), skewMs);
      if (adoptedAfterWait !== undefined) {
        return adoptedAfterWait;
      }
      throw new GatewayTokenRefreshError(
        503,
        "Timed out waiting for concurrent gateway token refresh lock."
      );
    }

    try {
      // Re-read disk AFTER acquiring the cross-process lock: a sibling CLI process may have rotated
      // and saved a fresh token while we waited for `<authFile>.refresh.lock`.
      const postLockNowMs = now();
      const postLockDisk = loadGatewayAuth(env);
      const adoptedAfterLock = adoptedDiskRotation(stored, postLockDisk, postLockNowMs, skewMs);
      if (adoptedAfterLock !== undefined) {
        return adoptedAfterLock;
      }
      if (
        postLockDisk !== undefined &&
        postLockDisk.authMode === "device" &&
        postLockDisk.deviceId === stored.deviceId &&
        postLockDisk.user.id === stored.user.id &&
        postLockDisk.refreshToken !== undefined
      ) {
        source = postLockDisk;
      }
      const refreshToken = source.refreshToken;
      const deviceId = source.deviceId;
      if (refreshToken === undefined || deviceId === undefined) {
        return source;
      }
      const lockedAuthBaseUrl = normalizeGatewayUrl(options.authUrl ?? resolveGatewayAuthUrl(source));

      const rotated = await refreshGatewayToken({
        authUrl: lockedAuthBaseUrl,
        refreshToken,
        deviceId,
        ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
        ...(options.now !== undefined ? { now: options.now } : {})
      });
      // Never overwrite `authUrl` with `gatewayUrl` or `inferenceUrl`, and pin `rotated.authUrl` to the same origin.
      let rotatedSameOriginAuthUrl: string | undefined;
      if (rotated.authUrl !== undefined) {
        try {
          const candidate = normalizeGatewayUrl(rotated.authUrl);
          if (new URL(candidate).origin === new URL(lockedAuthBaseUrl).origin) {
            rotatedSameOriginAuthUrl = candidate;
          }
        } catch {
          rotatedSameOriginAuthUrl = undefined;
        }
      }
      const updatedAuthUrl =
        rotatedSameOriginAuthUrl !== undefined
          ? rotatedSameOriginAuthUrl
          : source.authUrl !== undefined
            ? normalizeGatewayUrl(source.authUrl)
            : lockedAuthBaseUrl;
      const updatedGatewayUrl =
        rotated.gatewayUrl !== undefined
          ? normalizeGatewayUrl(rotated.gatewayUrl)
          : rotated.inferenceUrl !== undefined
            ? normalizeGatewayUrl(rotated.inferenceUrl)
            : source.gatewayUrl;
      saveGatewayAuth(
        {
          ...source,
          authUrl: updatedAuthUrl,
          gatewayUrl: updatedGatewayUrl,
          accessToken: rotated.accessToken,
          ...(rotated.refreshToken !== undefined ? { refreshToken: rotated.refreshToken } : {}),
          deviceId: rotated.deviceId ?? deviceId,
          ...(rotated.familyId !== undefined ? { familyId: rotated.familyId } : {}),
          ...(rotated.user !== undefined ? { user: rotated.user } : {}),
          ...(rotated.org !== undefined ? { org: rotated.org } : {}),
          ...(rotated.expiresAt !== undefined ? { expiresAt: rotated.expiresAt } : {}),
          ...(rotated.refreshExpiresAt !== undefined ? { refreshExpiresAt: rotated.refreshExpiresAt } : {}),
          savedAt: new Date(postLockNowMs).toISOString()
        },
        env
      );
      return loadGatewayAuth(env) ?? {
        ...source,
        authUrl: updatedAuthUrl,
        gatewayUrl: updatedGatewayUrl,
        accessToken: rotated.accessToken,
        ...(rotated.refreshToken !== undefined ? { refreshToken: rotated.refreshToken } : {}),
        deviceId: rotated.deviceId ?? deviceId,
        ...(rotated.familyId !== undefined ? { familyId: rotated.familyId } : {}),
        ...(rotated.user !== undefined ? { user: rotated.user } : {}),
        ...(rotated.org !== undefined ? { org: rotated.org } : {}),
        ...(rotated.expiresAt !== undefined ? { expiresAt: rotated.expiresAt } : {}),
        ...(rotated.refreshExpiresAt !== undefined ? { refreshExpiresAt: rotated.refreshExpiresAt } : {}),
        savedAt: new Date(postLockNowMs).toISOString()
      };
    } catch (error) {
      if (isGatewayTokenFamilyRevokedError(error)) {
        try {
          removeGatewayCredentialOnly(env);
        } catch {
          // Best-effort purge; do not mask the revocation error.
        }
        try {
          scrubAuthKeyringBackup("future-agi", env);
        } catch {
          // Best-effort backup scrub.
        }
      }
      throw error;
    } finally {
      await releaseRefreshLock(lockPath, lock.ownerId);
    }
  })();

  inFlightGatewayRefreshes.set(flightKey, work);
  try {
    return await work;
  } finally {
    if (inFlightGatewayRefreshes.get(flightKey) === work) {
      inFlightGatewayRefreshes.delete(flightKey);
    }
  }
}

/** Load `~/.omega/auth.json` and automatically refresh expiring rotating device tokens when present. */
export async function loadFreshGatewayAuth(
  env: NodeJS.ProcessEnv = process.env,
  options: Omit<EnsureFreshGatewayAuthOptions, "env"> = {}
): Promise<StoredGatewayAuth | undefined> {
  const stored = loadGatewayAuth(env);
  if (stored === undefined) return undefined;
  return await ensureFreshGatewayAuth(stored, { ...options, env });
}

function withUpdatedAuthHeader(
  input: RequestInfo | URL,
  init: RequestInit | undefined,
  accessToken: string
): RequestInit {
  const headers = new Headers(input instanceof Request ? input.headers : undefined);
  new Headers(init?.headers).forEach((value, name) => headers.set(name, value));
  if (headers.has("x-api-key") && !headers.has("authorization")) {
    headers.set("x-api-key", accessToken);
  } else {
    headers.set("authorization", `Bearer ${accessToken}`);
  }
  return { ...init, headers };
}

function isReplayableBody(body: RequestInit["body"] | undefined): boolean {
  return (
    body === undefined ||
    body === null ||
    typeof body === "string" ||
    body instanceof Uint8Array ||
    body instanceof ArrayBuffer ||
    body instanceof URLSearchParams
  );
}

/**
 * Wrap an inference `fetch` with automatic pre-expiry refresh (60s skew) and single 401 refresh retry
 * backed by `StoredGatewayAuth` (`POST <authUrl>/v1/auth/token/refresh`).
 */
export function createGatewayAuthRefreshingFetch(options: {
  readonly env: NodeJS.ProcessEnv;
  readonly initialAuth: StoredGatewayAuth;
  readonly fetchImpl: typeof fetch;
  readonly now?: () => number;
  readonly skewMs?: number;
  readonly onRefreshed?: (updated: StoredGatewayAuth) => void;
}): typeof fetch {
  let latest = options.initialAuth;
  const currentForSession = (): StoredGatewayAuth => {
    const onDisk = loadGatewayAuth(options.env);
    if (
      onDisk !== undefined &&
      onDisk.authMode === "device" &&
      onDisk.deviceId === latest.deviceId &&
      onDisk.user.id === latest.user.id
    ) {
      latest = onDisk;
    }
    return latest;
  };
  return async (input, init) => {
    const current = currentForSession();
    const fresh = await ensureFreshGatewayAuth(current, {
      env: options.env,
      fetchImpl: options.fetchImpl,
      ...(options.now !== undefined ? { now: options.now } : {}),
      ...(options.skewMs !== undefined ? { skewMs: options.skewMs } : {})
    });
    const refreshedBefore = fresh.accessToken !== current.accessToken;
    latest = fresh;
    if (refreshedBefore) options.onRefreshed?.(fresh);

    const response = await options.fetchImpl(input, withUpdatedAuthHeader(input, init, fresh.accessToken));
    if (
      response.status !== 401 ||
      refreshedBefore ||
      fresh.authMode !== "device" ||
      fresh.refreshToken === undefined ||
      fresh.deviceId === undefined ||
      !isReplayableBody(init?.body)
    ) {
      return response;
    }
    let rotated: StoredGatewayAuth;
    try {
      rotated = await ensureFreshGatewayAuth(fresh, {
        env: options.env,
        fetchImpl: options.fetchImpl,
        ...(options.now !== undefined ? { now: options.now } : {}),
        ...(options.skewMs !== undefined ? { skewMs: options.skewMs } : {}),
        forceRefresh: true
      });
    } catch (error) {
      if (isGatewayTokenFamilyRevokedError(error)) throw error;
      return response;
    }
    latest = rotated;
    options.onRefreshed?.(rotated);
    if (rotated.accessToken === fresh.accessToken) return response;
    return await options.fetchImpl(input, withUpdatedAuthHeader(input, init, rotated.accessToken));
  };
}

export async function fetchGatewayWhoami(
  options: GatewayClientOptions
): Promise<GatewayWhoamiResponse> {
  const fetchFn = tokenRequestFetch(options.fetchImpl ?? fetch);
  const base = normalizeGatewayUrl(options.gatewayUrl);
  const authBase = options.authUrl !== undefined ? normalizeGatewayUrl(options.authUrl) : undefined;
  const headers = authHeaders(options.accessToken);

  // 1. Real Future AGI release gateway (`agentcc-gateway`): GET /v1/key
  const keyRes = await fetchFn(`${base}/v1/key`, { method: "GET", headers });
  if (keyRes.status === 401) {
    throw new Error("Unauthorized: Gateway session token or API key is invalid or expired.");
  }
  if (keyRes.ok) {
    const mapped = mapCallerKeyToWhoami(await keyRes.json().catch(() => undefined), base);
    if (mapped) return mapped;
  }

  // 2. Hosted/session gateway contract: GET /v1/auth/whoami (on gatewayUrl, or separate authUrl if configured)
  let lastStatus = keyRes.status;
  if (keyRes.status === 404 || keyRes.status === 405) {
    const whoamiBases = authBase !== undefined && authBase !== base ? [base, authBase] : [base];
    let whoamiStatus = keyRes.status;
    for (const candidateBase of whoamiBases) {
      const whoamiRes = await fetchFn(`${candidateBase}/v1/auth/whoami`, { method: "GET", headers });
      if (whoamiRes.status === 401) {
        throw new Error("Unauthorized: Gateway session token or API key is invalid or expired.");
      }
      if (whoamiRes.ok) {
        const body = await whoamiRes.json().catch(() => undefined);
        const data = unwrapEnvelope(body);
        if (data) {
          const mapped = {
            ...(body as GatewayWhoamiResponse),
            ...(monthlyFields(monthlyLimitFromRecord(data))),
            ...bundleStatusField(data)
          };
          return mapped;
        }
      }
      whoamiStatus = whoamiRes.status;
      if (whoamiRes.status !== 404 && whoamiRes.status !== 405) break;
    }
    lastStatus = whoamiStatus;

    // 3. Future AGI Django API backend: GET /accounts/user-info/ (+ /agentcc/managed-credits/)
    if (whoamiStatus === 404 || whoamiStatus === 405) {
      const userRes = await fetchFn(`${base}/accounts/user-info/`, { method: "GET", headers });
      if (userRes.status === 401) {
        throw new Error("Unauthorized: Gateway session token or API key is invalid or expired.");
      }
      if (userRes.ok) {
        const userBody = await userRes.json().catch(() => undefined);
        let creditSummary: { readonly balanceUsd: number; readonly monthlySpendUsd: number; readonly plan?: string } | undefined;
        try {
          const creditsRes = await fetchFn(`${base}/agentcc/managed-credits/`, { method: "GET", headers });
          if (creditsRes.ok) {
            const mappedCredits = mapDjangoManagedCredits(await creditsRes.json().catch(() => undefined));
            if (mappedCredits) {
              creditSummary = {
                balanceUsd: mappedCredits.balanceUsd,
                monthlySpendUsd: mappedCredits.monthlySpendUsd ?? 0,
                plan: mappedCredits.plan,
                ...(mappedCredits.monthlyLimitUsd !== undefined ? { monthlyLimitUsd: mappedCredits.monthlyLimitUsd } : {}),
                ...(mappedCredits.monthlyLimitSource !== undefined ? { monthlyLimitSource: mappedCredits.monthlyLimitSource } : {})
              };
            }
          }
        } catch {
          // Best-effort balance enrichment.
        }
        const mapped = mapDjangoUserInfoToWhoami(userBody, base, creditSummary);
        if (mapped) return mapped;
      }
      lastStatus = userRes.status;
    }
  }

  throw new Error(`Gateway whoami failed (HTTP ${lastStatus}).`);
}

const DEFAULT_GATEWAY_LOGOUT_TIMEOUT_MS = 5_000;

export async function logoutGatewaySession(
  options: GatewayClientOptions & {
    readonly timeoutMs?: number;
    readonly refreshToken?: string;
    readonly deviceId?: string;
    readonly expiresAt?: string;
  }
): Promise<boolean> {
  const fetchFn = tokenRequestFetch(options.fetchImpl ?? fetch);
  const base = normalizeGatewayUrl(options.authUrl ?? options.gatewayUrl);
  let activeAccessToken = options.accessToken;
  const timeoutMs = options.timeoutMs ?? DEFAULT_GATEWAY_LOGOUT_TIMEOUT_MS;
  const postWithTimeout = async (url: string, token: string | undefined): Promise<Response> => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new Error("Gateway logout request timed out"));
      }, timeoutMs);
      timer.unref?.();
    });
    const req = Promise.resolve().then(() =>
      fetchFn(url, { method: "POST", headers: authHeaders(token), signal: controller.signal })
    );
    req.catch(() => undefined);
    try {
      return await Promise.race([req, timeoutPromise]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };
  const tryRefreshBeforeLogout = async (): Promise<boolean> => {
    if (!options.refreshToken || !options.deviceId) return false;
    try {
      const rotated = await refreshGatewayToken({
        authUrl: base,
        refreshToken: options.refreshToken,
        deviceId: options.deviceId,
        ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {})
      });
      activeAccessToken = rotated.accessToken;
      return true;
    } catch {
      return false;
    }
  };
  try {
    let refreshed = false;
    if (
      options.refreshToken &&
      options.deviceId &&
      isGatewayTokenExpiringSoon(options.expiresAt, Date.now(), 5_000)
    ) {
      refreshed = await tryRefreshBeforeLogout();
    }
    let res = await postWithTimeout(`${base}/v1/auth/logout`, activeAccessToken);
    if (res.status === 401 && !refreshed && (await tryRefreshBeforeLogout())) {
      res = await postWithTimeout(`${base}/v1/auth/logout`, activeAccessToken);
    }
    if (res.ok) return true;
    if (res.status === 404 || res.status === 405) {
      const accountRes = await postWithTimeout(`${base}/accounts/logout/`, activeAccessToken);
      return accountRes.ok;
    }
    return false;
  } catch {
    return false;
  }
}

export async function fetchGatewayCredits(
  options: SavedLoginOptions
): Promise<GatewayCreditsResponse> {
  const fetchFn = tokenRequestFetch(options.fetchImpl ?? fetch);
  const base = normalizeGatewayUrl(options.gatewayUrl);
  const authBase = options.authUrl !== undefined ? normalizeGatewayUrl(options.authUrl) : undefined;
  const headers = savedLoginHeaders(options);

  // 1. Hosted/session gateway billing route: GET /v1/billing/credits
  const billingRes = await fetchFn(`${base}/v1/billing/credits`, { method: "GET", headers });
  if (billingRes.status === 401) {
    throw new Error("Unauthorized: run `omega login` to sign in to Future AGI Gateway.");
  }
  if (billingRes.ok) {
    const credits = normalizeCreditsResponse(await billingRes.json().catch(() => undefined));
    if (credits === undefined) throw new Error("The gateway's answer has no balance that can be read.");
    return credits;
  }

  let lastStatus = billingRes.status;
  if (billingRes.status === 404 || billingRes.status === 405) {
    // 2. Real Future AGI release gateway (`agentcc-gateway`): GET /v1/key
    const keyRes = await fetchFn(`${base}/v1/key`, { method: "GET", headers });
    if (keyRes.status === 401) {
      throw new Error("Unauthorized: run `omega login` to sign in to Future AGI Gateway.");
    }
    if (keyRes.ok) {
      const mapped = mapCallerKeyToCredits(await keyRes.json().catch(() => undefined));
      if (mapped) return mapped;
    }
    lastStatus = keyRes.status;

    // 2b. Separate Omega auth server billing route when `authUrl` differs from inference `gatewayUrl`.
    if ((keyRes.status === 404 || keyRes.status === 405) && authBase !== undefined && authBase !== base) {
      const authBillingRes = await fetchFn(`${authBase}/v1/billing/credits`, { method: "GET", headers });
      if (authBillingRes.status === 401) {
        throw new Error("Unauthorized: run `omega login` to sign in to Future AGI Gateway.");
      }
      if (authBillingRes.ok) {
        const credits = normalizeCreditsResponse(await authBillingRes.json().catch(() => undefined));
        if (credits === undefined) throw new Error("The gateway's answer has no balance that can be read.");
        return credits;
      }
      lastStatus = authBillingRes.status;
    }

    // 3. Future AGI Django API backend: GET /agentcc/managed-credits/ + entries/
    if (keyRes.status === 404 || keyRes.status === 405) {
      const managedRes = await fetchFn(`${base}/agentcc/managed-credits/`, { method: "GET", headers });
      if (managedRes.status === 401) {
        throw new Error("Unauthorized: run `omega login` to sign in to Future AGI Gateway.");
      }
      if (managedRes.ok) {
        const managedBody = await managedRes.json().catch(() => undefined);
        let entriesBody: unknown;
        try {
          const entriesRes = await fetchFn(`${base}/agentcc/managed-credits/entries/?limit=8`, { method: "GET", headers });
          if (entriesRes.ok) {
            entriesBody = await entriesRes.json().catch(() => undefined);
          }
        } catch {
          // Best-effort ledger entries.
        }
        const mapped = mapDjangoManagedCredits(managedBody, entriesBody);
        if (mapped) return mapped;
      }
      lastStatus = managedRes.status;
    }
  }

  throw new Error(`Gateway credits query failed (HTTP ${lastStatus}).`);
}

/** The models that can be listed: one without an id is left out, and so is a field of the wrong kind. */
function catalogModels(rows: unknown): GatewayCatalogModel[] {
  return (Array.isArray(rows) ? rows : []).flatMap((row: unknown): GatewayCatalogModel[] => {
    const id = isRecord(row) ? asString(ownProp(row, "id")) : undefined;
    if (!isRecord(row) || id === undefined) return [];
    const pricing = ownProp(row, "pricing");
    const inputPerM = isRecord(pricing) ? asNumber(ownProp(pricing, "inputPerM")) : undefined;
    const outputPerM = isRecord(pricing) ? asNumber(ownProp(pricing, "outputPerM")) : undefined;
    const displayName = asString(ownProp(row, "displayName"));
    const description = asString(ownProp(row, "description"));
    const contextWindow = asNumber(ownProp(row, "contextWindow"));
    const capabilities = ownProp(row, "capabilities");
    const tierBadge = parseOmegaModelTierBadge(
      ownProp(row, "tierBadge") ??
        ownProp(row, "tier_badge") ??
        ownProp(row, "bundleTierBadge") ??
        ownProp(row, "bundle_tier_badge") ??
        ownProp(row, "modelTierBadge") ??
        ownProp(row, "model_tier_badge")
    );
    const tierBadgeLabel = asString(
      ownProp(row, "tierBadgeLabel") ??
        ownProp(row, "tier_badge_label") ??
        ownProp(row, "bundleTierBadgeLabel") ??
        ownProp(row, "bundle_tier_badge_label") ??
        ownProp(row, "badgeLabel") ??
        ownProp(row, "badge_label")
    );
    const zdrRaw = ownProp(row, "zdrVerified") ?? ownProp(row, "zdr_verified");
    const zdrVerified = typeof zdrRaw === "boolean" ? zdrRaw : undefined;
    return [{
      id,
      provider: asString(ownProp(row, "provider")) ?? (id.includes("/") ? id.slice(0, id.indexOf("/")) : asString(ownProp(row, "owned_by")) ?? "gateway"),
      ...(displayName !== undefined ? { displayName } : {}),
      ...(contextWindow !== undefined ? { contextWindow } : {}),
      ...(inputPerM !== undefined && outputPerM !== undefined ? { pricing: { inputPerM, outputPerM } } : {}),
      ...(Array.isArray(capabilities) ? { capabilities: capabilities.filter((item): item is string => typeof item === "string") } : {}),
      ...(description !== undefined ? { description } : {}),
      ...(tierBadge !== undefined ? { tierBadge } : {}),
      ...(tierBadgeLabel !== undefined ? { tierBadgeLabel } : {}),
      ...(zdrVerified !== undefined ? { zdrVerified } : {})
    }];
  });
}

/** The tools that can be listed: one without a name is left out. */
function catalogTools(rows: unknown): GatewayCatalogTool[] {
  return (Array.isArray(rows) ? rows : []).flatMap((row: unknown): GatewayCatalogTool[] => {
    const name = isRecord(row) ? asString(ownProp(row, "name")) : undefined;
    if (!isRecord(row) || name === undefined) return [];
    return [{
      id: asString(ownProp(row, "id")) ?? name,
      name,
      connector: asString(ownProp(row, "connector")) ?? "gateway",
      category: asString(ownProp(row, "category")) ?? "",
      description: asString(ownProp(row, "description")) ?? ""
    }];
  });
}

export async function fetchGatewayModels(
  options: SavedLoginOptions & { readonly query?: string }
): Promise<readonly GatewayCatalogModel[]> {
  const fetchFn = tokenRequestFetch(options.fetchImpl ?? fetch);
  const base = normalizeGatewayUrl(options.gatewayUrl);
  const authBase = options.authUrl !== undefined ? normalizeGatewayUrl(options.authUrl) : undefined;
  const qs = options.query ? `?q=${encodeURIComponent(options.query)}` : "";
  const headers = savedLoginHeaders(options);
  let res = await fetchFn(`${base}/v1/models${qs}`, {
    method: "GET",
    headers
  });
  if ((res.status === 404 || res.status === 405) && authBase !== undefined && authBase !== base) {
    res = await fetchFn(`${authBase}/v1/models${qs}`, {
      method: "GET",
      headers
    });
  }
  if (!res.ok) {
    throw new Error(`Gateway models query failed (HTTP ${res.status}).`);
  }
  const body: unknown = await res.json();
  return catalogModels(isRecord(body) ? ownProp(body, "data") : undefined);
}

export async function searchGatewayTools(
  options: SavedLoginOptions & { readonly query?: string; readonly limit?: number }
): Promise<{ readonly total: number; readonly matched: number; readonly tools: readonly GatewayCatalogTool[] }> {
  const fetchFn = tokenRequestFetch(options.fetchImpl ?? fetch);
  const base = normalizeGatewayUrl(options.gatewayUrl);
  const query = options.query?.trim() ?? "";
  const limit = options.limit ?? 30;
  const auth = savedLoginHeaders(options);
  const res = query
    ? await fetchFn(`${base}/v1/tools/search`, {
        method: "POST",
        headers: { "content-type": "application/json", ...auth },
        body: JSON.stringify({ query, limit })
      })
    : await fetchFn(`${base}/v1/tools?limit=${limit}`, {
        method: "GET",
        headers: auth
      });
  if (!res.ok) {
    throw new Error(`Gateway tools query failed (HTTP ${res.status}).`);
  }
  const answer: unknown = await res.json();
  const body = isRecord(answer) ? answer : {};
  const tools = catalogTools(ownProp(body, "tools"));
  return {
    total: asNumber(ownProp(body, "total")) ?? tools.length,
    matched: asNumber(ownProp(body, "matched")) ?? tools.length,
    tools
  };
}

import { askDeviceServer, isNoAnswer } from "./connect/device-poll.js";
import { tokenRequestFetch } from "./connect/token-request-fetch.js";
import {
  parseOmegaBillingBundleStatus,
  parseOmegaModelTierBadge,
  readAuthRefreshFailure,
} from "./gateway-managed-lite.js";
import type {
  OmegaBillingBundleStatus,
  OmegaModelTierBadge,
} from "@omega/managed-client";
