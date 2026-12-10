import type { LocalRevision } from "./local-record.js";

/** Default number of distinct source builds whose revision images a project deploy keeps. */
export const KEPT_REVISION_IMAGES = 5;

/** The revisions `omega deploy rollback <n> --local-docker` can serve now, ascending: not failed (it never served), not one whose image a
 * deploy removed, and not the live one. `rollbackTargetsSentence` and the CLI's runnable command both read this one list. */
export function rollbackTargets(record: { readonly current: number | null; readonly revisions: readonly LocalRevision[] }): number[] {
  return record.revisions.filter((item) => item.status !== "failed" && !(Object.hasOwn(item, "imageRemoved") && item.imageRemoved === true) &&
    item.revision !== record.current).map((item) => item.revision).sort((a, b) => a - b);
}

/** The one sentence every rollback refusal that has other revisions to offer ends with: `Valid rollback targets: r2, r4, r5, r6, r7 (r8 is
 * live); or deploy again to build a new revision.` (each target named, never a range), or, with none, that no other revision keeps its image. */
export function rollbackTargetsSentence(record: { readonly current: number | null; readonly revisions: readonly LocalRevision[] }): string {
  const targets = rollbackTargets(record), live = typeof record.current === "number" ? ` (r${record.current} is live)` : "";
  return targets.length === 0 ? `No other revision keeps its image${live}; deploy again to build a new revision.`
    : `Valid rollback targets: ${targets.map((n) => `r${n}`).join(", ")}${live}; or deploy again to build a new revision.`;
}

export interface RevisionImageHistory {
  /** The new revision and all available revisions of the selected source builds. */
  readonly kept: ReadonlySet<number>;
  /** The images to remove: those of every other revision (failed ones included) that no kept revision also uses, each one of
   * this deployment's own revision images (`<repository>:r<digits>`). */
  readonly remove: readonly string[];
  /** The revisions that went live and whose image is removed: what `revisions` marks as needing a redeploy. */
  readonly removed: ReadonlySet<number>;
  /** The distinct source builds of the rollback targets in `removed`. */
  readonly removedBuildCount: number;
  /** The FAILED revisions (they never served) whose own image the deploy also removes: the committed record marks them too, but the
   * deploy's progress line names only `removed`. */
  readonly removedFailed: ReadonlySet<number>;
  /** Images a dropped revision's entry names that are not this deployment's revision images (a damaged record): never removed. */
  readonly skipped: readonly string[];
}

/**
 * Whether `image` is one of this deployment's own revision images: exactly `<repository>:r<digits>` (localNames' `image`,
 * repository `<prefix>-<name>`). A name the local record gives for an image removal must pass this, so a damaged record can never
 * remove an unrelated image (`postgres:16`, another deployment's revision, one whose repository merely starts with this one).
 */
export function isRevisionImageOf(repository: string, image: string): boolean {
  return image.startsWith(`${repository}:r`) && /^\d+$/.test(image.slice(repository.length + 2));
}

/** Revision numbers named one by one, ascending, as a sentence's subject: `r1`, `r1 and r2`, `r1, r2 and r3`. */
export function revisionList(revisions: Iterable<number>): string {
  const names = [...new Set(revisions)].sort((a, b) => a - b).map((n) => `r${n}`);
  return names.length <= 1 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

/** When a revision last went live: a rollback's time when it was made live again, else its creation; unknown sorts oldest. */
function liveAt(item: LocalRevision): number {
  const times = [item.createdAt, item.rolledBackAt].map((value) => typeof value === "string" ? Date.parse(value) : Number.NaN)
    .filter((value) => Number.isFinite(value));
  return times.length === 0 ? Number.NEGATIVE_INFINITY : Math.max(...times);
}

/** Follow reuses to the source build, including an ancestor whose record is missing. Cycles have no shared source. */
export function sourceBuildRevision(item: LocalRevision, byRevision: ReadonlyMap<number, LocalRevision>): number {
  let step = item;
  const seen = new Set([step.revision]);
  for (;;) {
    const from = Object.hasOwn(step, "imageOf") ? step.imageOf : undefined;
    const change = Object.hasOwn(step, "change") ? step.change : undefined;
    if (from === undefined || !Number.isSafeInteger(from) || from < 1 || (change !== "env" && change !== "scale" && change !== "rollback")) return step.revision;
    if (seen.has(from)) return item.revision;
    const parent = byRevision.get(from);
    if (parent === undefined) return from;
    seen.add(from);
    step = parent;
  }
}

/**
 * Pick source builds by the most recently served revision of each, breaking ties by revision number.
 * The new build and the build of the revision it replaces get the first two slots. Keep all available
 * served tags in those groups, and protect any exact tag shared with a kept revision.
 */
export function revisionImageHistory(revisions: readonly LocalRevision[], revision: number, image: string, previous: number | null,
  repository: string, keepImages = KEPT_REVISION_IMAGES): RevisionImageHistory {
  const available = revisions.filter((item) => item.revision === previous || !Object.hasOwn(item, "imageRemoved") || item.imageRemoved !== true);
  const served = available.filter((item) => item.revision !== revision && item.status !== "failed");
  const byRevision = new Map(revisions.map((item) => [item.revision, item]));
  const sources = new Map(served.map((item) => [item.revision, sourceBuildRevision(item, byRevision)]));
  const replaced = served.find((item) => item.revision === previous);
  const others = served.filter((item) => item.revision !== previous)
    .sort((a, b) => liveAt(b) - liveAt(a) || b.revision - a.revision);
  const keptBuilds = new Set([revision]);
  if (replaced !== undefined) keptBuilds.add(sources.get(replaced.revision)!);
  for (const item of others) {
    if (keptBuilds.size >= keepImages) break;
    keptBuilds.add(sources.get(item.revision)!);
  }
  const keptItems = served.filter((item) => keptBuilds.has(sources.get(item.revision)!));
  const kept = new Set([revision, ...keptItems.map((item) => item.revision)]);
  const keptImages = new Set([image, ...keptItems.map((item) => item.image)]);
  const dropped = available.filter((item) => !kept.has(item.revision) && !keptImages.has(item.image));
  const own = dropped.filter((item) => isRevisionImageOf(repository, item.image));
  const removed = own.filter((item) => item.status !== "failed").map((item) => item.revision);
  return {
    kept,
    remove: [...new Set(own.map((item) => item.image))],
    removed: new Set(removed),
    removedBuildCount: new Set(removed.map((number) => sources.get(number))).size,
    removedFailed: new Set(own.filter((item) => item.status === "failed").map((item) => item.revision)),
    skipped: [...new Set(dropped.filter((item) => !isRevisionImageOf(repository, item.image)).map((item) => item.image))]
  };
}

/** Conditional progress before a project build; failed images and tags removed by earlier deploys are not targets. */
export function retentionWarning(revision: number, history: RevisionImageHistory, keepImages: number): string | undefined {
  if (history.removed.size === 0) return undefined;
  const one = history.removed.size === 1, targets = revisionList(history.removed);
  const needed = keepImages + history.removedBuildCount;
  const advice = needed <= 100 ? `To keep ${one ? "it" : "them"}, add --keep-images ${needed}.`
    : `No --keep-images value keeps ${one ? "it" : "them all"} (100 is the most); roll back to ${one ? "it" : "one of them"} first to keep it serving.`;
  return `Warning: when revision ${revision} goes live, ${one ? "the image" : "the images"} of ${targets} ${one ? "is" : "are"} removed ` +
    `(the ${keepImages} most recent distinct images are kept), so ${one ? `${targets} stops being a rollback target` : "they stop being rollback targets"}. ${advice}`;
}
