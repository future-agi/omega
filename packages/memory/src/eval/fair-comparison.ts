/**
 * Equal-budget comparison — the module that makes the refutation of 2026-07-28 unrepeatable.
 *
 * WHAT WAS PUBLISHED AND WHY IT WAS WRONG. Commit `5444748c` published "beats both cognee retrievers
 * on every metric and every subgroup, n=1527". The table was arithmetically correct and the
 * comparison was not: our column was an **argmax over five configurations, swept on the very 1527
 * questions it was then reported on**, and cognee's columns were **one untuned default each**. Given
 * equal draws and the same argmax rule, the headline inverted — `recall_all@5` went from +0.0517
 * ours to **-0.0276, p=0.0010, cognee wins**. Retracted at `97a9e335`.
 *
 * Nothing in the harness had to be wrong for that to happen. The harness simply had no idea that a
 * comparison HAS a budget, so it printed one side's best-of-five against the other side's first-try
 * without a word. This module gives the harness that idea, and three refusals:
 *
 *   1. **UNEQUAL DRAWS ARE REFUSED.** `buildFairComparison` counts the configurations each side was
 *      allowed to draw and throws when they differ, unless a `BudgetWaiver` is passed that names the
 *      reason, the author, and — required, because it is the part people omit — which side the
 *      inequality flatters. This sits beside the two refusals the harness already had: a blended
 *      cross-benchmark score, and an LLM-judged number missing its temperature.
 *   2. **SELECTION IS LEAVE-ONE-CONVERSATION-OUT.** A configuration chosen on the questions it is
 *      then scored on is fitted to them. LOCO chooses on the other conversations and scores on the
 *      held-out one, so the reported number is one the configuration did not get to see. Both the
 *      in-sample and the held-out number are reported, and the OPTIMISM between them is printed as
 *      its own row: it is the size of the effect that caused the retraction, measured rather than
 *      argued. On the corrected LoCoMo table it was 0.0000, which is a real and publishable result —
 *      it says the sweep was flat, not that the sweep was honest.
 *      Folds are conversations, not questions: 1527 LoCoMo questions come from 10 conversations, and
 *      a random question-level split leaks a conversation's corpus into its own selection.
 *   3. **EVERY DIFFERENCE CARRIES ITS DISCORDANT COUNTS AND AN EXACT p.** See `paired-test.ts`.
 *      "+0.0072 on n=278" renders here as "7/7 discordant, exact p=1.0000", which is what it was.
 *
 * WHAT THIS MODULE DOES NOT DO. It does not decide whether a comparison is meaningful. Two sides
 * measured by different graders, or at different context budgets, or one answering and one
 * retrieving, are unequal in ways no draw count can see — `metricName` is carried verbatim into the
 * output so the reader can check, and the completion-arm lane exists because that check failed once.
 */

import { exactMcNemar, pairByUnitId } from "./paired-test.js";
import type { McNemarResult } from "./paired-test.js";

/** One question's outcome under one configuration. `groupId` is the LOCO fold. */
export interface ScoredQuestion {
  readonly questionId: string;
  /** The conversation / corpus / haystack this question belongs to. Folds are over THIS. */
  readonly groupId: string;
  /** 0 or 1. Binarise a continuous grader with a declared threshold first. */
  readonly score: number;
  /** The benchmark's own type, for the subgroup rows. Every question or none. */
  readonly questionType?: string;
}

/** One configuration a side was allowed to try. The COUNT of these is the budget. */
export interface ConfigurationDraw {
  readonly configurationId: string;
  readonly results: readonly ScoredQuestion[];
}

/** One comparison side: configuration draws and a disclosure of the pool they came from. */
export interface ComparisonSide {
  readonly side: string;
  readonly draws: readonly ConfigurationDraw[];
  /**
   * WHERE THIS SIDE'S CONFIGURATION POOL CAME FROM. Required, and non-empty.
   *
   * Equal counts are necessary and NOT sufficient, which this lane learned from its own first
   * equal-budget table. Both sides drew 2 and the comparison was still asymmetric: our 2 were drawn
   * from a five-point grid we can run at will, and cognee's 2 were the only two of its retrievers we
   * had recorded rankings for. Same number, different opportunity. A count cannot see that; a
   * sentence can, so every side has to write one and it is printed above the numbers.
   *
   * Say what the pool is and what it EXCLUDES, e.g. "cognee 1.4.0's two chunk-returning search types;
   * excludes its four completion retrievers, which return prose and no ids".
   */
  readonly pool: string;
}

