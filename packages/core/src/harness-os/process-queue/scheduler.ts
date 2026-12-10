/**
 * Pure work scheduler (3C.4): given a snapshot of items and the tenant fairness ledger, pick
 * the next item to lease. No I/O, no clock reads, no mutation - the queue owns state; this
 * file owns only the DECISION, so the scheduling law is testable in isolation and swappable.
 *
 * THE SCHEDULING LAW (in strict order):
 *  1. ELIGIBILITY - only `queued` items whose `notBefore` (if any) has passed compete.
 *  2. PRIORITY - the best (lowest) EFFECTIVE priority rank wins strictly; a `high` item is
 *     never served while an effective-`critical` item is eligible.
 *  3. WEIGHTED TENANT FAIRNESS - inside the winning band, tenants compete by
 *     `servedCount / weight` (lowest wins; unserved tenants score 0), so a weight-2 tenant is
 *     served ~twice as often as a weight-1 tenant. Ties go to the LEAST-RECENTLY-SERVED
 *     tenant, then to the tenant holding the oldest eligible item, then snapshot order.
 *  4. FIFO - inside the chosen tenant, oldest `enqueueAt` first, then snapshot order.
 *
 * THE AGE-UP (ANTI-STARVATION) LAW: an item's effective rank improves by one band per full
 * `ageUpMs` waited since `enqueueAt` (floored at `critical`). Strict priority alone would let
 * a hot stream of critical work starve `low` forever; under age-up every item reaches the top
 * band after at most 3 x `ageUpMs`, where least-served fairness + FIFO guarantee it is served
 * after finitely many grants (each grant strictly advances the fairness ledger). Set
 * `ageUpMs: Infinity` to opt out and accept starvation as a policy choice - it is never the
 * silent default.
 */

import type { WorkQueueItem, WorkQueueItemPriority } from "./types.js";

/** Priority band ranks: lower = served first. */
export const WORK_PRIORITY_RANK: Readonly<Record<WorkQueueItemPriority, number>> = {
  critical: 0,
  high: 1,
  normal: 2,
  low: 3
};

/** Default age-up interval: a waiting item climbs one band every 5 minutes. */
export const DEFAULT_AGE_UP_MS = 300_000;

/** Fairness bucket for items with no `tenantId` - they still get a fair share, not a bypass. */
export const DEFAULT_TENANT_KEY = "__default__";

/** How often and how recently one tenant has been served. The queue rebuilds this by replay. */
export interface TenantFairnessRecord {
  readonly count: number;
  readonly lastServedAt: number;
}

/** Mutable fairness ledger keyed by tenant. Derived state - owned by the queue's reducer. */
export type TenantFairnessState = Map<string, TenantFairnessRecord>;

/** Options for {@link pickNextWorkItem}. */
export interface PickNextWorkOptions {
  /** Epoch ms "now": gates `notBefore` and measures age-up wait. */
  readonly now: number;
  /** Age-up interval (ms); `Infinity` disables. Defaults to {@link DEFAULT_AGE_UP_MS}. */
  readonly ageUpMs?: number;
  /** Fairness weights per tenant; missing/invalid weights count as 1. */
  readonly tenantWeights?: Readonly<Record<string, number>>;
}

/** The fairness bucket an item belongs to. */
export function tenantKeyOf(item: Pick<WorkQueueItem, "tenantId">): string {
  return ownField(item, "tenantId") ?? DEFAULT_TENANT_KEY;
}

/** Effective rank after age-up: base rank minus one band per full `ageUpMs` waited, floored at 0. */
export function effectivePriorityRank(item: WorkQueueItem, now: number, ageUpMs: number): number {
  const base = WORK_PRIORITY_RANK[item.priority];
  if (!Number.isFinite(ageUpMs) || ageUpMs <= 0) {
    return base;
  }
  const waited = Math.max(0, now - item.enqueueAt);
  return Math.max(0, base - Math.floor(waited / ageUpMs));
}

/**
 * Apply the scheduling law to `snapshot` and return the item to lease next, or undefined when
 * nothing is eligible. Pure: identical inputs always pick the identical item.
 */
