/**
 * The two lesson-hygiene surfaces an operator could not reach.
 *
 * `omega memory lessons plan|sweep` already exist (`memory-command.ts`), so the migration is
 * runnable. Two things were still missing, and both are needed before anyone can honestly say a
 * store got better:
 *
 *   STATS.  There was no way to read a store's lesson shape. Without a before/after histogram, "the
 *           sweep worked" is an assertion, not a measurement. The one real number this program has on
 *           the subject — 22 records, 7 AVOID, all `workspace`, all importance 0.9, none with an
 *           expiry — was produced by an ad-hoc script, and a number nobody can reproduce is not
 *           evidence. This makes it a command.
 *
 *   PURGE.  A TTL was invisibility, never deletion. `memory-expired-purge.ts` fixes the mechanism;
 *           this is the operator's way in.
 *
 * SEPARATE FILE, deliberately. `memory-command.ts` is already 2,796 lines; adding a projection and two
 * renderers to it would make a long file longer. This module owns one concern — describing and
 * reporting operational-lesson hygiene — and the command file keeps only the dispatch.
 *
 * WHAT IS DELIBERATELY NOT HERE: no new definition of "is a lesson" and no new definition of
 * "expired". Both come from `@omega/memory`, reached through `@omega/core`'s re-export the way every other CLI
 * memory import does, because a report that classifies records differently from the migration
 * that rewrites them would make the before/after histogram a lie about the very thing it measures.
 */

import {
  operationalLessonClassification,
  memoryRecordTtlExpired,
  type ExpiredPurgeResult,
  type MemoryStore
} from "@omega/core";

/** Stamped on the JSON so a receipt can name the shape it quotes. */
export const OMEGA_LESSON_STATS_PROTOCOL = "omega-lesson-stats/v1" as const;

export interface LessonStats {
  readonly protocol: typeof OMEGA_LESSON_STATS_PROTOCOL;
  /** Every record in the store — the denominator for every percentage below. */
  readonly records: number;
  /** Records that look like the distiller's output, native or legacy. */
  readonly lessons: number;
  /** Distinct lesson contents; `lessons - distinct` is what the dedupe has yet to collapse. */
  readonly distinct: number;
  /** Lessons already in the post-fix shape: `agent` scope + protocol stamp. */
  readonly native: number;
  /** Lessons still in the pre-fix shape. Non-zero ⇒ `omega memory lessons sweep` has work to do. */
  readonly legacy: number;
  /** Operational-looking text with insufficient provenance; excluded from lesson counts. */
  readonly ambiguous: number;
  readonly protectedHuman: number;
  /** Lessons whose TTL has elapsed and which are therefore invisible to recall but still on disk. */
  readonly expired: number;
  /** Lessons carrying no TTL at all — the "recalled forever" population. */
  readonly withoutExpiry: number;
  readonly scopes: Readonly<Record<string, number>>;
  /** Importance values rounded to two decimals, so a 0.45 band is visible rather than smeared. */
  readonly importance: Readonly<Record<string, number>>;
  /** The largest importance held by any lesson. The live-store defect was this reading 0.9. */
  readonly maxLessonImportance: number;
  /** The largest importance held by anything at all, so a lesson topping the store is obvious. */
  readonly maxStoreImportance: number;
}

function bump(into: Record<string, number>, key: string): void {
  into[key] = (into[key] ?? 0) + 1;
}

/**
 * Describe a store's operational-lesson population.
 *
 * Read-only by construction: it calls `list` and nothing else.
 */
