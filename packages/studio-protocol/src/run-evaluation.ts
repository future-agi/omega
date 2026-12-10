import { invalidExperiment, parseStudioExperimentEvaluators, STUDIO_EXPERIMENT_JUDGE_KINDS, studioEvaluatorUsesReference, type StudioExperimentEvaluator, type StudioExperimentEvaluatorRef, type StudioExperimentJudgeScore } from "./experiment.js";
import { isJsonObject } from "./json.js";

export const STUDIO_RUN_EVALUATIONS_PROTOCOL = "studio-run-evaluations/1";
export interface StudioRunEvaluationRequest { readonly evaluators: readonly (StudioExperimentEvaluator | StudioExperimentEvaluatorRef)[] }
export interface StudioRunEvaluation {
  readonly protocol: typeof STUDIO_RUN_EVALUATIONS_PROTOCOL; readonly id: string; readonly runId: string;
  readonly evaluators: readonly StudioExperimentEvaluator[]; readonly score: number; readonly passed: boolean;
  readonly judges: readonly StudioExperimentJudgeScore[]; readonly createdAt: string;
}
export interface StudioRunEvaluationList { readonly protocol: typeof STUDIO_RUN_EVALUATIONS_PROTOCOL; readonly evaluations: readonly StudioRunEvaluation[] }

// Normalize own JSON fields, including judge options, before invoking the shared evaluator parser.
function inert(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(inert);
  return isJsonObject(value) ? Object.assign(Object.create(null), Object.fromEntries(Object.entries(value).map(([key, item]) => [key, inert(item)]))) : value;
}
function object(value: unknown, keys: string[]): Record<string, unknown> {
  if (!isJsonObject(value) || Object.keys(value).some((key) => !keys.includes(key)) || keys.some((key) => !Object.hasOwn(value, key))) throw invalidExperiment("$", `expected fields: ${keys.join(", ")}`);
  return inert(value) as Record<string, unknown>;
}
const text = (value: unknown): value is string => typeof value === "string" && value.length > 0;
const number = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;
export function parseStudioRunEvaluationRequest(value: unknown): StudioRunEvaluationRequest {
  const body = object(value, ["evaluators"]);
  return { evaluators: refuseReferenceChecks(parseStudioExperimentEvaluators(body.evaluators, "request")) };
}
/**
 * A run evaluation scores one run, which no dataset row stands behind, so an evaluator that scores against a row's
 * reference output (inline here, or a registry judge once the server resolved it) is a 422 at its usesReference.
 */
export function refuseReferenceChecks<T extends StudioExperimentEvaluator | StudioExperimentEvaluatorRef>(evaluators: readonly T[]): T[] {
  evaluators.forEach((evaluator, index) => {
    if (!Object.hasOwn(evaluator, "ref") && studioEvaluatorUsesReference(evaluator as StudioExperimentEvaluator)) {
      throw invalidExperiment(`$.evaluators[${index}].usesReference`, "a run evaluation has no dataset row, so no reference output to compare with");
    }
  });
  return [...evaluators];
}
export function parseStudioRunEvaluation(value: unknown): StudioRunEvaluation {
  const body = object(value, ["protocol", "id", "runId", "evaluators", "score", "passed", "judges", "createdAt"]);
  if (body.protocol !== STUDIO_RUN_EVALUATIONS_PROTOCOL || !text(body.id) || !text(body.runId) || !number(body.score) || typeof body.passed !== "boolean" || !text(body.createdAt) || !Number.isFinite(Date.parse(body.createdAt))) throw invalidExperiment("$", "invalid run evaluation");
  const evaluators = parseStudioExperimentEvaluators(body.evaluators, "resolved");
  if (!Array.isArray(body.judges)) throw invalidExperiment("$.judges", "must list judge scores");
  const judges = body.judges.map((value) => {
    const judge = object(value, ["id", "kind", "score", "passed", "required", "weight", "reason"]);
    if (!text(judge.id) || !(STUDIO_EXPERIMENT_JUDGE_KINDS as readonly unknown[]).includes(judge.kind) || !number(judge.score) || !number(judge.weight) || typeof judge.passed !== "boolean" || typeof judge.required !== "boolean" || typeof judge.reason !== "string") throw invalidExperiment("$.judges", "invalid judge score");
    return judge as unknown as StudioExperimentJudgeScore;
  });
  return { protocol: STUDIO_RUN_EVALUATIONS_PROTOCOL, id: body.id, runId: body.runId, evaluators, score: body.score, passed: body.passed, judges, createdAt: body.createdAt };
}
export function parseStudioRunEvaluationList(value: unknown): StudioRunEvaluationList {
  const body = object(value, ["protocol", "evaluations"]);
  if (body.protocol !== STUDIO_RUN_EVALUATIONS_PROTOCOL || !Array.isArray(body.evaluations)) throw invalidExperiment("$", "invalid run evaluation list");
  return { protocol: STUDIO_RUN_EVALUATIONS_PROTOCOL, evaluations: body.evaluations.map(parseStudioRunEvaluation) };
}