export function pickNextWorkItem(
  snapshot: readonly WorkQueueItem[],
  fairness: ReadonlyMap<string, TenantFairnessRecord>,
  options: PickNextWorkOptions
): WorkQueueItem | undefined {
  const { now } = options;
  const ageUpMs = options.ageUpMs ?? DEFAULT_AGE_UP_MS;
  const eligible = snapshot.filter((item) => item.state === "queued" && (item.notBefore ?? 0) <= now);
  if (eligible.length === 0) {
    return undefined;
  }
  // 2. PRIORITY: keep only the best effective band.
  let bestRank = Number.POSITIVE_INFINITY;
  for (const item of eligible) {
    bestRank = Math.min(bestRank, effectivePriorityRank(item, now, ageUpMs));
  }
  const band = eligible.filter((item) => effectivePriorityRank(item, now, ageUpMs) === bestRank);
  // 3. WEIGHTED TENANT FAIRNESS: group the band by tenant (Map preserves first-seen order).
  const byTenant = new Map<string, WorkQueueItem[]>();
  for (const item of band) {
    const key = tenantKeyOf(item);
    const bucket = byTenant.get(key);
    if (bucket === undefined) {
      byTenant.set(key, [item]);
    } else {
      bucket.push(item);
    }
  }
  let chosen: { items: WorkQueueItem[]; score: number; lastServedAt: number; oldest: number } | undefined;
  for (const [tenant, items] of byTenant) {
    const record = fairness.get(tenant);
    const score = (record?.count ?? 0) / weightOf(options.tenantWeights, tenant);
    const lastServedAt = record?.lastServedAt ?? Number.NEGATIVE_INFINITY;
    const oldest = items.reduce((min, item) => Math.min(min, item.enqueueAt), Number.POSITIVE_INFINITY);
    if (
      chosen === undefined ||
      score < chosen.score ||
      (score === chosen.score && lastServedAt < chosen.lastServedAt) ||
      (score === chosen.score && lastServedAt === chosen.lastServedAt && oldest < chosen.oldest)
    ) {
      chosen = { items, score, lastServedAt, oldest };
    }
  }
  if (chosen === undefined) {
    return undefined;
  }
  // 4. FIFO within the tenant: oldest enqueueAt; the filter chains preserved snapshot order for ties.
  let picked: WorkQueueItem | undefined;
  for (const item of chosen.items) {
    if (picked === undefined || item.enqueueAt < picked.enqueueAt) {
      picked = item;
    }
  }
  return picked;
}

/** A tenant's fairness weight: finite and > 0, else 1 (an invalid weight never divides by zero). */
function weightOf(weights: Readonly<Record<string, number>> | undefined, tenant: string): number {
  const weight = weights?.[tenant];
  return typeof weight === "number" && Number.isFinite(weight) && weight > 0 ? weight : 1;
}

