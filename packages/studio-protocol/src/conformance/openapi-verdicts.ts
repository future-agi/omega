import type { StudioJsonSchema } from "./json-schema.js";
import type { StudioOperation } from "./openapi.js";

const error = (description: string) => ({ description, body: "StudioErrorBody" });
const text: StudioJsonSchema = { type: "string", minLength: 1 };
const number: StudioJsonSchema = { type: "number" };

export const STUDIO_VERDICT_OPERATIONS: readonly StudioOperation[] = [
  {
    operationId: "getVerdict",
    method: "get",
    path: "/studio/v1/verdicts/{verdictId}",
    tag: "Runs",
    parameters: [
      {
        name: "verdictId",
        in: "path",
        description: "The promotion decision's id, as a run record's promotionDecisionId names it.",
        schema: { type: "string", minLength: 1 },
      },
    ],
    summary:
      "Why a candidate run was promoted or rejected against its baseline run: both scores, the bar and the decision. Deleting either run deletes the verdict.",
    responses: {
      200: { description: "The recorded comparison.", body: "StudioVerdict" },
      401: error("No valid token: open Studio from the link omega dev printed."),
      403: error("The Host or Origin is not this local server or an allowed origin."),
      404: error(
        "not_found: no verdict is stored under this id, or the caller may not read both of its runs.",
      ),
    },
  },
];

export const STUDIO_VERDICT_COMPONENT_SCHEMAS: Readonly<Record<string, StudioJsonSchema>> = {
  StudioVerdict: {
    type: "object",
    additionalProperties: false,
    properties: {
      verdictId: text,
      candidateRunId: text,
      baselineRunId: text,
      metric: text,
      candidateScore: number,
      baselineScore: number,
      bar: number,
      decision: { enum: ["promoted", "rejected"] },
      reason: text,
    },
    required: [
      "verdictId",
      "candidateRunId",
      "baselineRunId",
      "candidateScore",
      "baselineScore",
      "bar",
      "decision",
      "reason",
    ],
  },
};
