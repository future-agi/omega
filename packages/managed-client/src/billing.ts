// @omega/managed-client - typed billing control-plane resource (`omega.billing.*`).
//
// This module is intentionally fetch-only and structural. It mirrors the public JSON contract without
// importing `@omega/billing`, keeping the HTTP client browser-safe and the managed billing implementation
// outside the OSS dependency graph.

import type {
  OmegaApiPromise,
  OmegaClientRouteSpec,
  OmegaJsonValue,
  OmegaRequestOptions,
  OmegaTransport
} from "./client.js";
import { seg } from "./path-segment.js";

export type OmegaBillingJsonObject = Readonly<Record<string, OmegaJsonValue>>;

export interface OmegaBillingAccount {
  readonly id: string;
  readonly name?: string;
  readonly createdAt: string;
  readonly metadata?: OmegaBillingJsonObject;
}

export interface OmegaBillingCreateAccountRequest {
  readonly id?: string;
  readonly name?: string;
  readonly metadata?: OmegaBillingJsonObject;
}

export interface OmegaBillingPageQuery {
  readonly limit?: number;
  readonly offset?: number;
}

export interface OmegaBillingAccountsPage extends OmegaBillingPageQuery {
  readonly total: number;
  readonly limit: number;
  readonly offset: number;
  readonly items: readonly OmegaBillingAccount[];
}

export type OmegaBillingLimitDimension =
  | "agentProcesses"
  | "sandboxMinutes"
  | "artifactGb"
  | "memoryEvents"
  | "seats"
  | "concurrentTasks";

export interface OmegaBillingPlanLimits {
  readonly agentProcesses: number;
  readonly sandboxMinutes: number;
  readonly artifactGb: number;
  readonly memoryEvents: number;
  readonly seats: number;
  readonly concurrentTasks: number;
}

export interface OmegaBillingPlanFeatures {
  readonly society: boolean;
  readonly modelClasses: readonly ("basic" | "premium" | "all")[];
  readonly chatMessagesPerDay: number;
  readonly monthlyConsoleAllowanceUsdCents: number;
}

export interface OmegaBillingPlan {
  readonly id: string;
  readonly name: string;
  readonly priceUsdMonthly: number;
  readonly pricePerSeatUsdMonthly?: number;
  readonly limits: OmegaBillingPlanLimits;
  readonly overageUsdCents?: Partial<Record<OmegaBillingLimitDimension, number>>;
  readonly provisional: boolean;
  readonly custom?: boolean;
  readonly rank: number;
  readonly plane?: "consumer" | "platform" | "bridge";
  readonly features?: OmegaBillingPlanFeatures;
  readonly metadata?: OmegaBillingJsonObject;
}

export interface OmegaBillingPlanCatalog {
  readonly version: string;
  readonly plans: readonly OmegaBillingPlan[];
}

export interface OmegaBillingCreditPack {
  readonly id: string;
  readonly name: string;
  readonly priceUsdCents: number;
  readonly creditCents: number;
  readonly provisional: boolean;
  readonly metadata?: OmegaBillingJsonObject;
}

export interface OmegaBillingCreditPackCatalog {
  readonly version: string;
  readonly packs: readonly OmegaBillingCreditPack[];
}

export interface OmegaBillingPeriod {
  readonly start: string;
  readonly end: string;
}

export type OmegaBillingUsageKind = "process_spend" | "sandbox_exec" | "artifact_store" | "task_run";
export type OmegaBillingUsageUnit = "usd" | "token" | "ms" | "byte" | "run";

export interface OmegaBillingRecordUsageRequest {
  readonly kind: OmegaBillingUsageKind;
  readonly quantity: number;
  readonly at: string;
  readonly sourceRef: string;
  readonly metadata?: OmegaBillingJsonObject;
}

export interface OmegaBillingUsageKindTotal {
  readonly quantity: number;
  readonly unit: OmegaBillingUsageUnit;
  readonly events: number;
  readonly distinctSources: number;
}

export interface OmegaBillingAggregatedUsage {
  readonly accountId: string;
  readonly period: OmegaBillingPeriod;
  readonly totals: Record<OmegaBillingUsageKind, OmegaBillingUsageKindTotal>;
}

export interface OmegaBillingEntitlementRequest {
  readonly dimension: OmegaBillingLimitDimension;
  readonly amount: number;
  readonly directUsage?: Partial<Record<OmegaBillingLimitDimension, number>>;
}

export interface OmegaBillingEntitlementAllowed {
  readonly allowed: true;
  readonly dimension: OmegaBillingLimitDimension;
  readonly limit: number;
  readonly used: number;
  readonly remaining: number;
  readonly warning?: { readonly fractionUsed: number; readonly message: string };
  readonly viaCredits?: boolean;
  readonly overageCents?: number;
  readonly overUnits?: number;
}

export interface OmegaBillingEntitlementDenied {
  readonly allowed: false;
  readonly code: "over_limit" | "unknown_plan" | "corrupt_usage" | "unmetered_dimension";
  readonly dimension: OmegaBillingLimitDimension;
  readonly limit?: number;
  readonly used?: number;
  readonly upgradeHint?: { readonly planId: string; readonly planName: string; readonly limit: number };
  readonly overageCents?: number;
}

export type OmegaBillingEntitlementDecision =
  | OmegaBillingEntitlementAllowed
  | OmegaBillingEntitlementDenied;

export type OmegaBillingSubscriptionStatus =
  | "none"
  | "checkout_pending"
  | "active"
  | "past_due"
  | "canceled";