/**
 * THE PREEMPTION LAW (P-4) — priority that reclaims a RUNNING slot, not just dispatch order.
 *
 * {@link pickNextWorkItem} decides which QUEUED item leases next; it never touches a running slot, so a
 * `critical` submitted into a pool fully occupied by `low` work is head-of-line-blocked until a low item
 * finishes on its own. This is the missing OS act: preemption. {@link selectPreemption} is the PURE decision
 * — no I/O, no clock reads, no mutation — that a worker pool consults each tick to answer "should a running
 * lower-band slot be reclaimed for a starving higher-band item, and if so which one?". The MECHANISM that
 * acts on the decision (transition the victim's process to a resumable `paused`, which a `defineAgentProcess`
 * main hears as a `preempted` stop and a managed agent's drive does not, and defer its work back to the queue)
 * is `createPreemptionController` in the runtime; the LAW lives here so it is testable in isolation and swappable.
 *
 * The law, in strict order:
 *  1. STARVATION GATE — only queued challengers that have WAITED at least `starvationMs` (now - enqueueAt)
 *     and are eligible (`queued`, `notBefore` passed) may preempt. This is the anti-thrash bound: a fresh
 *     `critical` starts within `starvationMs`, never instantly, so preemption cannot ping-pong the pool.
 *  2. BEST CHALLENGER — among starving challengers, the one the scheduling law would serve first wins: best
 *     EFFECTIVE rank (age-up applies, so a long-starved `low` that has climbed bands can preempt), then oldest
 *     `enqueueAt`, then id. Only the single best challenger competes: any worse challenger has a rank >= the
 *     best's, so it can meet the band gap against strictly fewer victims — if the best has no victim, none do.
 *  3. BAND GAP — a running slot is a candidate victim only when its DECLARED-priority rank is worse than the
 *     challenger's effective rank by at least `minBandGap` (default 1). A running item never ages-up (it is
 *     already executing); equal or insufficient-gap bands are NEVER preempted (that would be churn, not
 *     progress). This is why "a `high` behind a running `high`" yields no preemption.
 *  4. VICTIM CHOICE — among candidate victims, reclaim the LOWEST band (worst rank) first; ties break to the
 *     YOUNGEST slot (largest `startedAt`) so the longest-running, most-invested work is preserved, then by
 *     `processId` for determinism.
 *
 * Call this ONLY when the pool has no free capacity (every running slot is occupied) — with a free slot the
 * challenger should simply be leased, not trade a running slot for it.
 */

/** A slot currently executing a leased work item, tied to its backing process — the unit a preemption reclaims. */
export interface PreemptibleRunningSlot {
  /** The backing agent-process id (kernel `AgentProcessRef.id`) — the preemption target. */
  readonly processId: string;
  /** The leased work item's id (receipt + requeue correlation). */
  readonly workItemId: string;
  /** The lease currently held, so the caller can `defer` exactly this lease when preempting. */
  readonly leaseId?: string;
  /** The MANAGED TASK id backing this slot, when the caller's slot source knows it (no source in Omega sets it).
   *  Carried onto the decision as `preemptTaskId`, for the receipt only: no task's drive is unwound, because
   *  `createPreemptionController` pauses the whole process and a managed agent's drive does not hear that. */
  readonly taskId?: string;
  /** The running item's priority band (its DECLARED priority — a running item does not age-up). */
  readonly priority: WorkQueueItemPriority;
  /** Epoch ms when this slot began running its current item; the youngest-victim tiebreak reads it. */
  readonly startedAt: number;
  /** Optional owning tenant (carried onto the decision for the receipt). */
  readonly tenantId?: string;
}

/** Thresholds governing when a starving higher-band item may reclaim a running slot. */
export interface PreemptionThresholds {
  /** A challenger must have waited at least this long (`now - enqueueAt`) before it may preempt. Required. */
  readonly starvationMs: number;
  /** Required rank gap `victimRank - challengerRank` (default 1: any strictly-higher effective band). */
  readonly minBandGap?: number;
  /** Age-up interval (ms) for the challenger's effective rank; `Infinity` disables. Defaults to {@link DEFAULT_AGE_UP_MS}. */
  readonly ageUpMs?: number;
}

/** A preemption decision: reclaim `preemptProcessId`'s running slot for the starving `forItem`. */
export interface PreemptionDecision {
  /** The process whose running slot is reclaimed: the target of `preemptProcess`; no managed drive is unwound. */
  readonly preemptProcessId: string;
  /** The victim's leased work item id (the work re-queued so it resumes later). */
  readonly preemptWorkItemId: string;
  /** The victim's MANAGED TASK id, when known (receipt only): `createPreemptionController` does not read it,
   *  always preempts the whole process, and no managed agent's drive hears the preemption. */
  readonly preemptTaskId?: string;
  /** The victim's lease id, when known (the exact lease to `defer` back to `queued`). */
  readonly preemptLeaseId?: string;
  /** The victim's tenant, when known (receipt only). */
  readonly preemptTenantId?: string;
  /** The starving challenger that takes the freed slot. */
  readonly forItem: WorkQueueItem;
  /** The challenger's EFFECTIVE rank at `now` (age-up applied). */
  readonly challengerRank: number;
  /** The victim's DECLARED-priority rank. */
  readonly victimRank: number;
  /** The victim's declared priority band (convenience for the receipt/log). */
  readonly victimPriority: WorkQueueItemPriority;
  /** How long the challenger had waited (`now - enqueueAt`) when it won. */
  readonly waitedMs: number;
}

