/**
 * The judge lane, and the probe that decides whether the judge is worth listening to.
 *
 * `JudgeDiscriminationProbe` is the falsification device for this whole harness. It feeds a judge
 * pairs of answers built so that the ONLY way to separate them is to actually read and reason about
 * the content:
 *   - a `correct` arm: a true paraphrase of the gold answer, sharing few surface tokens
 *   - a `near-miss` arm: an answer that is topically adjacent, lexically CLOSER to the gold than the
 *     correct arm is, and factually wrong
 * A lexical-overlap grader, a coin flip, a stub, or a fixture will score at or below chance on this.
 * A real model that reads the content will not. The probe's output (`JudgeDiscriminationResult`) is
 * published alongside every judged number, so a reader can see how much the grader can be trusted
 * before reading the score it produced.
 *
 * This is the same failure the LoCoMo audit measured from the outside: a judge that accepted 62.81%
 * of wrong-but-adjacent answers. Here it is measured from the inside, on every run.
 */

import { assertGraderProvenance, type GradedAnswer, type GraderProvenance } from "./types.js";

/** Minimal text-completion seam. Implemented over a real provider in the runner; never stubbed here. */
export interface JudgeModel {
  readonly id: string;
  complete(input: { readonly system?: string; readonly prompt: string }): Promise<string>;
}

export interface JudgeRequest {
  readonly questionId: string;
  readonly questionType: string;
  readonly question: string;
  readonly goldAnswer: string;
  readonly response: string;
  readonly abstention?: boolean;
}

/** An LLM judge: how to prompt it, how to read its answer, and the provenance a report must carry. */
export interface JudgeDefinition {
  /** Who the judge is (name, source, model, temperature). The run count is added by the runner. */
  readonly provenance: GraderProvenance;
  /** Builds the judge prompt for one question, gold answer and candidate answer. */
  buildPrompt(request: JudgeRequest): string;
  /** Reads the judge model's raw reply as a score. */
  parse(raw: string): number;
  /** System message sent with every judge prompt. When omitted, none is sent. */
  readonly system?: string;
}

/** A physical judge attempt supplied no visible verdict; this is invalid, not a wrong answer. */
export class JudgeNoOutputError extends Error {
  readonly code = "OMEGA_JUDGE_NO_OUTPUT" as const;
  readonly stage = "judge" as const;

  constructor(readonly questionId: string, readonly run: number) {
    super(`Judge returned no visible output for question ${questionId}, run ${run}; no score was assigned.`);
    this.name = "JudgeNoOutputError";
  }
}

/** A question whose replies included a blank one under `runJudge`'s `onNoOutput: "omit"`. */
export interface JudgeMissingOutput {
  readonly questionId: string;
  /** Zero-based repetition of the first blank reply observed for this question. */
  readonly run: number;
}

/**
 * Run one judge over a batch, `runs` times, and average. A single-run LLM-judged number is not a
 * result: cognee repeats its judging 4-5x and reports sigma; mem0 averages 10 runs. The run count is
 * carried into the provenance so a report cannot omit it. Every physical reply must be nonempty:
 * {@link JudgeNoOutputError} refuses the batch before a missing verdict can contribute a zero,
 * including a later repetition hidden by the first reply's nonempty rationale.
 *
 * `onNoOutput` chooses what a blank reply does. "throw" (the default) is the behavior above. "omit"
 * keeps the batch whole: ONE run-major dispatch over every request, exactly the order and calls of the
 * pre-guard runner. A question with any blank reply is left out of `graded` and returned in `missing`;
 * only its repetitions that were not yet dispatched are skipped, so no further spend goes to it.
 */
