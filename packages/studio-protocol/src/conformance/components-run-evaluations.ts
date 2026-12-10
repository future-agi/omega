import { STUDIO_RUN_EVALUATIONS_PROTOCOL } from "../run-evaluation.js";
import type { StudioJsonSchema } from "./json-schema.js";

const ref = (name: string): StudioJsonSchema => ({ $ref: `#/components/schemas/${name}` });
const text: StudioJsonSchema = { type: "string", minLength: 1 };
const object = (properties: Record<string, StudioJsonSchema>): StudioJsonSchema => ({
  type: "object", properties, required: Object.keys(properties), additionalProperties: false
});
const evaluators = (items: StudioJsonSchema): StudioJsonSchema => ({ type: "array", items, minItems: 1, maxItems: 20 });
const protocol: StudioJsonSchema = { const: STUDIO_RUN_EVALUATIONS_PROTOCOL };
export const STUDIO_RUN_EVALUATION_COMPONENT_SCHEMAS: Readonly<Record<string, StudioJsonSchema>> = {
  StudioRunEvaluationRequest: object({ evaluators: evaluators({ anyOf: [ref("StudioExperimentEvaluator"), ref("StudioExperimentEvaluatorRef")] }) }),
  StudioRunEvaluation: object({
    protocol, id: text, runId: text, evaluators: evaluators(ref("StudioExperimentResolvedEvaluator")),
    score: { type: "number", minimum: 0 }, passed: { type: "boolean" },
    judges: { type: "array", items: ref("StudioExperimentJudgeScore") }, createdAt: text
  }),
  StudioRunEvaluationList: object({ protocol, evaluations: { type: "array", items: ref("StudioRunEvaluation") } })
};