/**
 * Apply the PREEMPTION LAW to a snapshot of running slots + queued items and return the slot to reclaim (and
 * the challenger to run in its place), or `null` when nothing should be preempted right now. Pure: identical
 * inputs always yield the identical decision. See the block comment above for the law.
 */
export function selectPreemption(
  running: readonly PreemptibleRunningSlot[],
  queued: readonly WorkQueueItem[],
  now: number,
  thresholds: PreemptionThresholds
): PreemptionDecision | null {
  const starvationMs = thresholds.starvationMs;
  if (!Number.isFinite(starvationMs) || starvationMs < 0) {
    throw new Error(`selectPreemption: thresholds.starvationMs must be a finite number >= 0, got ${String(starvationMs)}.`);
  }
  const minBandGap = thresholds.minBandGap ?? 1;
  if (!Number.isInteger(minBandGap) || minBandGap < 1) {
    throw new Error(`selectPreemption: thresholds.minBandGap must be an integer >= 1, got ${String(minBandGap)}.`);
  }
  const ageUpMs = thresholds.ageUpMs ?? DEFAULT_AGE_UP_MS;
  if (running.length === 0) {
    return null; // nothing is occupying a slot to reclaim
  }

  // 1. STARVATION GATE — eligible queued challengers that have already waited past the threshold.
  const challengers = queued.filter(
    (item) => item.state === "queued" && (item.notBefore ?? 0) <= now && now - item.enqueueAt >= starvationMs
  );
  if (challengers.length === 0) {
    return null;
  }

  // 2. BEST CHALLENGER — the one the scheduling law would serve first (best effective rank, oldest, then id).
  let best: WorkQueueItem | undefined;
  let bestRank = Number.POSITIVE_INFINITY;
  for (const item of challengers) {
    const rank = effectivePriorityRank(item, now, ageUpMs);
    if (
      best === undefined ||
      rank < bestRank ||
      (rank === bestRank && item.enqueueAt < best.enqueueAt) ||
      (rank === bestRank && item.enqueueAt === best.enqueueAt && item.id < best.id)
    ) {
      best = item;
      bestRank = rank;
    }
  }
  if (best === undefined) {
    return null;
  }
  const challengerRank = bestRank;

  // 3. BAND GAP — running slots strictly worse than the challenger by at least `minBandGap` are victims.
  let victim: PreemptibleRunningSlot | undefined;
  let victimRank = Number.NEGATIVE_INFINITY;
  for (const slot of running) {
    const rank = WORK_PRIORITY_RANK[slot.priority];
    if (rank - challengerRank < minBandGap) {
      continue;
    }
    // 4. VICTIM CHOICE — lowest band (max rank), then youngest (max startedAt), then processId for determinism.
    if (
      victim === undefined ||
      rank > victimRank ||
      (rank === victimRank && slot.startedAt > victim.startedAt) ||
      (rank === victimRank && slot.startedAt === victim.startedAt && slot.processId < victim.processId)
    ) {
      victim = slot;
      victimRank = rank;
    }
  }
  if (victim === undefined) {
    return null;
  }

  return {
    preemptProcessId: victim.processId,
    preemptWorkItemId: victim.workItemId,
    ...(victim.taskId !== undefined ? { preemptTaskId: victim.taskId } : {}),
    ...(victim.leaseId !== undefined ? { preemptLeaseId: victim.leaseId } : {}),
    ...(ownField(victim, "tenantId") !== undefined ? { preemptTenantId: ownField(victim, "tenantId")! } : {}),
    forItem: best,
    challengerRank,
    victimRank,
    victimPriority: victim.priority,
    waitedMs: now - best.enqueueAt
  };
}
import { ownField } from "../../own-fields.js";