export function runJudge(
  model: JudgeModel,
  judge: JudgeDefinition,
  requests: readonly JudgeRequest[],
  options: { readonly runs: number; readonly concurrency?: number; readonly onNoOutput: "omit" }
): Promise<{ readonly graded: readonly GradedAnswer[]; readonly provenance: GraderProvenance; readonly missing: readonly JudgeMissingOutput[] }>;
export function runJudge(
  model: JudgeModel,
  judge: JudgeDefinition,
  requests: readonly JudgeRequest[],
  options: { readonly runs: number; readonly concurrency?: number; readonly onNoOutput?: "throw" }
): Promise<{ readonly graded: readonly GradedAnswer[]; readonly provenance: GraderProvenance }>;
export async function runJudge(
  model: JudgeModel,
  judge: JudgeDefinition,
  requests: readonly JudgeRequest[],
  options: { readonly runs: number; readonly concurrency?: number; readonly onNoOutput?: "throw" | "omit" }
): Promise<{ readonly graded: readonly GradedAnswer[]; readonly provenance: GraderProvenance; readonly missing?: readonly JudgeMissingOutput[] }> {
  const provenance = assertGraderProvenance({ ...ownField(judge, "provenance")!, runs: options.runs });
  const concurrency = Math.max(1, options.concurrency ?? 4);
  const omit = options.onNoOutput === "omit";
  const silent = new Set<string>();
  const missing: JudgeMissingOutput[] = [];
  const perQuestion = new Map<string, { scores: number[]; rationale: string; type: string }>();

  const jobs: { request: JudgeRequest; run: number }[] = [];
  for (let run = 0; run < options.runs; run += 1) {
    for (const request of requests) {
      jobs.push({ request, run });
    }
  }

  let cursor = 0;
  const workers = Array.from({ length: Math.min(concurrency, jobs.length) }, async () => {
    for (;;) {
      const index = cursor;
      cursor += 1;
      const job = jobs[index];
      if (job === undefined) {
        return;
      }
      // "omit" only: a question already reported silent is left out, so its undispatched repeats cost nothing.
      if (silent.has(job.request.questionId)) {
        continue;
      }
      const prompt = judge.buildPrompt(job.request);
      let raw: string | undefined;
      try {
        raw = await model.complete({
          ...(judge.system !== undefined ? { system: judge.system } : {}),
          prompt
        });
      } catch (error: unknown) {
        // A seam that already refused a blank with this typed error is the same silence; any other failure still rejects.
        if (!omit || !(error instanceof JudgeNoOutputError)) {
          throw error;
        }
      }
      if (typeof raw !== "string" || raw.trim().length === 0) {
        if (!omit) {
          throw new JudgeNoOutputError(job.request.questionId, job.run);
        }
        if (!silent.has(job.request.questionId)) {
          silent.add(job.request.questionId);
          missing.push({ questionId: job.request.questionId, run: job.run });
        }
        continue;
      }
      // A concurrent repeat may have gone silent while this one was in flight; the question is already out.
      if (silent.has(job.request.questionId)) {
        continue;
      }
      const score = judge.parse(raw);
      const bucket = perQuestion.get(job.request.questionId) ?? {
        scores: [],
        rationale: raw,
        type: job.request.questionType
      };
      bucket.scores.push(score);
      perQuestion.set(job.request.questionId, bucket);
    }
  });
  await Promise.all(workers);

  const graded: GradedAnswer[] = [];
  for (const [questionId, bucket] of perQuestion) {
    if (silent.has(questionId)) {
      continue;
    }
    const total = bucket.scores.reduce((sum, value) => sum + value, 0);
    graded.push({
      questionId,
      questionType: bucket.type,
      score: bucket.scores.length === 0 ? 0 : total / bucket.scores.length,
      grader: provenance,
      rationale: textStart(bucket.rationale, 600)
    });
  }
  return omit ? { graded, provenance, missing } : { graded, provenance };
}

/** One item of the discrimination probe. */
export interface JudgeDiscriminationCase {
  readonly id: string;
  readonly questionType: string;
  readonly question: string;
  readonly goldAnswer: string;
  /** A true paraphrase. A competent judge must accept this. */
  readonly correctAnswer: string;
  /** Topically adjacent, lexically closer to the gold, and FACTUALLY WRONG. Must be rejected. */
  readonly nearMissAnswer: string;
}

export interface JudgeDiscriminationResult {
  readonly judge: GraderProvenance;
  readonly cases: number;
  /** Fraction of true paraphrases accepted. Chance = 0.5 for a coin flip. */
  readonly acceptedCorrect: number;
  /** Fraction of wrong-but-adjacent answers WRONGLY accepted. The LoCoMo audit measured 0.6281. */
  readonly acceptedNearMiss: number;
  /**
   * acceptedCorrect - acceptedNearMiss. A grader that cannot read scores 0 here no matter how it
   * is biased: a stub that says "yes" to everything gets 1.0 - 1.0 = 0, a stub that says "no" gets
   * 0 - 0 = 0, and a coin flip converges to 0.
   */
  readonly discrimination: number;
  readonly perCase: readonly {
    readonly id: string;
    readonly correctAccepted: number;
    readonly nearMissAccepted: number;
  }[];
}

/** Run the probe. Both arms go through the SAME judge path the real grading uses. */
export async function runJudgeDiscriminationProbe(
  model: JudgeModel,
  judge: JudgeDefinition,
  cases: readonly JudgeDiscriminationCase[],
  options: { readonly runs: number; readonly concurrency?: number }
): Promise<JudgeDiscriminationResult> {
  const correctRequests: JudgeRequest[] = cases.map((entry) => ({
    questionId: `${entry.id}#correct`,
    questionType: entry.questionType,
    question: entry.question,
    goldAnswer: entry.goldAnswer,
    response: entry.correctAnswer
  }));
  const nearMissRequests: JudgeRequest[] = cases.map((entry) => ({
    questionId: `${entry.id}#nearmiss`,
    questionType: entry.questionType,
    question: entry.question,
    goldAnswer: entry.goldAnswer,
    response: entry.nearMissAnswer
  }));
  const { graded, provenance } = await runJudge(model, judge, [...correctRequests, ...nearMissRequests], options);
  const byId = new Map(graded.map((entry) => [entry.questionId, entry.score]));
  const perCase = cases.map((entry) => ({
    id: entry.id,
    correctAccepted: byId.get(`${entry.id}#correct`) ?? 0,
    nearMissAccepted: byId.get(`${entry.id}#nearmiss`) ?? 0
  }));
  const acceptedCorrect =
    perCase.length === 0 ? 0 : perCase.reduce((sum, entry) => sum + entry.correctAccepted, 0) / perCase.length;
  const acceptedNearMiss =
    perCase.length === 0 ? 0 : perCase.reduce((sum, entry) => sum + entry.nearMissAccepted, 0) / perCase.length;
  return {
    judge: provenance,
    cases: cases.length,
    acceptedCorrect,
    acceptedNearMiss,
    discrimination: acceptedCorrect - acceptedNearMiss,
    perCase
  };
}

// The own-property read (P-POLL B2). At the end so that no line above it moves (the docs cite these files by line number).
import { ownField } from "../internal/own-fields.js";
import { textStart } from "../internal/whole-text.js";
