import type {
  OmegaAuthRefreshFailure,
  OmegaAuthRefreshFailureKind,
  OmegaBillingBundleStatus,
  OmegaBundleModelPoolStatus,
  OmegaBundlePlanTier,
  OmegaBundleSurfaceUsage,
  OmegaModelTierBadge,
} from "@omega/managed-client";

/**
 * Zero-runtime-dependency mirror of the pure parsers `gateway-client.ts` needs from
 * `@omega/managed-client`, keeping `@omega/managed-client` out of the `omega chat` startup graph.
 */

const BUNDLE_PLAN_TIER_MAX_LENGTH = 128;
const MODEL_TIER_BADGE_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/**
 * Inspect an error or server payload for a rotating refresh-token failure (including refresh-token reuse
 * revocation: `token_family_revoked` / `TOKEN_FAMILY_REVOKED`). Returns `undefined` for unrelated errors.
 */
export function readAuthRefreshFailure(error: unknown): OmegaAuthRefreshFailure | undefined {
  if (!isPlainRecord(error)) return undefined;
  const status = typeof own(error, "status") === "number" ? (own(error, "status") as number) : 401;
  const body = isPlainRecord(own(error, "body"))
    ? (own(error, "body") as Record<string, unknown>)
    : error;
  const nested = isPlainRecord(own(body, "error"))
    ? (own(body, "error") as Record<string, unknown>)
    : undefined;
  const details =
    nested !== undefined && isPlainRecord(own(nested, "details"))
      ? (own(nested, "details") as Record<string, unknown>)
      : isPlainRecord(own(body, "details"))
        ? (own(body, "details") as Record<string, unknown>)
        : undefined;

  const rawCode =
    nonEmptyText(own(nested, "code")) ??
    nonEmptyText(own(body, "code")) ??
    nonEmptyText(own(error, "code")) ??
    (typeof own(body, "error") === "string" ? nonEmptyText(own(body, "error")) : undefined);
  const flaggedFamilyRevoked =
    own(error, "tokenFamilyRevoked") === true ||
    own(body, "familyRevoked") === true ||
    own(body, "family_revoked") === true ||
    own(nested, "familyRevoked") === true ||
    own(nested, "family_revoked") === true;

  const kind = classifyRefreshFailureCode(rawCode, flaggedFamilyRevoked);
  if (kind === undefined) return undefined;

  const message =
    nonEmptyText(own(nested, "message")) ??
    nonEmptyText(own(body, "message")) ??
    nonEmptyText(own(error, "message")) ??
    rawCode ??
    kind;
  const tokenFamilyId =
    nonEmptyText(own(details, "tokenFamilyId")) ??
    nonEmptyText(own(details, "token_family_id")) ??
    nonEmptyText(own(details, "familyId")) ??
    nonEmptyText(own(details, "family_id")) ??
    nonEmptyText(own(body, "tokenFamilyId")) ??
    nonEmptyText(own(body, "token_family_id")) ??
    nonEmptyText(own(body, "familyId")) ??
    nonEmptyText(own(body, "family_id"));
  const deviceId =
    nonEmptyText(own(details, "deviceId")) ??
    nonEmptyText(own(details, "device_id")) ??
    nonEmptyText(own(body, "deviceId")) ??
    nonEmptyText(own(body, "device_id"));

  return {
    status,
    kind,
    code: rawCode ?? kind,
    message,
    familyRevoked: kind === "token_family_revoked",
    ...(tokenFamilyId !== undefined ? { tokenFamilyId } : {}),
    ...(deviceId !== undefined ? { deviceId } : {}),
  };
}

