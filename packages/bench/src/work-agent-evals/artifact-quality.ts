// Phase 12D — the artifact-quality axis as an INJECTABLE seam.
//
// The seam is core's `ModelGradedEvaluatorScorer` interface (`(expected, actual) => number | Promise`),
// consumed here so a model-backed grader (the core model-graded evaluator, or any conforming scorer)
// plugs in unchanged later. The DEFAULT is a deterministic, structural scorer over the deliverable pair
// so the whole suite runs MODELLESS and reproducibly. A record with no expected/actual deliverable pair
// contributes a null score (no basis) — never a fabricated one.

import type { ModelGradedEvaluatorScorer } from "@omega/core";
import type { ArtifactQualityPerTask, ArtifactQualityResult, WorkTaskRecord } from "./types.js";

/** Normalize a deliverable for structural comparison: trim, lowercase, collapse runs of whitespace. */
function normalizeTokens(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .split(/\s+/)
      .map((t) => t.trim())
      .filter((t) => t.length > 0)
  );
}

/**
 * A deterministic, modelless structural scorer: the Jaccard similarity of the two deliverables' token
 * sets, in [0, 1]. Two empty deliverables score 1 (both absent of content, trivially equal); one empty
 * scores 0. Deterministic and RNG-free, so the artifact-quality axis is reproducible without a model.
 */
export const structuralDeliverableScorer: ModelGradedEvaluatorScorer = (expected, actual) => {
  const a = normalizeTokens(expected);
  const b = normalizeTokens(actual);
  if (a.size === 0 && b.size === 0) return 1;
  if (a.size === 0 || b.size === 0) return 0;
  let intersection = 0;
  for (const token of a) if (b.has(token)) intersection += 1;
  const union = a.size + b.size - intersection;
  return union === 0 ? 0 : intersection / union;
};

function clamp01(value: number): number {
  if (Number.isNaN(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

/**
 * Score the artifact-quality axis over the records. Each record with BOTH an expected and an actual
 * deliverable is graded by `scorer` (default: the deterministic structural scorer); a record missing
 * either is honestly `null` (no basis). Returns the per-task scores + the mean over the gradable set
 * (null when nothing was gradable). Async because a scorer may be model-backed.
 */
export async function evaluateArtifactQuality(
  records: readonly WorkTaskRecord[],
  scorer: ModelGradedEvaluatorScorer = structuralDeliverableScorer
): Promise<ArtifactQualityResult> {
  const perTask: ArtifactQualityPerTask[] = [];
  const scores: number[] = [];
  for (const record of records) {
    if (record.expectedDeliverable !== undefined && record.actualDeliverable !== undefined) {
      const raw = await scorer(record.expectedDeliverable, record.actualDeliverable);
      const score = clamp01(raw);
      scores.push(score);
      perTask.push({ taskSpecId: record.taskSpecId, trialIndex: record.trialIndex, score });
    } else {
      perTask.push({ taskSpecId: record.taskSpecId, trialIndex: record.trialIndex, score: null });
    }
  }
  return {
    scored: scores.length,
    ungradable: records.length - scores.length,
    meanScore: scores.length > 0 ? scores.reduce((t, v) => t + v, 0) / scores.length : null,
    perTask
  };
}