export interface OmegaBillingSubscription {
  readonly accountId: string;
  readonly status: OmegaBillingSubscriptionStatus;
  readonly planId?: string;
  readonly providerRef?: string;
  readonly updatedAt?: string;
  readonly transitions: number;
}

export interface OmegaBillingCheckout {
  readonly url?: string;
  readonly sessionRef: string;
}

export interface OmegaBillingInvoiceLineItem {
  readonly kind: "subscription" | OmegaBillingUsageKind;
  readonly description: string;
  readonly quantity: number;
  readonly unit: OmegaBillingUsageUnit | "month";
  readonly unitAmountCents: number;
  readonly amountCents: number;
}

export interface OmegaBillingInvoice {
  readonly protocol: "omega-invoice/v0";
  readonly id: string;
  readonly accountId: string;
  readonly planId: string;
  readonly period: OmegaBillingPeriod;
  readonly issuedAt: string;
  readonly currency: "usd";
  readonly lineItems: readonly OmegaBillingInvoiceLineItem[];
  readonly subtotalCents: number;
  readonly totalCents: number;
}

export interface OmegaBillingCreditLedgerEntry {
  readonly protocol: "omega-credit-ledger-log/v0";
  readonly accountId: string;
  readonly kind: "grant" | "debit";
  readonly cents: number;
  readonly at: string;
  readonly idempotencyKey: string;
  readonly packId?: string;
  readonly providerRef?: string;
  readonly reason?: string;
  readonly context?: OmegaBillingJsonObject;
}

export interface OmegaBillingCreditBalance {
  readonly accountId: string;
  readonly balanceCents: number;
  readonly entries: readonly OmegaBillingCreditLedgerEntry[];
  readonly total: number;
}

export interface OmegaBillingToolChargeRequest {
  readonly cents: number;
  readonly kind?: "build" | "call";
  readonly sourceRef: string;
  readonly idempotencyKey: string;
  readonly at?: string;
  readonly connectorId?: string;
  readonly metadata?: OmegaBillingJsonObject;
}

export interface OmegaBillingToolChargeResult {
  readonly ok: true;
  readonly schemaVersion: "omega-billing-tool-charge/v1";
  readonly kind: "build" | "call";
  readonly debitedCents: number;
  readonly balanceCents: number;
  readonly usageRecorded: true;
}

export interface OmegaBillingIntegrity {
  readonly usage: boolean;
  readonly subscription: boolean;
  readonly credits: boolean;
}

/** Plan-agnostic bundle tier identifier string provided by the server. */
export type OmegaBundlePlanTier = string;

/** Plan-agnostic model-list tier badge identifier string provided by the server. */
export type OmegaModelTierBadge = string;

/** Optional per-surface bundle usage breakdown entry (e.g. `omega_tui`, `omega_console`, `omega_eval`, `api`). */
export interface OmegaBundleSurfaceUsage {
  readonly spentUsd?: number;
  readonly requests?: number;
}

/** Optional per-model bundle pool breakdown entry returned alongside bundle status. */
export interface OmegaBundleModelPoolStatus {
  readonly modelId: string;
  readonly allowanceUsd?: number;
  readonly usedUsd?: number;
  readonly usagePct?: number;
  readonly badge: OmegaModelTierBadge;
  readonly badgeLabel?: string;
  readonly zdrVerified: boolean;
}

/**
 * Public wire contract for the gateway/server model-bundle quota & tier status readout.
 * Consumed by CLI and TUI status displays without embedding hosted billing logic or commercial
 * plan definitions in OSS packages.
 */