/**
 * An explicit, signed acknowledgement that the budgets were not equal.
 *
 * Every field is required. `flatters` is required because it is the one an author leaves out: a
 * waiver that does not say who benefits is not a disclosure, it is a formality.
 */
export interface BudgetWaiver {
  /** Why the budgets differ. */
  readonly reason: string;
  /** Who declares the waiver. */
  readonly declaredBy: string;
  /** Which side the unequal budget flatters, and by what mechanism. */
  readonly flatters: string;
}

/** Input to `buildFairComparison`: the metric, both sides' configuration draws, and any disclosures. */
export interface FairComparisonInput {
  /** What was measured, verbatim, e.g. "recall_all@10" or "LoCoMo token-F1 >= 0.5 @ contextK=10". */
  readonly metricName: string;
  /** Your system's side: its name, its configuration draws and where the draws came from. */
  readonly ours: ComparisonSide;
  /** The compared system's side, in the same shape as `ours`. */
  readonly theirs: ComparisonSide;
  /** Overrides the text that describes the selection rule; the rule itself is fixed in code for both sides.
   *
   * @default DEFAULT_SELECTION_RULE */
  readonly selectionRule?: string;
  /** Acknowledges unequal draw counts. Without it, sides with different numbers of draws throw; with it,
   * `reason`, `declaredBy` and `flatters` must all be non-blank, and the waiver is carried into the result. */
  readonly budgetWaiver?: BudgetWaiver;
  /** Free-text notes carried into the result and printed with the rendered comparison. */
  readonly notes?: readonly string[];
}

/** Configuration selected without one held-out group, with fold size and training-fold mean. */
export interface FoldSelection {
  readonly heldOutGroupId: string;
  readonly selectedConfigurationId: string;
  readonly questionsInFold: number;
  /** Mean over the OTHER folds, which is what the selection maximised. */
  readonly selectionMean: number;
}

/** Per-side fitted and held-out means, configuration budget, fold choices and selection optimism. */
export interface SideSelection {
  readonly side: string;
  /** Where the configurations came from, and what the pool excludes. */
  readonly pool: string;
  /** The budget. The number the retracted table did not print. */
  readonly draws: number;
  readonly configurationIds: readonly string[];
  /** Argmax over ALL questions — the fitted choice, reported so the optimism is checkable. */
  readonly inSampleConfigurationId: string;
  readonly inSampleMean: number;
  readonly heldOutMean: number;
  /** `inSampleMean - heldOutMean`. How much the sweep flattered this side. */
  readonly optimism: number;
  readonly folds: readonly FoldSelection[];
  /** How many DIFFERENT configurations LOCO picked. 1 means the sweep was flat. */
  readonly distinctSelections: number;
}

/** Mean-score difference between sides and their paired McNemar result. */
export interface ComparisonArm {
  readonly difference: number;
  readonly paired: McNemarResult;
}

/** Question-type slice with its sample count, score difference and paired McNemar result. */
export interface SubgroupComparison {
  readonly questionType: string;
  readonly n: number;
  readonly difference: number;
  readonly paired: McNemarResult;
}

/** Two-sided comparison reporting fitted and held-out results, selection optimism and budget disclosures. */
export interface FairComparison {
  readonly metricName: string;
  readonly n: number;
  readonly groups: number;
  readonly selectionRule: string;
  readonly ours: SideSelection;
  readonly theirs: SideSelection;
  /** Both sides at their fitted argmax. Reported to be compared against `heldOut`, never alone. */
  readonly inSample: ComparisonArm;
  /** Both sides under leave-one-conversation-out. THIS is the reportable number. */
  readonly heldOut: ComparisonArm;
  /** `inSample.difference - heldOut.difference`. */
  readonly optimism: number;
  readonly bySubgroup: readonly SubgroupComparison[];
  readonly budgetWaiver?: BudgetWaiver;
  readonly notes?: readonly string[];
}

