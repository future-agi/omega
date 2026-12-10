/**
 * Closed-Loop Empirical Outcome Feedback & Wilson Utility Scoring
 * (`omega-living-outcome-feedback/v1`).
 *
 * Tracks empirical recall outcomes (`recalledCount`, `helpedCount`, `failedAfterRecallCount`,
 * `neutralCount`, `lastVerifiedAt`, and Wilson-score lower bound `utilityScore`) on procedural
 * playbooks and operational lessons stored in `@omega/memory`.
 *
 * Enables self-improving memory:
 *  - Auto-promotes high-utility procedures (`helpedCount >= 2` & high Wilson score) to durable
 *    `"promoted"` playbooks
 *  - Auto-demotes or archives procedures that repeatedly fail after recall
 *    (`failedAfterRecallCount > helpedCount`)
 */

import { createTenantScopedMemoryStore } from "../memory-tenant-scoped-store.js";
import { FileMemoryStore, InMemoryMemoryStore, type MemoryStore } from "../stores/memory.js";
import type { JsonObject, MemoryRecord } from "../types.js";
import { resolveLivingTenant, type LivingTenantBinding } from "./action-ledger.js";
import {
  extractPlaybookFromRecord,
  renderPlaybookRecordContent,
  type PlaybookLifecycleStatus,
  type ProceduralPlaybook
} from "./skill-distiller.js";

/** Protocol identifier stamped on outcome feedback events and reports. */
export const OMEGA_LIVING_OUTCOME_FEEDBACK_PROTOCOL = "omega-living-outcome-feedback/v1" as const;

/** Default 95% confidence z-score for Wilson lower bound calculation. */
export const DEFAULT_WILSON_Z = 1.96;

/** Empirical utility metrics tracked per procedural playbook or operational lesson. */
export interface PlaybookUtilityMetrics {
  readonly recordId: string;
  readonly playbookId?: string;
  readonly playbookSlug?: string;
  readonly recalledCount: number;
  readonly helpedCount: number;
  readonly failedAfterRecallCount: number;
  readonly neutralCount: number;
  /** Lower bound of the Wilson score interval over `(helpedCount, helpedCount + failedAfterRecallCount)`. */
  readonly utilityScore: number;
  /** Raw empirical success ratio `helpedCount / (helpedCount + failedAfterRecallCount)` (0 when unrated). */
  readonly empiricalSuccessRate: number;
  readonly status: PlaybookLifecycleStatus;
  readonly lastRecalledAt?: string;
  readonly lastVerifiedAt?: string;
  readonly lastFailedAt?: string;
}

/** Feedback event recorded after a recalled playbook or lesson was applied. */
export interface OutcomeFeedbackEvent {
  readonly recordId: string;
  readonly outcome: "helped" | "failed" | "neutral";
  readonly episodeId?: string;
  readonly reason?: string;
  readonly timestamp?: string;
}

/** Policy thresholds governing automatic promotion, demotion, and archival. */
export interface PlaybookLifecyclePolicy {
  /** Minimum `helpedCount` required for auto-promotion. Default: 2. */
  readonly minHelpedForPromotion?: number;
  /** Minimum Wilson lower bound required for auto-promotion. Default: 0.33 (met by 2/2 wins at z=1.96). */
  readonly minWilsonForPromotion?: number;
  /** Minimum `failedAfterRecallCount` required before demoting when `failed > helped`. Default: 2. */
  readonly minFailuresForDemotion?: number;
  /** Minimum `failedAfterRecallCount` required for automatic archival when `failed >= helped * 2`. Default: 3. */
  readonly minFailuresForArchive?: number;
}

/** Result of evaluating and applying lifecycle transitions across a tenant's playbooks. */
export interface PlaybookLifecycleSweepResult {
  readonly protocol: typeof OMEGA_LIVING_OUTCOME_FEEDBACK_PROTOCOL;
  readonly evaluatedCount: number;
  readonly promotedIds: readonly string[];
  readonly demotedIds: readonly string[];
  readonly archivedIds: readonly string[];
  readonly metrics: readonly PlaybookUtilityMetrics[];
}

/** Ranked procedural playbook entry returned by `rankPlaybooksByUtility`. */
export interface RankedPlaybook {
  readonly record: MemoryRecord;
  readonly playbook: ProceduralPlaybook;
  readonly metrics: PlaybookUtilityMetrics;
  readonly combinedScore: number;
}

/**
 * Compute the Wilson score lower bound for a binomial proportion (`successes` out of `total`).
 * Returns `0` when `total <= 0` or `successes <= 0`.
 */