export interface OmegaBillingBundleStatus {
  readonly schemaVersion?: "omega-bundle-status/v1";
  /** Server-defined plan tier identifier (opaque string; never hardcoded in OSS). */
  readonly planTier: OmegaBundlePlanTier;
  /** Optional server-provided human display name for the active plan/tier. */
  readonly tierName?: string;
  /** True when the server marks model bundles as coming soon (read-only preview state). */
  readonly comingSoon?: boolean;
  /** Optional server-provided coming-soon status label (e.g. `"Coming soon"`). */
  readonly comingSoonLabel?: string;
  readonly promoActive: boolean;
  /** Optional server-provided display label for an active promotion. */
  readonly promoLabel?: string;
  readonly promoExpiresAt?: string;
  /** Optional server-provided no-auto-charge disclosure notice for promotional access. */
  readonly noAutoChargeNotice?: string;
  /** Overall cycle utilization percentage in [0, 100]. */
  readonly usagePct: number;
  /** Rolling 5-hour window utilization percentage in [0, 100], or `null` when the tier has no 5h cap. */
  readonly window5hPct?: number | null;
  /** Optional rolling 5-hour window spend in USD. */
  readonly window5hUsedUsd?: number;
  /** Optional rolling 5-hour window limit in USD (`0` indicates no 5h dollar cap). */
  readonly window5hLimitUsd?: number;
  /** Optional ISO instant when the rolling 5-hour window resets. */
  readonly window5hResetsAt?: string;
  /** Rolling weekly window utilization percentage in [0, 100], or `null` when absent. */
  readonly windowWeeklyPct?: number | null;
  /** Optional rolling weekly window spend in USD. */
  readonly windowWeeklyUsedUsd?: number;
  /** Optional rolling weekly window limit in USD. */
  readonly windowWeeklyLimitUsd?: number;
  /** Optional ISO instant when the rolling weekly window resets. */
  readonly windowWeeklyResetsAt?: string;
  /** ISO instant when the nearest active rolling window resets. */
  readonly windowResetsAt?: string;
  /** Optional daily requests consumed in the current day window. */
  readonly dailyRequestsUsed?: number;
  /** Optional daily request cap for request-limited tiers. */
  readonly dailyRequestsLimit?: number;
  /** True when the caller is currently routed through the non-blocking slow fallback pool. */
  readonly fallbackActive: boolean;
  /** Active server-defined tier badge slugs for this bundle. */
  readonly modelTierBadges: readonly OmegaModelTierBadge[];
  /** Optional per-model badge map (`modelId -> badge`) when the server emits per-model assignments. */
  readonly modelBadgesById?: Readonly<Record<string, OmegaModelTierBadge>>;
  /** Optional per-model server-provided display labels (`modelId -> label`). */
  readonly modelBadgeLabelsById?: Readonly<Record<string, string>>;
  /** Optional per-badge server-provided display labels (`badge -> label`). */
  readonly badgeLabels?: Readonly<Record<string, string>>;
  /** True when included bundle routes enforce verified Zero Data Retention (ZDR). */
  readonly zdrVerified: boolean;
  /** Optional per-surface usage breakdown (`omega_tui`, `omega_console`, `omega_eval`, `api`, etc.). */
  readonly usageBySurface?: Readonly<Record<string, OmegaBundleSurfaceUsage>>;
  /** Optional usage telemetry source identifier (e.g. `"gateway_live"`, `"local_state"`). */
  readonly usageSource?: string;
  /** True when live usage metering is temporarily degraded/unreachable. */
  readonly usageDegraded?: boolean;
  /** Explicit auto-charge disclosure for promotional tiers (`false` = opt-in required after promo ends). */
  readonly autoChargeAfterPromo?: boolean;
  /** Optional wave label for promotional capacity rollouts. */
  readonly promoWave?: string;
  /** Optional waitlist queue position when a promotional wave is full. */
  readonly waitlistPosition?: number;
  /** Optional per-model pool breakdown. */
  readonly modelPools?: readonly OmegaBundleModelPoolStatus[];
}

/** Billing routes exposed to authenticated SDK consumers. Provider webhooks are deliberately excluded. */
export const BILLING_CLIENT_SURFACE = {
  billing: {
    listPlans: { method: "GET", path: "/billing/plans" },
    listCreditPacks: { method: "GET", path: "/billing/credit-packs" },
    listAccounts: { method: "GET", path: "/billing/accounts" },
    createAccount: { method: "POST", path: "/billing/accounts" },
    startCheckout: { method: "POST", path: "/billing/accounts/:id/checkout" },
    chargeTool: { method: "POST", path: "/billing/accounts/:id/tool-charge" },
    recordUsage: { method: "POST", path: "/billing/accounts/:id/usage" },
    getUsage: { method: "GET", path: "/billing/accounts/:id/usage" },
    checkEntitlement: { method: "POST", path: "/billing/accounts/:id/entitlement" },
    enforceEntitlement: { method: "POST", path: "/billing/accounts/:id/enforce" },
    getSubscription: { method: "GET", path: "/billing/accounts/:id/subscription" },
    getBundleStatus: { method: "GET", path: "/billing/accounts/:id/bundle-status" },
    getInvoice: { method: "GET", path: "/billing/accounts/:id/invoice" },
    verifyIntegrity: { method: "GET", path: "/billing/accounts/:id/integrity" },
    getCredits: { method: "GET", path: "/billing/accounts/:id/credits" },
    startCreditCheckout: { method: "POST", path: "/billing/accounts/:id/credits/checkout" }
  }
} as const satisfies Record<string, Record<string, OmegaClientRouteSpec>>;

/** Account, subscription, metering, entitlement, invoice, and prepaid-credit operations. */
export class OmegaBillingResource {
  constructor(private readonly t: OmegaTransport) {}

  listPlans<T = OmegaBillingPlanCatalog>(options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.t.request<T>({ method: "GET", path: "/billing/plans", ...overrides(options) });
  }

  listCreditPacks<T = OmegaBillingCreditPackCatalog>(options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.t.request<T>({ method: "GET", path: "/billing/credit-packs", ...overrides(options) });
  }