export async function operationalLessonStats(store: MemoryStore, now: () => number = Date.now): Promise<LessonStats> {
  const records = await store.list();
  const nowMs = now();
  const scopes: Record<string, number> = {};
  const importance: Record<string, number> = {};
  const contents = new Set<string>();

  let lessons = 0;
  let native = 0;
  let ambiguous = 0;
  let protectedHuman = 0;
  let expired = 0;
  let withoutExpiry = 0;
  let maxLessonImportance = 0;
  let maxStoreImportance = 0;

  for (const record of records) {
    maxStoreImportance = Math.max(maxStoreImportance, record.importance);
    const classification = operationalLessonClassification(record);
    if (classification === "ambiguous") { ambiguous += 1; continue; }
    if (classification === "protected") { protectedHuman += 1; continue; }
    if (classification === "unrelated") continue;

    lessons += 1;
    contents.add(record.content.trim());
    bump(scopes, record.scope);
    bump(importance, record.importance.toFixed(2));
    maxLessonImportance = Math.max(maxLessonImportance, record.importance);

    if (classification === "native") {
      native += 1;
    }
    if (record.metadata?.expiresAt === undefined) withoutExpiry += 1;
    else if (memoryRecordTtlExpired(record.metadata, nowMs)) expired += 1;
  }

  return {
    protocol: OMEGA_LESSON_STATS_PROTOCOL,
    records: records.length,
    lessons,
    distinct: contents.size,
    native,
    legacy: lessons - native,
    ambiguous,
    protectedHuman,
    expired,
    withoutExpiry,
    scopes,
    importance,
    maxLessonImportance,
    maxStoreImportance
  };
}

function percent(part: number, whole: number): string {
  if (whole === 0) return "0.0%";
  return `${((part / whole) * 100).toFixed(1)}%`;
}

function histogram(counts: Readonly<Record<string, number>>): string {
  const entries = Object.entries(counts).sort(([a], [b]) => a.localeCompare(b));
  if (entries.length === 0) return "{}";
  return `{${entries.map(([key, count]) => `${key}:${String(count)}`).join(", ")}}`;
}

/**
 * The human rendering. Every line carries its denominator: a bare "7 lessons" tells an operator
 * nothing about whether their store is healthy, and "7 of 22 (31.8%)" is the number this row exists
 * to move.
 */
export function renderLessonStats(stats: LessonStats, storePath: string): string[] {
  return [
    `memory lessons stats: ${storePath}`,
    `  records:      ${String(stats.records)}`,
    `  lessons:      ${String(stats.lessons)} (${percent(stats.lessons, stats.records)} of the store), ${String(stats.distinct)} distinct`,
    `  shape:        ${String(stats.native)} native (agent scope + protocol), ${String(stats.legacy)} legacy`,
    `  protected:    ${String(stats.protectedHuman)} human-authored; ${String(stats.ambiguous)} ambiguous record(s) left unchanged`,
    `  expiry:       ${String(stats.expired)} expired but still on disk, ${String(stats.withoutExpiry)} with no expiry at all`,
    `  scopes:       ${histogram(stats.scopes)}`,
    `  importance:   ${histogram(stats.importance)}`,
    `  max importance: ${stats.maxLessonImportance.toFixed(2)} held by a lesson, ${stats.maxStoreImportance.toFixed(2)} anywhere in the store`,
    ...(stats.legacy > 0 ? [`  -> ${String(stats.legacy)} legacy lesson(s): run \`omega memory lessons plan\` to see the migration.`] : []),
    ...(stats.expired > 0 ? [`  -> ${String(stats.expired)} expired lesson(s) still occupy the store: run \`omega memory lessons purge-expired --apply\`.`] : [])
  ];
}

/**
 * The purge rendering. States plainly whether anything was written, because the same command with and
 * without `--apply` produces the same candidate list and only one of them changed the store.
 */
export function renderExpiredPurge(result: ExpiredPurgeResult, storePath: string): string[] {
  const head = result.applied
    ? `memory lessons purge-expired: removed ${String(result.deleted)} of ${String(result.candidates.length)} expired lesson(s) from ${storePath}`
    : `memory lessons purge-expired (dry run, nothing written): ${String(result.candidates.length)} expired lesson(s) in ${storePath}`;
  return [
    head,
    `  inspected ${String(result.inspected)} record(s); ${String(result.liveInScope)} lesson(s) still within their TTL`,
    ...(result.truncated ? ["  NOTE: the candidate list was truncated by --limit; re-run to continue."] : []),
    ...result.candidates.map(
      (candidate) => `  ${candidate.id} ${candidate.scope} expired ${String(Math.floor(candidate.expiredForMs / 86_400_000))}d ago (${candidate.expiresAt})`
    ),
    ...result.missing.map((id) => `  already gone: ${id}`),
    ...result.failures.map((failure) => `  FAILED ${failure.id}: ${failure.error}`),
    ...(result.applied ? [] : ["  Pass --apply to remove them."])
  ];
}