/** Reported leave-one-conversation-out rule, breaking mean-score ties by smallest configuration id. */
export const DEFAULT_SELECTION_RULE =
  "leave-one-conversation-out; within a fold, argmax of the mean over the OTHER conversations; " +
  "ties broken by the lexicographically smallest configurationId. Identical rule on both sides.";

function assertSide(side: ComparisonSide): void {
  if (side.pool === undefined || side.pool.trim() === "") {
    throw new Error(
      `Side "${side.side}" does not say where its configuration pool came from. Equal counts are not ` +
        "equal opportunity: two sides can both draw 2 while one drew from a grid it can re-run at " +
        "will and the other from the only two arms anybody had recorded. The draw count cannot see " +
        "that difference, so the pool has to be stated and it is printed above the numbers."
    );
  }
  if (side.draws.length === 0) {
    throw new Error(
      `Side "${side.side}" drew zero configurations. A side with no configuration is not a side; ` +
        "it is a missing arm, and a comparison against a missing arm is a comparison against nothing."
    );
  }
  const ids = new Set<string>();
  for (const draw of side.draws) {
    if (ids.has(draw.configurationId)) {
      throw new Error(
        `Side "${side.side}" lists configuration "${draw.configurationId}" twice. Counting one ` +
          "configuration as two draws inflates the declared budget without spending it, which is " +
          "the disclosure running backwards."
      );
    }
    ids.add(draw.configurationId);
  }
}

/** Index one draw by question id, checking the shape as it goes. */
function indexDraw(side: string, draw: ConfigurationDraw): ReadonlyMap<string, ScoredQuestion> {
  const byQuestion = new Map<string, ScoredQuestion>();
  for (const result of draw.results) {
    if (byQuestion.has(result.questionId)) {
      throw new Error(
        `Side "${side}" configuration "${draw.configurationId}" scores question ` +
          `"${result.questionId}" twice.`
      );
    }
    if (result.score !== 0 && result.score !== 1) {
      throw new Error(
        `Side "${side}" configuration "${draw.configurationId}" scores question ` +
          `"${result.questionId}" as ${result.score}. This comparison is paired and exact, so every ` +
          "outcome must be 0 or 1; binarise a continuous grader with a declared threshold first."
      );
    }
    byQuestion.set(result.questionId, result);
  }
  return byQuestion;
}

interface SideIndex {
  readonly side: string;
  readonly pool: string;
  readonly draws: readonly { readonly configurationId: string; readonly byQuestion: ReadonlyMap<string, ScoredQuestion> }[];
}

function buildIndex(side: ComparisonSide): SideIndex {
  assertSide(side);
  return {
    side: side.side,
    pool: side.pool,
    draws: side.draws.map((draw) => ({ configurationId: draw.configurationId, byQuestion: indexDraw(side.side, draw) }))
  };
}

/** The universe of questions, plus the group each belongs to. Every draw must cover it exactly. */
function reconcileQuestions(
  indexes: readonly SideIndex[]
): { readonly questionIds: readonly string[]; readonly groupOf: ReadonlyMap<string, string>; readonly typeOf: ReadonlyMap<string, string> } {
  const first = indexes[0]?.draws[0];
  if (first === undefined) {
    throw new Error("A comparison needs at least one configuration on each side.");
  }
  const questionIds = [...first.byQuestion.keys()].sort();
  const groupOf = new Map<string, string>();
  const typeOf = new Map<string, string>();
  for (const index of indexes) {
    for (const draw of index.draws) {
      if (draw.byQuestion.size !== questionIds.length) {
        throw new Error(
          `Side "${index.side}" configuration "${draw.configurationId}" scored ` +
            `${draw.byQuestion.size} questions but the comparison is over ${questionIds.length}. ` +
            "Every configuration on every side must be scored on the SAME questions, or the " +
            "argmax is partly an argmax over which questions each configuration was asked."
        );
      }
      for (const questionId of questionIds) {
        const result = draw.byQuestion.get(questionId);
        if (result === undefined) {
          throw new Error(
            `Side "${index.side}" configuration "${draw.configurationId}" is missing question ` +
              `"${questionId}".`
          );
        }
        const knownGroup = groupOf.get(questionId);
        if (knownGroup !== undefined && knownGroup !== result.groupId) {
          throw new Error(
            `Question "${questionId}" is in group "${knownGroup}" in one arm and "${result.groupId}" ` +
              "in another. The fold a question belongs to cannot depend on the configuration."
          );
        }
        groupOf.set(questionId, result.groupId);
        if (result.questionType !== undefined) {
          typeOf.set(questionId, result.questionType);
        }
      }
    }
  }
  if (typeOf.size !== 0 && typeOf.size !== questionIds.length) {
    throw new Error(
      `${typeOf.size} of ${questionIds.length} questions carry a questionType. A partial breakdown ` +
        "hides whichever subgroup was left unlabelled — label every question or none."
    );
  }
  return { questionIds, groupOf, typeOf };
}