  listAccounts<T = OmegaBillingAccountsPage>(query: OmegaBillingPageQuery = {}, options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "GET",
      path: "/billing/accounts",
      query: { limit: query.limit, offset: query.offset },
      ...overrides(options)
    });
  }

  createAccount<T = OmegaBillingAccount>(body: OmegaBillingCreateAccountRequest, options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.t.request<T>({ method: "POST", path: "/billing/accounts", body, ...overrides(options) });
  }

  startCheckout<T = OmegaBillingCheckout>(accountId: string, planId: string, options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.t.request<T>({ method: "POST", path: accountPath(accountId, "checkout"), body: { planId }, ...overrides(options) });
  }

  chargeTool<T = OmegaBillingToolChargeResult>(accountId: string, body: OmegaBillingToolChargeRequest, options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "POST",
      path: accountPath(accountId, "tool-charge"),
      body,
      idempotencyKey: body.idempotencyKey,
      ...overrides(options)
    });
  }

  recordUsage<T = { readonly recorded: true; readonly accountId: string }>(
    accountId: string,
    body: OmegaBillingRecordUsageRequest,
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({ method: "POST", path: accountPath(accountId, "usage"), body, ...overrides(options) });
  }

  getUsage<T = OmegaBillingAggregatedUsage>(accountId: string, period: OmegaBillingPeriod, options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.t.request<T>({ method: "GET", path: accountPath(accountId, "usage"), query: periodQuery(period), ...overrides(options) });
  }

  checkEntitlement<T = OmegaBillingEntitlementDecision>(
    accountId: string,
    period: OmegaBillingPeriod,
    body: OmegaBillingEntitlementRequest,
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({ method: "POST", path: accountPath(accountId, "entitlement"), query: periodQuery(period), body, ...overrides(options) });
  }

  enforceEntitlement<T = { readonly allowed: true; readonly decision: OmegaBillingEntitlementAllowed }>(
    accountId: string,
    period: OmegaBillingPeriod,
    body: OmegaBillingEntitlementRequest,
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({ method: "POST", path: accountPath(accountId, "enforce"), query: periodQuery(period), body, ...overrides(options) });
  }

  getSubscription<T = OmegaBillingSubscription>(accountId: string, options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.t.request<T>({ method: "GET", path: accountPath(accountId, "subscription"), ...overrides(options) });
  }

  getBundleStatus<T = OmegaBillingBundleStatus>(accountId: string, options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.t.request<T>({ method: "GET", path: accountPath(accountId, "bundle-status"), ...overrides(options) });
  }

  getInvoice<T = OmegaBillingInvoice>(accountId: string, period: OmegaBillingPeriod, options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.t.request<T>({ method: "GET", path: accountPath(accountId, "invoice"), query: periodQuery(period), ...overrides(options) });
  }

  verifyIntegrity<T = OmegaBillingIntegrity>(accountId: string, options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.t.request<T>({ method: "GET", path: accountPath(accountId, "integrity"), ...overrides(options) });
  }

  getCredits<T = OmegaBillingCreditBalance>(accountId: string, query: OmegaBillingPageQuery = {}, options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "GET",
      path: accountPath(accountId, "credits"),
      query: { limit: query.limit, offset: query.offset },
      ...overrides(options)
    });
  }

  startCreditCheckout<T = OmegaBillingCheckout>(accountId: string, packId: string, options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "POST",
      path: `/billing/accounts/${seg(accountId)}/credits/checkout`,
      body: { packId },
      ...overrides(options)
    });
  }
}

function accountPath(accountId: string, action: string): string {
  return `/billing/accounts/${seg(accountId)}/${action}`;
}


function periodQuery(period: OmegaBillingPeriod): Readonly<Record<string, string>> {
  return { start: period.start, end: period.end };
}

function overrides(options?: OmegaRequestOptions): Record<string, unknown> {
  if (options === undefined) return {};
  const surface = Object.hasOwn(options, "surface") ? options.surface : undefined;
  const sessionId = Object.hasOwn(options, "sessionId") ? options.sessionId : undefined;
  return {
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
    ...(options.idempotencyKey !== undefined ? { idempotencyKey: options.idempotencyKey } : {}),
    ...(options.timeout !== undefined ? { timeout: options.timeout } : {}),
    ...(options.maxRetries !== undefined ? { maxRetries: options.maxRetries } : {}),
    ...(surface !== undefined ? { surface } : {}),
    ...(sessionId !== undefined ? { sessionId } : {}),
    ...(options.evalFlex !== undefined ? { evalFlex: options.evalFlex } : {}),
    ...(options.headers !== undefined ? { headers: options.headers } : {})
  };
}

const BUNDLE_PLAN_TIER_MAX_LENGTH = 128;
const MODEL_TIER_BADGE_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;

function hasControlCharacter(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/** Validate a server-provided bundle plan tier identifier string (generic, plan-agnostic). */
export function parseOmegaBundlePlanTier(value: unknown): OmegaBundlePlanTier | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > BUNDLE_PLAN_TIER_MAX_LENGTH) return undefined;
  if (hasControlCharacter(trimmed)) return undefined;
  return trimmed;
}

/** Validate a server-provided model tier badge slug (generic, plan-agnostic). */
export function parseOmegaModelTierBadge(value: unknown): OmegaModelTierBadge | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim().toLowerCase();
  return MODEL_TIER_BADGE_PATTERN.test(normalized) ? normalized : undefined;
}

/**
 * Parse a gateway/server bundle status payload (camelCase or snake_case, optionally wrapped in
 * `{ data }` or `{ bundle }`) into a validated {@link OmegaBillingBundleStatus}. Returns `undefined`
 * when required contract fields (`planTier`, finite `usagePct` or rolling window percentage) are
 * missing or invalid.
 */
