import type { ModelGradedEvaluatorScorer } from "@omega/core";

const normalize = (text: string) => text.trim().replace(/\s+/g, " ").toLowerCase();

export const normalizedEqualityScorer: ModelGradedEvaluatorScorer = (expected, actual) =>
  normalize(expected) === normalize(actual) ? 1 : 0;

// Pass these options to runModelGradedEval or createModelGradedEvaluator.
export const exactMatchOptions = { scorer: normalizedEqualityScorer, passThreshold: 1 };
