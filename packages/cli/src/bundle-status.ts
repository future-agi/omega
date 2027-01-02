import type {
  OmegaBillingBundleStatus,
  OmegaBundleSurfaceUsage,
  OmegaModelTierBadge,
} from "@omega/managed-client";

/**
 * Pure, plan-agnostic formatting and filtering helpers for the public Omega bundle status contract.
 * Consumes only server-provided labels and metrics from `@omega/managed-client` — never hardcodes
 * commercial plans, prices, promotional dates, or entitlements in OSS packages.
 */

const SURFACE_DISPLAY_NAMES: Readonly<Record<string, string>> = Object.freeze({
  omega_tui: "TUI",
  omega_console: "Console",
  omega_eval: "Evals",
  api: "API",
});

/** Normalize a tier badge slug for case- and separator-insensitive matching (`foo-bar` === `foo_bar`). */
export function normalizeTierBadgeKey(badge: string): string {
  return badge.trim().toLowerCase().replace(/-/g, "_");
}

function humanizeSlug(slug: string, fallback: string): string {
  const words = slug
    .trim()
    .split(/[_\s-]+/u)
    .filter((part) => part.length > 0)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1));
  return words.length > 0 ? words.join(" ") : fallback;
}

/**
 * Render a model-list tier badge using the server-provided `badgeLabel` verbatim when present,
 * falling back to a generic humanized badge label (or `"Bundle"` when omitted).
 */
export function formatModelTierBadge(
  badge: OmegaModelTierBadge,
  options: {
    readonly badgeLabel?: string | undefined;
    readonly zdrVerified?: boolean | undefined;
  } = {},
): string {
  const explicitLabel = options.badgeLabel?.trim();
  if (explicitLabel !== undefined && explicitLabel.length > 0) {
    return explicitLabel;
  }
  const base = humanizeSlug(badge, "Bundle");
  if (options.zdrVerified === true && !/\bzdr\b/iu.test(base)) {
    return `${base} · ZDR`;
  }
  return base;
}

/** Return the server-provided coming-soon badge label (default `"Coming soon"`) when `comingSoon === true`. */
export function formatBundleComingSoonLabel(
  status: Pick<OmegaBillingBundleStatus, "comingSoon" | "comingSoonLabel">,
): string | undefined {
  if (status.comingSoon !== true) return undefined;
  const label = status.comingSoonLabel?.trim();
  return label !== undefined && label.length > 0 ? label : "Coming soon";
}

/**
 * Render the server-provided plan/tier name and optional promo label, falling back to generic
 * `"Plan"` / `"Promo"` strings when omitted by the server.
 */
export function formatBundlePlanTierLabel(
  status: Pick<OmegaBillingBundleStatus, "planTier" | "tierName" | "promoActive" | "promoLabel">,
): string {
  const tierName = status.tierName?.trim();
  const base = tierName !== undefined && tierName.length > 0 ? tierName : "Plan";
  if (!status.promoActive) {
    return base;
  }
  const promoRaw = status.promoLabel?.trim();
  const promo = promoRaw !== undefined && promoRaw.length > 0 ? promoRaw : "Promo";
  if (base.toLowerCase().includes(promo.toLowerCase())) {
    return base;
  }
  return `${base} · ${promo}`;
}

const MODEL_TIER_BADGE_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/** Parse a `--tier` CLI/TUI filter flag into a validated generic tier badge slug, or `undefined`. */
export function parseModelTierFilter(raw: string | undefined): OmegaModelTierBadge | undefined {
  if (raw === undefined) return undefined;
  const normalized = raw.trim().toLowerCase();
  return MODEL_TIER_BADGE_PATTERN.test(normalized) ? normalized : undefined;
}

/** Filter any model list by an optional tier badge slug (case- and hyphen/underscore-insensitive). */
export function filterModelsByTierBadge<T>(
  models: readonly T[],
  tierFilter: OmegaModelTierBadge | undefined,
  getBadge: (model: T) => OmegaModelTierBadge | undefined,
): readonly T[] {
  if (tierFilter === undefined) return models;
  const target = normalizeTierBadgeKey(tierFilter);
  return models.filter((model) => {
    const badge = getBadge(model);
    return badge !== undefined && normalizeTierBadgeKey(badge) === target;
  });
}