export function parseOmegaBillingBundleStatus(raw: unknown): OmegaBillingBundleStatus | undefined {
  const root = unwrapBundleEnvelope(raw);
  if (root === undefined) return undefined;

  const planTier = parseOmegaBundlePlanTier(readEither(root, "planTier", "plan_tier"));
  if (planTier === undefined) return undefined;

  const window5hPct = parseOptionalNullablePercent(readEither(root, "window5hPct", "window_5h_pct"));
  const windowWeeklyPct = parseOptionalNullablePercent(readEither(root, "windowWeeklyPct", "window_weekly_pct"));

  const comingSoon = readBoolean(readEither(root, "comingSoon", "coming_soon"));
  const comingSoonLabel = readNonEmptyString(readEither(root, "comingSoonLabel", "coming_soon_label"));

  const rawUsagePct = readEither(root, "usagePct", "usage_pct");
  let usagePct: number | undefined;
  if (rawUsagePct !== undefined) {
    usagePct = parsePercent(rawUsagePct);
  } else if (typeof window5hPct === "number" || typeof windowWeeklyPct === "number") {
    usagePct = Math.max(
      typeof window5hPct === "number" ? window5hPct : 0,
      typeof windowWeeklyPct === "number" ? windowWeeklyPct : 0
    );
  } else if (comingSoon === true) {
    usagePct = 0;
  }
  if (usagePct === undefined) return undefined;

  const schemaVersionRaw = readNonEmptyString(readEither(root, "schemaVersion", "schema_version"));
  if (schemaVersionRaw !== undefined && schemaVersionRaw !== "omega-bundle-status/v1") {
    return undefined;
  }

  const tierName =
    readNonEmptyString(readEither(root, "tierName", "tier_name")) ??
    readNonEmptyString(readEither(root, "planName", "plan_name"));
  const promoObj = isBillingRecord(ownBillingField(root, "promo"))
    ? (ownBillingField(root, "promo") as Record<string, unknown>)
    : undefined;
  const waveObj = isBillingRecord(ownBillingField(root, "wave"))
    ? (ownBillingField(root, "wave") as Record<string, unknown>)
    : undefined;
  const promoActive = readBoolean(readEither(root, "promoActive", "promo_active")) ?? false;
  const promoLabel =
    readNonEmptyString(readEither(root, "promoLabel", "promo_label")) ??
    (promoObj !== undefined ? readNonEmptyString(readEither(promoObj, "label", "promo_label")) : undefined);
  const promoExpiresAt =
    readIsoTimestamp(readEither(root, "promoExpiresAt", "promo_expires_at")) ??
    (promoObj !== undefined ? readIsoTimestamp(readEither(promoObj, "expiresAt", "expires_at")) : undefined);
  const noAutoChargeNotice =
    readNonEmptyString(readEither(root, "noAutoChargeNotice", "no_auto_charge_notice")) ??
    (promoObj !== undefined
      ? readNonEmptyString(readEither(promoObj, "noAutoChargeNotice", "no_auto_charge_notice"))
      : undefined);

  const window5hUsedUsd = parseOptionalUsdOrMicros(
    root,
    "window5hUsedUsd",
    "window_5h_used_usd",
    "window5hUsedMicros",
    "window_5h_used_micros"
  );
  const window5hLimitUsd = parseOptionalUsdOrMicros(
    root,
    "window5hLimitUsd",
    "window_5h_limit_usd",
    "window5hLimitMicros",
    "window_5h_limit_micros"
  );
  const window5hResetsAt = readIsoTimestamp(readEither(root, "window5hResetsAt", "window_5h_resets_at"));

  const windowWeeklyUsedUsd = parseOptionalUsdOrMicros(
    root,
    "windowWeeklyUsedUsd",
    "window_weekly_used_usd",
    "windowWeeklyUsedMicros",
    "window_weekly_used_micros"
  );
  const windowWeeklyLimitUsd = parseOptionalUsdOrMicros(
    root,
    "windowWeeklyLimitUsd",
    "window_weekly_limit_usd",
    "windowWeeklyLimitMicros",
    "window_weekly_limit_micros"
  );
  const windowWeeklyResetsAt = readIsoTimestamp(readEither(root, "windowWeeklyResetsAt", "window_weekly_resets_at"));
  const windowResetsAt =
    readIsoTimestamp(readEither(root, "windowResetsAt", "window_resets_at")) ??
    (window5hPct !== null ? window5hResetsAt : undefined) ??
    windowWeeklyResetsAt;

  const dailyRequestsUsed = parseNonNegativeSafeInt(readEither(root, "dailyRequestsUsed", "daily_requests_used"));
  const dailyRequestsLimit = parseNonNegativeSafeInt(readEither(root, "dailyRequestsLimit", "daily_requests_limit"));

  const fallbackActive =
    readBoolean(readEither(root, "fallbackActive", "fallback_active")) ??
    readBoolean(readEither(root, "slowLaneActive", "slow_lane_active")) ??
    false;
  const zdrVerified = readBoolean(readEither(root, "zdrVerified", "zdr_verified")) ?? false;
  const usageBySurface = parseUsageBySurface(
    readEither(root, "usageBySurface", "usage_by_surface") ?? readEither(root, "bySurface", "by_surface")
  );
  const usageSource = readNonEmptyString(readEither(root, "usageSource", "usage_source"));
  const usageDegraded = readBoolean(readEither(root, "usageDegraded", "usage_degraded"));
  const autoChargeAfterPromo =
    readBoolean(readEither(root, "autoChargeAfterPromo", "auto_charge_after_promo")) ??
    readBoolean(readEither(root, "autoChargeOnExpiry", "auto_charge_on_expiry"));
  const promoWave = readNonEmptyString(readEither(root, "promoWave", "promo_wave"));
  const waitlistRaw =
    readFiniteNumber(readEither(root, "waitlistPosition", "waitlist_position")) ??
    (waveObj !== undefined ? readFiniteNumber(readEither(waveObj, "waitlistPosition", "waitlist_position")) : undefined);
  const waitlistPosition =
    waitlistRaw !== undefined && Number.isSafeInteger(waitlistRaw) && waitlistRaw >= 1 ? waitlistRaw : undefined;

  const parsedBadges = parseModelTierBadges(readEither(root, "modelTierBadges", "model_tier_badges"));
  const explicitBadgesById = parseModelBadgesByIdMap(readEither(root, "modelBadgesById", "model_badges_by_id"));
  const explicitBadgeLabelsById = parseStringMap(
    readEither(root, "modelBadgeLabelsById", "model_badge_labels_by_id")
  );
  const explicitBadgeLabels = parseBadgeLabelMap(readEither(root, "badgeLabels", "badge_labels"));
  const modelPools = parseModelPools(readEither(root, "modelPools", "model_pools") ?? ownBillingField(root, "pools"));

  const mergedBadgesById = mergeStringRecords(parsedBadges.byId, explicitBadgesById);
  const mergedBadgeLabelsById = mergeStringRecords(parsedBadges.labelsById, explicitBadgeLabelsById);
  const poolBadgeLabels = collectPoolBadgeLabels(modelPools);
  const mergedBadgeLabels = mergeStringRecords(poolBadgeLabels, parsedBadges.badgeLabels, explicitBadgeLabels);
  const allBadges = collectUniqueBadges(parsedBadges.badges, mergedBadgesById);

  return {
    ...(schemaVersionRaw === "omega-bundle-status/v1" ? { schemaVersion: "omega-bundle-status/v1" as const } : {}),
    planTier,
    ...(tierName !== undefined ? { tierName } : {}),
    ...(comingSoon !== undefined ? { comingSoon } : {}),
    ...(comingSoonLabel !== undefined ? { comingSoonLabel } : {}),
    promoActive,
    ...(promoLabel !== undefined ? { promoLabel } : {}),
    ...(promoExpiresAt !== undefined ? { promoExpiresAt } : {}),
    ...(noAutoChargeNotice !== undefined ? { noAutoChargeNotice } : {}),
    usagePct,
    ...(window5hPct !== undefined ? { window5hPct } : {}),
    ...(window5hUsedUsd !== undefined ? { window5hUsedUsd } : {}),
    ...(window5hLimitUsd !== undefined ? { window5hLimitUsd } : {}),
    ...(window5hResetsAt !== undefined ? { window5hResetsAt } : {}),
    ...(windowWeeklyPct !== undefined ? { windowWeeklyPct } : {}),
    ...(windowWeeklyUsedUsd !== undefined ? { windowWeeklyUsedUsd } : {}),
    ...(windowWeeklyLimitUsd !== undefined ? { windowWeeklyLimitUsd } : {}),
    ...(windowWeeklyResetsAt !== undefined ? { windowWeeklyResetsAt } : {}),
    ...(windowResetsAt !== undefined ? { windowResetsAt } : {}),
    ...(dailyRequestsUsed !== undefined ? { dailyRequestsUsed } : {}),
    ...(dailyRequestsLimit !== undefined ? { dailyRequestsLimit } : {}),
    fallbackActive,
    modelTierBadges: allBadges,
    ...(mergedBadgesById !== undefined ? { modelBadgesById: mergedBadgesById } : {}),
    ...(mergedBadgeLabelsById !== undefined ? { modelBadgeLabelsById: mergedBadgeLabelsById } : {}),
    ...(mergedBadgeLabels !== undefined ? { badgeLabels: mergedBadgeLabels } : {}),
    zdrVerified,
    ...(usageBySurface !== undefined ? { usageBySurface } : {}),
    ...(usageSource !== undefined ? { usageSource } : {}),
    ...(usageDegraded !== undefined ? { usageDegraded } : {}),
    ...(autoChargeAfterPromo !== undefined ? { autoChargeAfterPromo } : {}),
    ...(promoWave !== undefined ? { promoWave } : {}),
    ...(waitlistPosition !== undefined ? { waitlistPosition } : {}),
    ...(modelPools !== undefined ? { modelPools } : {})
  };
}

function isBillingRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function ownBillingField(record: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

function readEither(record: Record<string, unknown>, camel: string, snake: string): unknown {
  const first = ownBillingField(record, camel);
  return first !== undefined ? first : ownBillingField(record, snake);
}

function unwrapBundleEnvelope(raw: unknown): Record<string, unknown> | undefined {
  if (!isBillingRecord(raw)) return undefined;
  if (readEither(raw, "planTier", "plan_tier") !== undefined) return raw;
  const bundle = ownBillingField(raw, "bundleStatus") ?? ownBillingField(raw, "bundle_status") ?? ownBillingField(raw, "bundle");
  if (isBillingRecord(bundle)) return bundle;
  const data = ownBillingField(raw, "data");
  if (isBillingRecord(data)) {
    if (readEither(data, "planTier", "plan_tier") !== undefined) return data;
    const nestedBundle =
      ownBillingField(data, "bundleStatus") ?? ownBillingField(data, "bundle_status") ?? ownBillingField(data, "bundle");
    if (isBillingRecord(nestedBundle)) return nestedBundle;
  }
  return undefined;
}

function readBoolean(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function readNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function readIsoTimestamp(value: unknown): string | undefined {
  const text = readNonEmptyString(value);
  if (text === undefined) return undefined;
  return Number.isFinite(Date.parse(text)) ? text : undefined;
}

function readFiniteNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim().length > 0) {
    const parsed = Number(value.trim());
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function parsePercent(value: unknown): number | undefined {
  const parsed = readFiniteNumber(value);
  if (parsed === undefined || parsed < 0 || parsed > 100) return undefined;
  return parsed;
}

function parseOptionalNullablePercent(value: unknown): number | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  return parsePercent(value);
}

function parseNonNegativeSafeInt(value: unknown): number | undefined {
  const parsed = readFiniteNumber(value);
  if (parsed === undefined || !Number.isSafeInteger(parsed) || parsed < 0) return undefined;
  return parsed;
}

function parseOptionalUsdOrMicros(
  record: Record<string, unknown>,
  usdCamel: string,
  usdSnake: string,
  microsCamel: string,
  microsSnake: string
): number | undefined {
  const usd = readFiniteNumber(readEither(record, usdCamel, usdSnake));
  if (usd !== undefined && usd >= 0) return usd;
  const micros = readFiniteNumber(readEither(record, microsCamel, microsSnake));
  if (micros !== undefined && micros >= 0) return micros / 1_000_000;
  return undefined;
}

function isSafeRecordKey(key: string): boolean {
  return key.length > 0 && key !== "__proto__" && key !== "constructor" && key !== "prototype";
}

function parseUsageBySurface(value: unknown): Readonly<Record<string, OmegaBundleSurfaceUsage>> | undefined {
  if (!isBillingRecord(value)) return undefined;
  const out: Record<string, OmegaBundleSurfaceUsage> = Object.create(null) as Record<string, OmegaBundleSurfaceUsage>;
  let count = 0;
  for (const key of Object.keys(value)) {
    if (!isSafeRecordKey(key)) continue;
    const trimmedKey = key.trim();
    if (!isSafeRecordKey(trimmedKey)) continue;
    const entry = ownBillingField(value, key);
    if (!isBillingRecord(entry)) continue;
    const spentUsd =
      parseOptionalUsdOrMicros(entry, "spentUsd", "spent_usd", "spentMicros", "spent_micros") ??
      parseOptionalUsdOrMicros(entry, "usedUsd", "used_usd", "usedMicros", "used_micros");
    const requests = parseNonNegativeSafeInt(
      readEither(entry, "requests", "request_count") ?? ownBillingField(entry, "requestCount")
    );
    if (spentUsd === undefined && requests === undefined) continue;
    out[trimmedKey] = {
      ...(spentUsd !== undefined ? { spentUsd } : {}),
      ...(requests !== undefined ? { requests } : {})
    };
    count += 1;
  }
  return count > 0 ? Object.fromEntries(Object.entries(out)) : undefined;
}

function parseModelBadgesByIdMap(value: unknown): Readonly<Record<string, OmegaModelTierBadge>> | undefined {
  if (!isBillingRecord(value)) return undefined;
  const byId: Record<string, OmegaModelTierBadge> = Object.create(null) as Record<string, OmegaModelTierBadge>;
  let count = 0;
  for (const key of Object.keys(value)) {
    if (!isSafeRecordKey(key)) continue;
    const badge = parseOmegaModelTierBadge(ownBillingField(value, key));
    if (badge === undefined) continue;
    byId[key] = badge;
    count += 1;
  }
  return count > 0 ? Object.fromEntries(Object.entries(byId)) : undefined;
}

function parseStringMap(value: unknown): Readonly<Record<string, string>> | undefined {
  if (!isBillingRecord(value)) return undefined;
  const out: Record<string, string> = Object.create(null) as Record<string, string>;
  let count = 0;
  for (const key of Object.keys(value)) {
    if (!isSafeRecordKey(key)) continue;
    const text = readNonEmptyString(ownBillingField(value, key));
    if (text === undefined) continue;
    out[key] = text;
    count += 1;
  }
  return count > 0 ? Object.fromEntries(Object.entries(out)) : undefined;
}

function parseBadgeLabelMap(value: unknown): Readonly<Record<string, string>> | undefined {
  if (!isBillingRecord(value)) return undefined;
  const out: Record<string, string> = Object.create(null) as Record<string, string>;
  let count = 0;
  for (const key of Object.keys(value)) {
    if (!isSafeRecordKey(key)) continue;
    const badge = parseOmegaModelTierBadge(key);
    const label = readNonEmptyString(ownBillingField(value, key));
    if (badge === undefined || label === undefined) continue;
    out[badge] = label;
    count += 1;
  }
  return count > 0 ? Object.fromEntries(Object.entries(out)) : undefined;
}

function mergeStringRecords(
  ...records: readonly (Readonly<Record<string, string>> | undefined)[]
): Readonly<Record<string, string>> | undefined {
  const merged: Record<string, string> = Object.create(null) as Record<string, string>;
  let count = 0;
  for (const record of records) {
    if (record === undefined) continue;
    for (const key of Object.keys(record)) {
      if (!isSafeRecordKey(key) || !Object.hasOwn(record, key)) continue;
      const val = record[key];
      if (typeof val !== "string" || val.length === 0) continue;
      if (!Object.hasOwn(merged, key)) count += 1;
      merged[key] = val;
    }
  }
  return count > 0 ? Object.fromEntries(Object.entries(merged)) : undefined;
}

function collectUniqueBadges(
  badges: readonly OmegaModelTierBadge[],
  byId: Readonly<Record<string, OmegaModelTierBadge>> | undefined
): readonly OmegaModelTierBadge[] {
  const seen = new Set<OmegaModelTierBadge>(badges);
  if (byId !== undefined) {
    for (const key of Object.keys(byId)) {
      if (!Object.hasOwn(byId, key)) continue;
      const badge = byId[key];
      if (badge !== undefined) seen.add(badge);
    }
  }
  return [...seen];
}

function collectPoolBadgeLabels(
  pools: readonly OmegaBundleModelPoolStatus[] | undefined
): Readonly<Record<string, string>> | undefined {
  if (pools === undefined) return undefined;
  const out: Record<string, string> = Object.create(null) as Record<string, string>;
  let count = 0;
  for (const pool of pools) {
    if (pool.badgeLabel === undefined || Object.hasOwn(out, pool.badge)) continue;
    out[pool.badge] = pool.badgeLabel;
    count += 1;
  }
  return count > 0 ? Object.fromEntries(Object.entries(out)) : undefined;
}

function parseModelTierBadges(value: unknown): {
  readonly badges: readonly OmegaModelTierBadge[];
  readonly byId?: Readonly<Record<string, OmegaModelTierBadge>>;
  readonly labelsById?: Readonly<Record<string, string>>;
  readonly badgeLabels?: Readonly<Record<string, string>>;
} {
  if (typeof value === "string") {
    const single = parseOmegaModelTierBadge(value);
    return { badges: single !== undefined ? [single] : [] };
  }
  if (Array.isArray(value)) {
    const seen = new Set<OmegaModelTierBadge>();
    const badgeLabels: Record<string, string> = Object.create(null) as Record<string, string>;
    let labelCount = 0;
    for (const item of value) {
      if (isBillingRecord(item)) {
        const badge = parseOmegaModelTierBadge(readEither(item, "badge", "tier_badge"));
        if (badge === undefined) continue;
        seen.add(badge);
        const label = readNonEmptyString(
          readEither(item, "badgeLabel", "badge_label") ?? ownBillingField(item, "label")
        );
        if (label !== undefined && !Object.hasOwn(badgeLabels, badge)) {
          badgeLabels[badge] = label;
          labelCount += 1;
        }
      } else {
        const badge = parseOmegaModelTierBadge(item);
        if (badge !== undefined) seen.add(badge);
      }
    }
    return {
      badges: [...seen],
      ...(labelCount > 0 ? { badgeLabels: Object.fromEntries(Object.entries(badgeLabels)) } : {})
    };
  }
  if (isBillingRecord(value)) {
    const seen = new Set<OmegaModelTierBadge>();
    const byId: Record<string, OmegaModelTierBadge> = Object.create(null) as Record<string, OmegaModelTierBadge>;
    const labelsById: Record<string, string> = Object.create(null) as Record<string, string>;
    const badgeLabels: Record<string, string> = Object.create(null) as Record<string, string>;
    let count = 0;
    let labelsByIdCount = 0;
    let badgeLabelsCount = 0;
    for (const key of Object.keys(value)) {
      if (!isSafeRecordKey(key)) continue;
      const entry = ownBillingField(value, key);
      const badge = isBillingRecord(entry)
        ? parseOmegaModelTierBadge(readEither(entry, "badge", "tier_badge"))
        : parseOmegaModelTierBadge(entry);
      if (badge === undefined) continue;
      byId[key] = badge;
      seen.add(badge);
      count += 1;
      if (isBillingRecord(entry)) {
        const label = readNonEmptyString(
          readEither(entry, "badgeLabel", "badge_label") ?? ownBillingField(entry, "label")
        );
        if (label !== undefined) {
          labelsById[key] = label;
          labelsByIdCount += 1;
          if (!Object.hasOwn(badgeLabels, badge)) {
            badgeLabels[badge] = label;
            badgeLabelsCount += 1;
          }
        }
      }
    }
    return {
      badges: [...seen],
      ...(count > 0 ? { byId: Object.fromEntries(Object.entries(byId)) } : {}),
      ...(labelsByIdCount > 0 ? { labelsById: Object.fromEntries(Object.entries(labelsById)) } : {}),
      ...(badgeLabelsCount > 0 ? { badgeLabels: Object.fromEntries(Object.entries(badgeLabels)) } : {})
    };
  }
  return { badges: [] };
}

function parseModelPools(value: unknown): readonly OmegaBundleModelPoolStatus[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const pools: OmegaBundleModelPoolStatus[] = [];
  for (const item of value) {
    if (!isBillingRecord(item)) continue;
    const modelId = readNonEmptyString(readEither(item, "modelId", "model_id"));
    const badge = parseOmegaModelTierBadge(readEither(item, "badge", "tier_badge"));
    if (modelId === undefined || badge === undefined) continue;
    const allowanceUsd =
      readFiniteNumber(readEither(item, "allowanceUsd", "allowance_usd")) ??
      readFiniteNumber(readEither(item, "limitUsd", "limit_usd"));
    const usedUsd = readFiniteNumber(readEither(item, "usedUsd", "used_usd"));
    const usagePct = parsePercent(readEither(item, "usagePct", "usage_pct"));
    const badgeLabel = readNonEmptyString(
      readEither(item, "badgeLabel", "badge_label") ?? ownBillingField(item, "label")
    );
    const zdrVerified = readBoolean(readEither(item, "zdrVerified", "zdr_verified")) ?? false;
    pools.push({
      modelId,
      ...(allowanceUsd !== undefined && allowanceUsd >= 0 ? { allowanceUsd } : {}),
      ...(usedUsd !== undefined && usedUsd >= 0 ? { usedUsd } : {}),
      ...(usagePct !== undefined ? { usagePct } : {}),
      badge,
      ...(badgeLabel !== undefined ? { badgeLabel } : {}),
      zdrVerified
    });
  }
  return pools.length > 0 ? pools : undefined;
}