function classifyRefreshFailureCode(
  rawCode: string | undefined,
  flaggedFamilyRevoked: boolean,
): OmegaAuthRefreshFailureKind | undefined {
  if (flaggedFamilyRevoked) return "token_family_revoked";
  if (rawCode === undefined) return undefined;
  const normalized = rawCode.trim().toLowerCase();
  if (
    normalized === "token_family_revoked" ||
    normalized === "refresh_token_reused" ||
    normalized === "refresh_token_reuse_detected"
  ) {
    return "token_family_revoked";
  }
  if (normalized === "refresh_token_expired") return "refresh_token_expired";
  if (normalized === "refresh_token_invalid" || normalized === "invalid_refresh_token")
    return "refresh_token_invalid";
  if (normalized === "device_mismatch" || normalized === "refresh_device_mismatch")
    return "device_mismatch";
  if (normalized === "device_limit_exceeded" || normalized === "tui_device_limit_exceeded")
    return "device_limit_exceeded";
  return undefined;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function own(record: Record<string, unknown> | undefined, key: string): unknown {
  return record !== undefined && Object.hasOwn(record, key) ? record[key] : undefined;
}

function nonEmptyText(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function hasControlCharacter(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function parseOmegaBundlePlanTier(value: unknown): OmegaBundlePlanTier | undefined {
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
 * `{ data }` or `{ bundle }`) into a validated {@link OmegaBillingBundleStatus}.
 */
export function parseOmegaBillingBundleStatus(raw: unknown): OmegaBillingBundleStatus | undefined {
  const root = unwrapBundleEnvelope(raw);
  if (root === undefined) return undefined;

  const planTier = parseOmegaBundlePlanTier(readEither(root, "planTier", "plan_tier"));
  if (planTier === undefined) return undefined;

  const window5hPct = parseOptionalNullablePercent(
    readEither(root, "window5hPct", "window_5h_pct"),
  );
  const windowWeeklyPct = parseOptionalNullablePercent(
    readEither(root, "windowWeeklyPct", "window_weekly_pct"),
  );

  const comingSoon = readBoolean(readEither(root, "comingSoon", "coming_soon"));
  const comingSoonLabel = readNonEmptyString(
    readEither(root, "comingSoonLabel", "coming_soon_label"),
  );

  const rawUsagePct = readEither(root, "usagePct", "usage_pct");
  let usagePct: number | undefined;
  if (rawUsagePct !== undefined) {
    usagePct = parsePercent(rawUsagePct);
  } else if (typeof window5hPct === "number" || typeof windowWeeklyPct === "number") {
    usagePct = Math.max(
      typeof window5hPct === "number" ? window5hPct : 0,
      typeof windowWeeklyPct === "number" ? windowWeeklyPct : 0,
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
    (promoObj !== undefined
      ? readNonEmptyString(readEither(promoObj, "label", "promo_label"))
      : undefined);
  const promoExpiresAt =
    readIsoTimestamp(readEither(root, "promoExpiresAt", "promo_expires_at")) ??
    (promoObj !== undefined
      ? readIsoTimestamp(readEither(promoObj, "expiresAt", "expires_at"))
      : undefined);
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
    "window_5h_used_micros",
  );
  const window5hLimitUsd = parseOptionalUsdOrMicros(
    root,
    "window5hLimitUsd",
    "window_5h_limit_usd",
    "window5hLimitMicros",
    "window_5h_limit_micros",
  );
  const window5hResetsAt = readIsoTimestamp(
    readEither(root, "window5hResetsAt", "window_5h_resets_at"),
  );

  const windowWeeklyUsedUsd = parseOptionalUsdOrMicros(
    root,
    "windowWeeklyUsedUsd",
    "window_weekly_used_usd",
    "windowWeeklyUsedMicros",
    "window_weekly_used_micros",
  );
  const windowWeeklyLimitUsd = parseOptionalUsdOrMicros(
    root,
    "windowWeeklyLimitUsd",
    "window_weekly_limit_usd",
    "windowWeeklyLimitMicros",
    "window_weekly_limit_micros",
  );
  const windowWeeklyResetsAt = readIsoTimestamp(
    readEither(root, "windowWeeklyResetsAt", "window_weekly_resets_at"),
  );
  const windowResetsAt =
    readIsoTimestamp(readEither(root, "windowResetsAt", "window_resets_at")) ??
    (window5hPct !== null ? window5hResetsAt : undefined) ??
    windowWeeklyResetsAt;

  const dailyRequestsUsed = parseNonNegativeSafeInt(
    readEither(root, "dailyRequestsUsed", "daily_requests_used"),
  );
  const dailyRequestsLimit = parseNonNegativeSafeInt(
    readEither(root, "dailyRequestsLimit", "daily_requests_limit"),
  );

  const fallbackActive =
    readBoolean(readEither(root, "fallbackActive", "fallback_active")) ??
    readBoolean(readEither(root, "slowLaneActive", "slow_lane_active")) ??
    false;
  const zdrVerified = readBoolean(readEither(root, "zdrVerified", "zdr_verified")) ?? false;
  const usageBySurface = parseUsageBySurface(
    readEither(root, "usageBySurface", "usage_by_surface") ??
      readEither(root, "bySurface", "by_surface"),
  );
  const usageSource = readNonEmptyString(readEither(root, "usageSource", "usage_source"));
  const usageDegraded = readBoolean(readEither(root, "usageDegraded", "usage_degraded"));
  const autoChargeAfterPromo =
    readBoolean(readEither(root, "autoChargeAfterPromo", "auto_charge_after_promo")) ??
    readBoolean(readEither(root, "autoChargeOnExpiry", "auto_charge_on_expiry"));
  const promoWave = readNonEmptyString(readEither(root, "promoWave", "promo_wave"));
  const waitlistRaw =
    readFiniteNumber(readEither(root, "waitlistPosition", "waitlist_position")) ??
    (waveObj !== undefined
      ? readFiniteNumber(readEither(waveObj, "waitlistPosition", "waitlist_position"))
      : undefined);
  const waitlistPosition =
    waitlistRaw !== undefined && Number.isSafeInteger(waitlistRaw) && waitlistRaw >= 1
      ? waitlistRaw
      : undefined;

  const parsedBadges = parseModelTierBadges(
    readEither(root, "modelTierBadges", "model_tier_badges"),
  );
  const explicitBadgesById = parseModelBadgesByIdMap(
    readEither(root, "modelBadgesById", "model_badges_by_id"),
  );
  const explicitBadgeLabelsById = parseStringMap(
    readEither(root, "modelBadgeLabelsById", "model_badge_labels_by_id"),
  );
  const explicitBadgeLabels = parseBadgeLabelMap(readEither(root, "badgeLabels", "badge_labels"));
  const modelPools = parseModelPools(
    readEither(root, "modelPools", "model_pools") ?? ownBillingField(root, "pools"),
  );

  const mergedBadgesById = mergeStringRecords(parsedBadges.byId, explicitBadgesById);
  const mergedBadgeLabelsById = mergeStringRecords(
    parsedBadges.labelsById,
    explicitBadgeLabelsById,
  );
  const poolBadgeLabels = collectPoolBadgeLabels(modelPools);
  const mergedBadgeLabels = mergeStringRecords(
    poolBadgeLabels,
    parsedBadges.badgeLabels,
    explicitBadgeLabels,
  );
  const allBadges = collectUniqueBadges(parsedBadges.badges, mergedBadgesById);

  return {
    ...(schemaVersionRaw === "omega-bundle-status/v1"
      ? { schemaVersion: "omega-bundle-status/v1" as const }
      : {}),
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
    ...(modelPools !== undefined ? { modelPools } : {}),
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
  const bundle =
    ownBillingField(raw, "bundleStatus") ??
    ownBillingField(raw, "bundle_status") ??
    ownBillingField(raw, "bundle");
  if (isBillingRecord(bundle)) return bundle;
  const data = ownBillingField(raw, "data");
  if (isBillingRecord(data)) {
    if (readEither(data, "planTier", "plan_tier") !== undefined) return data;
    const nestedBundle =
      ownBillingField(data, "bundleStatus") ??
      ownBillingField(data, "bundle_status") ??
      ownBillingField(data, "bundle");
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
  microsSnake: string,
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

function parseUsageBySurface(
  value: unknown,
): Readonly<Record<string, OmegaBundleSurfaceUsage>> | undefined {
  if (!isBillingRecord(value)) return undefined;
  const out: Record<string, OmegaBundleSurfaceUsage> = Object.create(null) as Record<
    string,
    OmegaBundleSurfaceUsage
  >;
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
      readEither(entry, "requests", "request_count") ?? ownBillingField(entry, "requestCount"),
    );
    if (spentUsd === undefined && requests === undefined) continue;
    out[trimmedKey] = {
      ...(spentUsd !== undefined ? { spentUsd } : {}),
      ...(requests !== undefined ? { requests } : {}),
    };
    count += 1;
  }
  return count > 0 ? Object.fromEntries(Object.entries(out)) : undefined;
}

function parseModelBadgesByIdMap(
  value: unknown,
): Readonly<Record<string, OmegaModelTierBadge>> | undefined {
  if (!isBillingRecord(value)) return undefined;
  const byId: Record<string, OmegaModelTierBadge> = Object.create(null) as Record<
    string,
    OmegaModelTierBadge
  >;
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
  byId: Readonly<Record<string, OmegaModelTierBadge>> | undefined,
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
  pools: readonly OmegaBundleModelPoolStatus[] | undefined,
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
          readEither(item, "badgeLabel", "badge_label") ?? ownBillingField(item, "label"),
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
      ...(labelCount > 0 ? { badgeLabels: Object.fromEntries(Object.entries(badgeLabels)) } : {}),
    };
  }
  if (isBillingRecord(value)) {
    const seen = new Set<OmegaModelTierBadge>();
    const byId: Record<string, OmegaModelTierBadge> = Object.create(null) as Record<
      string,
      OmegaModelTierBadge
    >;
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
          readEither(entry, "badgeLabel", "badge_label") ?? ownBillingField(entry, "label"),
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
      ...(labelsByIdCount > 0
        ? { labelsById: Object.fromEntries(Object.entries(labelsById)) }
        : {}),
      ...(badgeLabelsCount > 0
        ? { badgeLabels: Object.fromEntries(Object.entries(badgeLabels)) }
        : {}),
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
      readEither(item, "badgeLabel", "badge_label") ?? ownBillingField(item, "label"),
    );
    const zdrVerified = readBoolean(readEither(item, "zdrVerified", "zdr_verified")) ?? false;
    pools.push({
      modelId,
      ...(allowanceUsd !== undefined && allowanceUsd >= 0 ? { allowanceUsd } : {}),
      ...(usedUsd !== undefined && usedUsd >= 0 ? { usedUsd } : {}),
      ...(usagePct !== undefined ? { usagePct } : {}),
      badge,
      ...(badgeLabel !== undefined ? { badgeLabel } : {}),
      zdrVerified,
    });
  }
  return pools.length > 0 ? pools : undefined;
}