function ownRecordValue(
  record: Readonly<Record<string, string>> | undefined,
  key: string,
): string | undefined {
  if (record === undefined) return undefined;
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

/** Resolve a model's tier badge from explicit server metadata or the bundle status's per-model badge map. */
export function resolveModelTierBadge(
  modelId: string,
  explicitBadge: OmegaModelTierBadge | undefined,
  bundleStatus?: OmegaBillingBundleStatus,
): OmegaModelTierBadge | undefined {
  if (explicitBadge !== undefined) return explicitBadge;
  const map = bundleStatus?.modelBadgesById;
  const direct = ownRecordValue(map, modelId);
  if (direct !== undefined) return direct;
  const slash = modelId.indexOf("/");
  if (slash > 0) {
    return ownRecordValue(map, modelId.slice(slash + 1));
  }
  return undefined;
}

/** Resolve a server-provided display label for a model's tier badge, if supplied by the server. */
export function resolveModelTierBadgeLabel(
  modelId: string,
  explicitBadgeLabel: string | undefined,
  badge: OmegaModelTierBadge | undefined,
  bundleStatus?: OmegaBillingBundleStatus,
): string | undefined {
  const trimmedExplicit = explicitBadgeLabel?.trim();
  if (trimmedExplicit !== undefined && trimmedExplicit.length > 0) {
    return trimmedExplicit;
  }
  if (modelId.length > 0) {
    const byId = bundleStatus?.modelBadgeLabelsById;
    const direct = ownRecordValue(byId, modelId);
    if (direct !== undefined) return direct;
    const slash = modelId.indexOf("/");
    if (slash > 0) {
      const bare = ownRecordValue(byId, modelId.slice(slash + 1));
      if (bare !== undefined) return bare;
    }
  }
  if (badge !== undefined && bundleStatus?.badgeLabels !== undefined) {
    const exact = ownRecordValue(bundleStatus.badgeLabels, badge);
    if (exact !== undefined) return exact;
    const target = normalizeTierBadgeKey(badge);
    for (const key of Object.keys(bundleStatus.badgeLabels)) {
      if (!Object.hasOwn(bundleStatus.badgeLabels, key)) continue;
      if (normalizeTierBadgeKey(key) === target) {
        return bundleStatus.badgeLabels[key];
      }
    }
  }
  return undefined;
}

/** Format a percentage without trailing noise (e.g. `42%` or `42.5%`). */
export function formatBundlePercent(value: number): string {
  if (!Number.isFinite(value)) return "0%";
  const clamped = Math.max(0, Math.min(100, value));
  const rounded = Math.round(clamped * 10) / 10;
  return Number.isInteger(rounded) ? `${rounded}%` : `${rounded.toFixed(1)}%`;
}

/** Format a USD meter amount concisely (preserving sub-cent figures). */
export function formatBundleUsd(usd: number): string {
  if (!Number.isFinite(usd) || usd < 0) return "$0.00";
  if (usd > 0 && usd < 0.01) return `$${usd.toFixed(4)}`;
  return `$${usd.toFixed(2)}`;
}

/** Format an ISO reset/expiry instant concisely in UTC (`YYYY-MM-DD HH:MM UTC`). */
export function formatUtcTimestamp(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  const d = new Date(ms);
  const yyyy = d.getUTCFullYear();
  const mm = String(d.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(d.getUTCDate()).padStart(2, "0");
  const hh = String(d.getUTCHours()).padStart(2, "0");
  const min = String(d.getUTCMinutes()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd} ${hh}:${min} UTC`;
}

/** Human relative countdown for a future ISO timestamp, e.g. `in 2h 15m` or `in 3d 4h`. */
export function formatResetCountdown(
  iso: string | undefined,
  now: Date = new Date(),
): string | undefined {
  if (iso === undefined) return undefined;
  const targetMs = Date.parse(iso);
  if (!Number.isFinite(targetMs)) return undefined;
  const deltaMs = targetMs - now.getTime();
  if (deltaMs <= 0) return "now";
  const totalMinutes = Math.ceil(deltaMs / 60_000);
  const days = Math.floor(totalMinutes / (24 * 60));
  const hours = Math.floor((totalMinutes % (24 * 60)) / 60);
  const minutes = totalMinutes % 60;
  if (days > 0) return hours > 0 ? `in ${days}d ${hours}h` : `in ${days}d`;
  if (hours > 0) return minutes > 0 ? `in ${hours}h ${minutes}m` : `in ${hours}h`;
  return `in ${minutes}m`;
}

/** Format per-surface usage breakdown entries into concise pills (e.g. `TUI $4.50 (12 req)`). */
export function formatUsageBySurfaceParts(
  usageBySurface: Readonly<Record<string, OmegaBundleSurfaceUsage>> | undefined,
): readonly string[] {
  if (usageBySurface === undefined) return [];
  const parts: string[] = [];
  for (const key of Object.keys(usageBySurface)) {
    if (!Object.hasOwn(usageBySurface, key)) continue;
    const entry = usageBySurface[key];
    if (entry === undefined) continue;
    if ((entry.spentUsd ?? 0) === 0 && (entry.requests ?? 0) === 0) continue;
    const surfaceLabel = Object.hasOwn(SURFACE_DISPLAY_NAMES, key)
      ? SURFACE_DISPLAY_NAMES[key]!
      : humanizeSlug(key, key);
    const metrics: string[] = [];
    if (entry.spentUsd !== undefined) {
      metrics.push(formatBundleUsd(entry.spentUsd));
    }
    if (entry.requests !== undefined) {
      metrics.push(`${entry.requests} req`);
    }
    if (metrics.length > 0) {
      parts.push(`${surfaceLabel} ${metrics.join(" · ")}`);
    }
  }
  return parts;
}

/** Format rolling 5h/weekly window summary parts using server-reported metrics and reset instants. */
export function formatBundleWindowParts(
  status: OmegaBillingBundleStatus,
  now: Date = new Date(),
): readonly string[] {
  const windowParts: string[] = [`${formatBundlePercent(status.usagePct)} cycle`];
  let emittedInlineReset = false;

  if (status.window5hPct === null) {
    windowParts.push("no 5h limit");
  } else if (typeof status.window5hPct === "number") {
    const reset5h = formatResetCountdown(status.window5hResetsAt, now);
    if (reset5h !== undefined) emittedInlineReset = true;
    const has5hUsd =
      status.window5hUsedUsd !== undefined &&
      status.window5hLimitUsd !== undefined &&
      status.window5hLimitUsd > 0 &&
      !(status.window5hUsedUsd === 0 && status.window5hPct > 0);
    if (has5hUsd) {
      const base = `5h ${formatBundleUsd(status.window5hUsedUsd!)}/${formatBundleUsd(status.window5hLimitUsd!)} (${formatBundlePercent(status.window5hPct)}`;
      windowParts.push(reset5h !== undefined ? `${base}, resets ${reset5h})` : `${base})`);
    } else {
      windowParts.push(
        reset5h !== undefined
          ? `${formatBundlePercent(status.window5hPct)} (5h, resets ${reset5h})`
          : `${formatBundlePercent(status.window5hPct)} (5h)`,
      );
    }
  }

  if (typeof status.windowWeeklyPct === "number") {
    const resetWk = formatResetCountdown(status.windowWeeklyResetsAt, now);
    if (resetWk !== undefined) emittedInlineReset = true;
    const hasWkUsd =
      status.windowWeeklyUsedUsd !== undefined &&
      status.windowWeeklyLimitUsd !== undefined &&
      status.windowWeeklyLimitUsd > 0 &&
      !(status.windowWeeklyUsedUsd === 0 && status.windowWeeklyPct > 0);
    if (hasWkUsd) {
      const base = `wk ${formatBundleUsd(status.windowWeeklyUsedUsd!)}/${formatBundleUsd(status.windowWeeklyLimitUsd!)} (${formatBundlePercent(status.windowWeeklyPct)}`;
      windowParts.push(resetWk !== undefined ? `${base}, resets ${resetWk})` : `${base})`);
    } else {
      windowParts.push(
        resetWk !== undefined
          ? `${formatBundlePercent(status.windowWeeklyPct)} (weekly, resets ${resetWk})`
          : `${formatBundlePercent(status.windowWeeklyPct)} (weekly)`,
      );
    }
  }

  if (!emittedInlineReset && status.windowResetsAt !== undefined) {
    const countdown = formatResetCountdown(status.windowResetsAt, now);
    const formattedTime = formatUtcTimestamp(status.windowResetsAt);
    windowParts.push(
      countdown !== undefined
        ? `resets ${countdown} (${formattedTime})`
        : `resets ${formattedTime}`,
    );
  }

  return windowParts;
}

/**
 * Render non-blocking CLI status lines for the server-reported bundle quota, active promotion,
 * rolling 5h/weekly windows, daily request cap, per-surface breakdown, ZDR verification, and
 * fallback pool state.
 */
export function formatBundleStatusLines(
  status: OmegaBillingBundleStatus,
  options: { readonly now?: Date } = {},
): readonly string[] {
  const now = options.now ?? new Date();
  const lines: string[] = [];

  const planLabel = formatBundlePlanTierLabel(status);
  const comingSoonLabel = formatBundleComingSoonLabel(status);
  const zdrSuffix = status.zdrVerified ? " · ZDR verified" : "";
  lines.push(
    comingSoonLabel !== undefined
      ? `Bundle    ${planLabel} · ${comingSoonLabel}${zdrSuffix}`
      : `Bundle    ${planLabel}${zdrSuffix}`,
  );

  if (status.promoActive) {
    const promoLabel = status.promoLabel?.trim() || "Promo";
    const details: string[] = [];
    if (status.promoExpiresAt !== undefined) {
      details.push(`ends ${formatUtcTimestamp(status.promoExpiresAt)}`);
    }
    if (status.promoWave !== undefined) {
      details.push(status.promoWave);
    }
    const notice = status.noAutoChargeNotice?.trim();
    if (notice !== undefined && notice.length > 0) {
      details.push(notice);
    } else if (status.autoChargeAfterPromo === false) {
      details.push("no auto-charge");
    }
    lines.push(
      details.length > 0
        ? `Promo     ${promoLabel} (${details.join(" · ")})`
        : `Promo     ${promoLabel}`,
    );
  }

  if (status.waitlistPosition !== undefined) {
    lines.push(`Waitlist  Position #${status.waitlistPosition}`);
  }

  const hasWindowData =
    status.usagePct > 0 ||
    status.window5hPct !== undefined ||
    status.windowWeeklyPct !== undefined ||
    status.windowResetsAt !== undefined;
  if (comingSoonLabel === undefined || hasWindowData) {
    lines.push(`Windows   ${formatBundleWindowParts(status, now).join(" · ")}`);
  }

  if (
    status.dailyRequestsUsed !== undefined &&
    status.dailyRequestsLimit !== undefined &&
    status.dailyRequestsLimit > 0
  ) {
    lines.push(`Daily     ${status.dailyRequestsUsed} / ${status.dailyRequestsLimit} requests`);
  }

  const surfaceParts = formatUsageBySurfaceParts(status.usageBySurface);
  if (surfaceParts.length > 0) {
    lines.push(`Surfaces  ${surfaceParts.join(" · ")}`);
  }

  if (status.usageDegraded === true) {
    lines.push("Meter     Live usage temporarily unavailable");
  }

  if (status.fallbackActive) {
    lines.push("Pool      Fallback active (non-blocking slow lane while rolling window resets)");
  }

  if (status.modelTierBadges.length > 0) {
    const badgeLabels = status.modelTierBadges.map((badge) =>
      formatModelTierBadge(badge, {
        badgeLabel: resolveModelTierBadgeLabel("", undefined, badge, status),
        zdrVerified: status.zdrVerified,
      }),
    );
    lines.push(`Tiers     ${badgeLabels.join(" · ")}`);
  }

  return lines;
}