export function computeWilsonLowerBound(successes: number, total: number, z = DEFAULT_WILSON_Z): number {
  if (!Number.isFinite(successes) || !Number.isFinite(total) || total <= 0 || successes <= 0) {
    return 0;
  }
  const s = Math.min(successes, total);
  const p = s / total;
  const z2 = z * z;
  const denom = 1 + z2 / total;
  const center = p + z2 / (2 * total);
  const spread = z * Math.sqrt((p * (1 - p) + z2 / (4 * total)) / total);
  const lower = Math.max(0, (center - spread) / denom);
  return Math.round(lower * 10_000) / 10_000;
}

function asNonNegInt(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0;
}

function asOptionalIso(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

/** Extract current utility metrics from any stored MemoryRecord (playbook or operational lesson). */
export function extractUtilityMetrics(record: MemoryRecord): PlaybookUtilityMetrics {
  const playbook = extractPlaybookFromRecord(record);
  const usageRaw = record.metadata?.["omegaUsage"];
  const u =
    usageRaw !== null && typeof usageRaw === "object" && !Array.isArray(usageRaw)
      ? (usageRaw as Record<string, unknown>)
      : {};

  const recalledCount = asNonNegInt(u["recalledCount"]);
  const helpedCount = asNonNegInt(u["helpedCount"]);
  const failedAfterRecallCount = asNonNegInt(u["failedAfterRecallCount"]);
  const neutralCount = asNonNegInt(u["neutralCount"]);
  const ratedTotal = helpedCount + failedAfterRecallCount;
  const utilityScore = computeWilsonLowerBound(helpedCount, ratedTotal);
  const empiricalSuccessRate = ratedTotal > 0 ? Math.round((helpedCount / ratedTotal) * 10_000) / 10_000 : 0;
  const lastRecalledAt = asOptionalIso(u["lastRecalledAt"]);
  const lastVerifiedAt = asOptionalIso(u["lastVerifiedAt"]);
  const lastFailedAt = asOptionalIso(u["lastFailedAt"]);

  return {
    recordId: record.id,
    ...(playbook !== undefined ? { playbookId: playbook.id, playbookSlug: playbook.slug } : {}),
    recalledCount,
    helpedCount,
    failedAfterRecallCount,
    neutralCount,
    utilityScore,
    empiricalSuccessRate,
    status: playbook?.status ?? "candidate",
    ...(lastRecalledAt !== undefined ? { lastRecalledAt } : {}),
    ...(lastVerifiedAt !== undefined ? { lastVerifiedAt } : {}),
    ...(lastFailedAt !== undefined ? { lastFailedAt } : {})
  };
}

/** Deterministically compute the target lifecycle status for a playbook given its utility metrics. */
export function evaluatePlaybookLifecycle(
  metrics: PlaybookUtilityMetrics,
  policy?: PlaybookLifecyclePolicy
): PlaybookLifecycleStatus {
  const minHelped = policy?.minHelpedForPromotion ?? 2;
  const minWilson = policy?.minWilsonForPromotion ?? 0.33;
  const minFailDemote = policy?.minFailuresForDemotion ?? 2;
  const minFailArchive = policy?.minFailuresForArchive ?? 3;

  if (
    metrics.failedAfterRecallCount >= minFailArchive &&
    metrics.failedAfterRecallCount > metrics.helpedCount &&
    metrics.failedAfterRecallCount >= Math.max(2, metrics.helpedCount * 2)
  ) {
    return "archived";
  }
  if (
    metrics.failedAfterRecallCount >= minFailDemote &&
    metrics.failedAfterRecallCount > metrics.helpedCount
  ) {
    return "demoted";
  }
  if (metrics.helpedCount >= minHelped && metrics.utilityScore >= minWilson) {
    return "promoted";
  }
  if (metrics.helpedCount >= 1 && metrics.failedAfterRecallCount === 0) {
    return "verified";
  }
  return metrics.status === "promoted" || metrics.status === "archived" ? metrics.status : "candidate";
}

async function persistRecordMutation(
  store: MemoryStore,
  scopedStore: MemoryStore,
  identity: ReturnType<typeof resolveLivingTenant>["identity"],
  existing: MemoryRecord,
  patch: {
    readonly content?: string;
    readonly importance?: number;
    readonly tags?: string[];
    readonly metadata: JsonObject;
  }
): Promise<MemoryRecord> {
  if (store instanceof InMemoryMemoryStore || store instanceof FileMemoryStore) {
    const updated = await store.update(
      existing.id,
      {
        ...(patch.content !== undefined ? { content: patch.content } : {}),
        ...(patch.importance !== undefined ? { importance: patch.importance } : {}),
        ...(patch.tags !== undefined ? { tags: patch.tags } : {}),
        metadata: patch.metadata
      },
      { identity }
    );
    if (updated !== undefined) return updated;
  }
  // Fallback for generic MemoryStore implementations: write superseding record cleanly
  const { id: _id, createdAt: _c, updatedAt: _u, ...rest } = existing;
  return scopedStore.put({
    ...rest,
    ...(patch.content !== undefined ? { content: patch.content } : {}),
    ...(patch.importance !== undefined ? { importance: patch.importance } : {}),
    ...(patch.tags !== undefined ? { tags: patch.tags } : {}),
    metadata: {
      ...patch.metadata,
      supersedes: existing.id
    }
  });
}

function withStatusTag(tags: readonly string[], status: PlaybookLifecycleStatus): string[] {
  const filtered = tags.filter((t) => !t.startsWith("status:"));
  return Array.from(new Set([...filtered, `status:${status}`]));
}

function buildUpdatedMetadata(
  record: MemoryRecord,
  nextMetrics: PlaybookUtilityMetrics,
  nextStatus: PlaybookLifecycleStatus,
  nowIso: string,
  extraFeedback?: { readonly episodeId?: string; readonly reason?: string; readonly outcome: string }
): { readonly metadata: JsonObject; readonly content?: string; readonly importance: number; readonly tags: string[] } {
  const existingIngestRaw = record.metadata?.["ingest"];
  const existingIngest =
    existingIngestRaw !== null &&
    typeof existingIngestRaw === "object" &&
    !Array.isArray(existingIngestRaw)
      ? ({ ...(existingIngestRaw as Record<string, unknown>) } as Record<string, unknown>)
      : {};
  const existingLivingRaw = existingIngest["omegaLiving"];
  const existingLiving =
    existingLivingRaw !== null &&
    typeof existingLivingRaw === "object" &&
    !Array.isArray(existingLivingRaw)
      ? ({ ...(existingLivingRaw as Record<string, unknown>) } as Record<string, unknown>)
      : {};

  const existingPlaybook = extractPlaybookFromRecord(record);
  let nextContent: string | undefined;
  if (existingPlaybook !== undefined) {
    const updatedPlaybook: ProceduralPlaybook = {
      ...existingPlaybook,
      status: nextStatus,
      updatedAt: nowIso,
      tags: withStatusTag(existingPlaybook.tags, nextStatus)
    };
    existingLiving["playbook"] = JSON.parse(JSON.stringify(updatedPlaybook)) as JsonObject;
    nextContent = renderPlaybookRecordContent(updatedPlaybook);
  }

  const prevHistory = Array.isArray(existingLiving["feedbackHistory"])
    ? ([...(existingLiving["feedbackHistory"] as JsonObject[])] as JsonObject[])
    : [];
  if (extraFeedback !== undefined) {
    prevHistory.push({
      timestamp: nowIso,
      outcome: extraFeedback.outcome,
      ...(extraFeedback.episodeId !== undefined ? { episodeId: extraFeedback.episodeId } : {}),
      ...(extraFeedback.reason !== undefined ? { reason: extraFeedback.reason } : {})
    });
  }
  const boundedHistory = prevHistory.slice(-50);
  existingLiving["feedbackHistory"] = boundedHistory;
  existingIngest["omegaLiving"] = existingLiving;

  const nextUsage: JsonObject = {
    recalledCount: nextMetrics.recalledCount,
    helpedCount: nextMetrics.helpedCount,
    failedAfterRecallCount: nextMetrics.failedAfterRecallCount,
    neutralCount: nextMetrics.neutralCount,
    utilityScore: nextMetrics.utilityScore,
    wilsonLowerBound: nextMetrics.utilityScore,
    empiricalSuccessRate: nextMetrics.empiricalSuccessRate,
    ...(nextMetrics.lastRecalledAt !== undefined ? { lastRecalledAt: nextMetrics.lastRecalledAt } : {}),
    ...(nextMetrics.lastVerifiedAt !== undefined ? { lastVerifiedAt: nextMetrics.lastVerifiedAt } : {}),
    ...(nextMetrics.lastFailedAt !== undefined ? { lastFailedAt: nextMetrics.lastFailedAt } : {})
  };

  const baseImportance =
    nextStatus === "promoted"
      ? Math.max(record.importance, 0.92)
      : nextStatus === "archived"
        ? 0.08
        : nextStatus === "demoted"
          ? Math.min(record.importance, 0.25)
          : Math.max(0.5, Math.min(0.88, 0.6 + nextMetrics.utilityScore * 0.3));

  return {
    metadata: {
      ...(record.metadata ?? {}),
      ingest: existingIngest as JsonObject,
      omegaUsage: nextUsage
    },
    ...(nextContent !== undefined ? { content: nextContent } : {}),
    importance: Math.round(baseImportance * 1000) / 1000,
    tags: withStatusTag(record.tags, nextStatus)
  };
}

/** Increment `recalledCount` on a tenant-visible playbook or operational lesson. */
export async function recordPlaybookRecall(
  store: MemoryStore,
  tenant: LivingTenantBinding,
  recordId: string,
  options?: { readonly now?: () => string }
): Promise<PlaybookUtilityMetrics | undefined> {
  const resolved = resolveLivingTenant(tenant);
  const scoped = createTenantScopedMemoryStore(store, resolved.identity);
  const records = await scoped.list();
  const target = records.find((r) => r.id === recordId);
  if (target === undefined) return undefined;

  const nowIso = (options?.now ?? (() => new Date().toISOString()))();
  const current = extractUtilityMetrics(target);
  const next: PlaybookUtilityMetrics = {
    ...current,
    recalledCount: current.recalledCount + 1,
    lastRecalledAt: nowIso
  };
  const patch = buildUpdatedMetadata(target, next, current.status, nowIso);
  const updated = await persistRecordMutation(store, scoped, resolved.identity, target, patch);
  return { ...next, recordId: updated.id };
}

/**
 * Record empirical feedback (`helped` | `failed` | `neutral`) after applying a recalled
 * playbook or operational lesson, updating its Wilson utility score and lifecycle status.
 */
export async function recordPlaybookOutcome(
  store: MemoryStore,
  tenant: LivingTenantBinding,
  event: OutcomeFeedbackEvent,
  options?: { readonly policy?: PlaybookLifecyclePolicy; readonly now?: () => string }
): Promise<PlaybookUtilityMetrics | undefined> {
  const resolved = resolveLivingTenant(tenant);
  const scoped = createTenantScopedMemoryStore(store, resolved.identity);
  const records = await scoped.list();
  const target = records.find((r) => r.id === event.recordId);
  if (target === undefined) return undefined;

  const nowIso = event.timestamp ?? (options?.now ?? (() => new Date().toISOString()))();
  const current = extractUtilityMetrics(target);
  const helpedCount = current.helpedCount + (event.outcome === "helped" ? 1 : 0);
  const failedAfterRecallCount = current.failedAfterRecallCount + (event.outcome === "failed" ? 1 : 0);
  const neutralCount = current.neutralCount + (event.outcome === "neutral" ? 1 : 0);
  const recalledCount = Math.max(current.recalledCount, helpedCount + failedAfterRecallCount + neutralCount);
  const ratedTotal = helpedCount + failedAfterRecallCount;
  const utilityScore = computeWilsonLowerBound(helpedCount, ratedTotal);
  const empiricalSuccessRate = ratedTotal > 0 ? Math.round((helpedCount / ratedTotal) * 10_000) / 10_000 : 0;

  const prelim: PlaybookUtilityMetrics = {
    ...current,
    recalledCount,
    helpedCount,
    failedAfterRecallCount,
    neutralCount,
    utilityScore,
    empiricalSuccessRate,
    lastRecalledAt: nowIso,
    ...(event.outcome === "helped" ? { lastVerifiedAt: nowIso } : {}),
    ...(event.outcome === "failed" ? { lastFailedAt: nowIso } : {})
  };

  const nextStatus = evaluatePlaybookLifecycle(prelim, options?.policy);
  const finalMetrics: PlaybookUtilityMetrics = { ...prelim, status: nextStatus };

  const patch = buildUpdatedMetadata(target, finalMetrics, nextStatus, nowIso, {
    outcome: event.outcome,
    ...(event.episodeId !== undefined ? { episodeId: event.episodeId } : {}),
    ...(event.reason !== undefined ? { reason: event.reason } : {})
  });
  const updated = await persistRecordMutation(store, scoped, resolved.identity, target, patch);
  return { ...finalMetrics, recordId: updated.id };
}

/**
 * Evaluate every procedural playbook visible to a tenant and apply automatic promotion,
 * demotion, and archival transitions based on empirical outcome metrics.
 */
export async function applyPlaybookLifecycleTransitions(
  store: MemoryStore,
  tenant: LivingTenantBinding,
  options?: { readonly policy?: PlaybookLifecyclePolicy; readonly now?: () => string; readonly dryRun?: boolean }
): Promise<PlaybookLifecycleSweepResult> {
  const resolved = resolveLivingTenant(tenant);
  const scoped = createTenantScopedMemoryStore(store, resolved.identity);
  const records = await scoped.list();
  const nowIso = (options?.now ?? (() => new Date().toISOString()))();

  const promotedIds: string[] = [];
  const demotedIds: string[] = [];
  const archivedIds: string[] = [];
  const metricsList: PlaybookUtilityMetrics[] = [];

  for (const rec of records) {
    const pb = extractPlaybookFromRecord(rec);
    if (pb === undefined) continue;
    const current = extractUtilityMetrics(rec);
    const targetStatus = evaluatePlaybookLifecycle(current, options?.policy);
    const updatedMetrics: PlaybookUtilityMetrics = { ...current, status: targetStatus };

    if (targetStatus !== current.status) {
      if (targetStatus === "promoted") promotedIds.push(rec.id);
      else if (targetStatus === "demoted") demotedIds.push(rec.id);
      else if (targetStatus === "archived") archivedIds.push(rec.id);

      if (options?.dryRun !== true) {
        const patch = buildUpdatedMetadata(rec, updatedMetrics, targetStatus, nowIso);
        await persistRecordMutation(store, scoped, resolved.identity, rec, patch);
      }
    }
    metricsList.push(updatedMetrics);
  }

  return {
    protocol: OMEGA_LIVING_OUTCOME_FEEDBACK_PROTOCOL,
    evaluatedCount: metricsList.length,
    promotedIds,
    demotedIds,
    archivedIds,
    metrics: metricsList
  };
}

function tokenizeForMatch(text: string): Set<string> {
  const tokens = text
    .toLowerCase()
    .replace(/[^a-z0-9_./-]+/gu, " ")
    .split(/\s+/u)
    .filter((t) => t.length >= 2);
  return new Set(tokens);
}

/**
 * Rank procedural playbooks by empirical Wilson utility + optional query relevance.
 * Automatically suppresses `"archived"` playbooks unless `includeArchived: true` is set,
 * and penalizes `"demoted"` playbooks so proven winners rise to the top.
 */
export function rankPlaybooksByUtility(
  records: readonly MemoryRecord[],
  options?: { readonly query?: string; readonly includeArchived?: boolean; readonly limit?: number }
): RankedPlaybook[] {
  const queryTokens = options?.query ? tokenizeForMatch(options.query) : new Set<string>();
  const includeArchived = options?.includeArchived === true;
  const ranked: RankedPlaybook[] = [];

  for (const rec of records) {
    const playbook = extractPlaybookFromRecord(rec);
    if (playbook === undefined) continue;
    const metrics = extractUtilityMetrics(rec);
    if (!includeArchived && metrics.status === "archived") continue;

    let lexicalScore = 0;
    if (queryTokens.size > 0) {
      const docTokens = tokenizeForMatch(
        `${playbook.title} ${playbook.description} ${playbook.triggerConditions.join(" ")} ${playbook.steps.join(" ")} ${playbook.pitfallsToAvoid.join(" ")} ${playbook.tags.join(" ")}`
      );
      let hits = 0;
      for (const qt of queryTokens) {
        if (docTokens.has(qt)) hits += 1;
      }
      lexicalScore = hits / queryTokens.size;
    }

    const statusMultiplier =
      metrics.status === "promoted"
        ? 1.25
        : metrics.status === "verified"
          ? 1.1
          : metrics.status === "demoted"
            ? 0.35
            : metrics.status === "archived"
              ? 0.1
              : 0.9;

    const baseUtility = metrics.utilityScore > 0 ? metrics.utilityScore : playbook.confidence * 0.45;
    const combinedScore =
      queryTokens.size > 0
        ? (lexicalScore * 0.55 + baseUtility * 0.45) * statusMultiplier
        : baseUtility * statusMultiplier;

    ranked.push({
      record: rec,
      playbook,
      metrics,
      combinedScore: Math.round(combinedScore * 10_000) / 10_000
    });
  }

  ranked.sort(
    (a, b) =>
      b.combinedScore - a.combinedScore ||
      b.metrics.utilityScore - a.metrics.utilityScore ||
      b.metrics.helpedCount - a.metrics.helpedCount ||
      a.playbook.id.localeCompare(b.playbook.id)
  );

  if (options?.limit !== undefined && options.limit >= 0) {
    return ranked.slice(0, options.limit);
  }
  return ranked;
}