function meanOver(byQuestion: ReadonlyMap<string, ScoredQuestion>, questionIds: readonly string[]): number {
  if (questionIds.length === 0) return 0;
  let total = 0;
  for (const questionId of questionIds) {
    total += byQuestion.get(questionId)?.score ?? 0;
  }
  return total / questionIds.length;
}

/** Argmax with a fixed, stated tie-break. Used for BOTH sides and for BOTH the in-sample and LOCO fits. */
function argmax(
  index: SideIndex,
  questionIds: readonly string[]
): { readonly configurationId: string; readonly mean: number } {
  let best: { configurationId: string; mean: number } | undefined;
  for (const draw of [...index.draws].sort((a, b) => a.configurationId.localeCompare(b.configurationId))) {
    const mean = meanOver(draw.byQuestion, questionIds);
    if (best === undefined || mean > best.mean) {
      best = { configurationId: draw.configurationId, mean };
    }
  }
  return best as { configurationId: string; mean: number };
}

interface SideOutcome {
  readonly selection: SideSelection;
  readonly inSample: ReadonlyMap<string, number>;
  readonly heldOut: ReadonlyMap<string, number>;
}

function selectSide(
  index: SideIndex,
  questionIds: readonly string[],
  groupOf: ReadonlyMap<string, string>,
  groups: readonly string[]
): SideOutcome {
  const byConfiguration = new Map(index.draws.map((draw) => [draw.configurationId, draw.byQuestion]));
  const inSampleFit = argmax(index, questionIds);
  const inSample = new Map<string, number>();
  const fitted = byConfiguration.get(inSampleFit.configurationId) as ReadonlyMap<string, ScoredQuestion>;
  for (const questionId of questionIds) {
    inSample.set(questionId, fitted.get(questionId)?.score ?? 0);
  }

  const heldOut = new Map<string, number>();
  const folds: FoldSelection[] = [];
  for (const group of groups) {
    const inFold = questionIds.filter((questionId) => groupOf.get(questionId) === group);
    const outOfFold = questionIds.filter((questionId) => groupOf.get(questionId) !== group);
    const fit = argmax(index, outOfFold);
    const selected = byConfiguration.get(fit.configurationId) as ReadonlyMap<string, ScoredQuestion>;
    for (const questionId of inFold) {
      heldOut.set(questionId, selected.get(questionId)?.score ?? 0);
    }
    folds.push({
      heldOutGroupId: group,
      selectedConfigurationId: fit.configurationId,
      questionsInFold: inFold.length,
      selectionMean: fit.mean
    });
  }

  const heldOutMean = questionIds.reduce((sum, id) => sum + (heldOut.get(id) ?? 0), 0) / questionIds.length;
  return {
    selection: {
      side: index.side,
      pool: index.pool,
      draws: index.draws.length,
      configurationIds: index.draws.map((draw) => draw.configurationId),
      inSampleConfigurationId: inSampleFit.configurationId,
      inSampleMean: inSampleFit.mean,
      heldOutMean,
      optimism: inSampleFit.mean - heldOutMean,
      folds,
      distinctSelections: new Set(folds.map((fold) => fold.selectedConfigurationId)).size
    },
    inSample,
    heldOut
  };
}

function arm(ours: ReadonlyMap<string, number>, theirs: ReadonlyMap<string, number>, context: string): ComparisonArm {
  const paired = exactMcNemar(pairByUnitId(ours, theirs, context));
  return { difference: paired.difference, paired };
}