/**
 * Compact, single-line, non-blocking bundle status readout for TUI status bars and picker headers.
 */
export function formatBundleStatusChip(
  status: OmegaBillingBundleStatus,
  options: { readonly now?: Date } = {},
): string {
  const now = options.now ?? new Date();
  const parts: string[] = [formatBundlePlanTierLabel(status)];
  const comingSoonLabel = formatBundleComingSoonLabel(status);
  if (comingSoonLabel !== undefined) {
    parts.push(comingSoonLabel);
  }

  if (status.promoActive && status.promoExpiresAt !== undefined) {
    parts.push(`ends ${status.promoExpiresAt.slice(0, 10)}`);
  }

  if (comingSoonLabel === undefined || status.usagePct > 0) {
    parts.push(`${formatBundlePercent(status.usagePct)} used`);
  }
  if (status.window5hPct === null) {
    parts.push("no 5h limit");
  } else if (typeof status.window5hPct === "number") {
    parts.push(`5h ${formatBundlePercent(status.window5hPct)}`);
  }
  if (typeof status.windowWeeklyPct === "number") {
    parts.push(`wk ${formatBundlePercent(status.windowWeeklyPct)}`);
  }
  const nearestReset =
    status.windowResetsAt ??
    (status.window5hPct !== null ? status.window5hResetsAt : undefined) ??
    status.windowWeeklyResetsAt;
  if (nearestReset !== undefined) {
    const countdown = formatResetCountdown(nearestReset, now);
    if (countdown !== undefined) parts.push(`resets ${countdown}`);
  }
  if (status.fallbackActive) {
    parts.push("Fallback");
  }
  if (status.zdrVerified) {
    parts.push("ZDR");
  }

  return parts.join(" · ");
}