/**
 * Build a comparison, or throw. The throws are the feature — every one of them is a way the
 * retracted table could have been produced without anyone lying.
 */
export function buildFairComparison(input: FairComparisonInput): FairComparison {
  const ours = buildIndex(input.ours);
  const theirs = buildIndex(input.theirs);

  if (ours.draws.length !== theirs.draws.length && input.budgetWaiver === undefined) {
    throw new Error(
      `Unequal configuration budget: "${input.ours.side}" drew ${ours.draws.length} configurations ` +
        `(${ours.draws.map((d) => d.configurationId).join(", ")}) and "${input.theirs.side}" drew ` +
        `${theirs.draws.length} (${theirs.draws.map((d) => d.configurationId).join(", ")}). ` +
        "An argmax over more draws wins by arithmetic before it wins by retrieval — that is exactly " +
        "how `recall_all@5 +0.0517 ours` became `-0.0276, p=0.0010, cognee wins` once the draws were " +
        "equalised. Give both sides the same number of draws, or pass a `budgetWaiver` naming the " +
        "reason, the author, and which side the inequality flatters."
    );
  }
  if (input.budgetWaiver !== undefined) {
    const missing = (["reason", "declaredBy", "flatters"] as const).filter(
      (field) => (input.budgetWaiver as BudgetWaiver)[field].trim() === ""
    );
    if (missing.length > 0) {
      throw new Error(
        `A budget waiver is incomplete (${missing.join(", ")}). A waiver that does not say who ` +
          "benefits from the unequal budget is not a disclosure."
      );
    }
  }

  const { questionIds, groupOf, typeOf } = reconcileQuestions([ours, theirs]);
  const groups = [...new Set(questionIds.map((questionId) => groupOf.get(questionId) as string))].sort();
  if (groups.length < 2) {
    throw new Error(
      `Leave-one-conversation-out needs at least 2 groups; this comparison has ${groups.length} ` +
        `(${groups.join(", ") || "none"}). With one group there is nothing to hold out, so every ` +
        "configuration would be selected on the questions it is then scored on."
    );
  }

  const ourOutcome = selectSide(ours, questionIds, groupOf, groups);
  const theirOutcome = selectSide(theirs, questionIds, groupOf, groups);

  const inSample = arm(ourOutcome.inSample, theirOutcome.inSample, `${input.metricName} in-sample`);
  const heldOut = arm(ourOutcome.heldOut, theirOutcome.heldOut, `${input.metricName} held-out`);

  const bySubgroup: SubgroupComparison[] = [];
  if (typeOf.size > 0) {
    for (const questionType of [...new Set([...typeOf.values()])].sort()) {
      const ids = questionIds.filter((questionId) => typeOf.get(questionId) === questionType);
      const oursSub = new Map(ids.map((id) => [id, ourOutcome.heldOut.get(id) as number]));
      const theirsSub = new Map(ids.map((id) => [id, theirOutcome.heldOut.get(id) as number]));
      const subArm = arm(oursSub, theirsSub, `${input.metricName} held-out / ${questionType}`);
      bySubgroup.push({ questionType, n: ids.length, difference: subArm.difference, paired: subArm.paired });
    }
    const covered = bySubgroup.reduce((sum, row) => sum + row.n, 0);
    if (covered !== questionIds.length) {
      throw new Error(
        `Subgroups cover ${covered} of ${questionIds.length} questions. A breakdown that does not ` +
          "PARTITION its headline can hide a subgroup moving the other way."
      );
    }
  }

  return {
    metricName: input.metricName,
    n: questionIds.length,
    groups: groups.length,
    selectionRule: input.selectionRule ?? DEFAULT_SELECTION_RULE,
    ours: ourOutcome.selection,
    theirs: theirOutcome.selection,
    inSample,
    heldOut,
    optimism: inSample.difference - heldOut.difference,
    bySubgroup,
    ...(input.budgetWaiver !== undefined ? { budgetWaiver: input.budgetWaiver } : {}),
    ...(input.notes !== undefined ? { notes: input.notes } : {})
  };
}
