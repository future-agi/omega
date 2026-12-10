import { describe, expect, it } from "vitest";
import { parseStudioRunEvaluation, parseStudioRunEvaluationList, parseStudioRunEvaluationRequest, STUDIO_RUN_EVALUATIONS_PROTOCOL } from "./run-evaluation.js";
import { studioOpenApiDocument } from "./conformance/openapi.js";
import { findOperation } from "./conformance/shape-suite.js";
import { validateStudioJsonSchema, type StudioJsonSchema } from "./conformance/json-schema.js";

const judge = { kind: "workflow.status", params: { status: "succeeded" } } as const;
const evaluation = {
  protocol: STUDIO_RUN_EVALUATIONS_PROTOCOL, id: "evaluation-1", runId: "run-1", evaluators: [judge], score: 1, passed: true,
  judges: [{ id: "workflow.status", kind: "workflow.status", score: 1, passed: true, required: true, weight: 1, reason: "succeeded" }],
  createdAt: "2026-11-16T12:00:00.000Z"
};

describe("run evaluation protocol", () => {
  it("parses inline and registry evaluator requests using S3a semantics", () => {
    const request = { evaluators: [judge, { ref: "quality" }, { ref: "quality@2" }] };
    expect(parseStudioRunEvaluationRequest(request)).toEqual(request);
    expect(parseStudioRunEvaluationRequest({ evaluators: Array.from({ length: 20 }, (_, i) => ({ ...judge, id: `j-${i}` })) }).evaluators).toHaveLength(20);
  });

  it.each([null, [], {}, { evaluators: [] }, { evaluators: Array(21).fill(judge) },
    { evaluators: [judge, judge] }, { evaluators: [{ ref: "quality@0" }] }, { evaluators: [{ ref: "quality\n" }] },
    { evaluators: [{ ref: "quality", kind: "workflow.status" }] }, { evaluators: [{ ...judge, source: { name: "quality", version: 1 } }] },
    { evaluators: [judge], extra: true }])("refuses malformed evaluator requests", (value) => {
    expect(() => parseStudioRunEvaluationRequest(value)).toThrow();
  });

  it("requires own request fields and ignores inherited evaluator options", () => {
    Object.defineProperty(Object.prototype, "evaluators", { configurable: true, value: [judge] });
    try { expect(() => parseStudioRunEvaluationRequest({})).toThrow(); }
    finally { Reflect.deleteProperty(Object.prototype, "evaluators"); }
    Object.defineProperty(Object.prototype, "required", { configurable: true, value: "not-a-boolean" });
    try { expect(parseStudioRunEvaluationRequest({ evaluators: [judge] })).toEqual({ evaluators: [judge] }); }
    finally { Reflect.deleteProperty(Object.prototype, "required"); }
  });

  it("parses resolved provenance and newest-first lists without losing judge results", () => {
    const resolved = { ...evaluation, evaluators: [{ ...judge, id: "quality", source: { name: "quality", version: 2 } }] };
    expect(parseStudioRunEvaluation(resolved)).toEqual(resolved);
    expect(parseStudioRunEvaluationList({ protocol: STUDIO_RUN_EVALUATIONS_PROTOCOL, evaluations: [resolved, evaluation] }))
      .toEqual({ protocol: STUDIO_RUN_EVALUATIONS_PROTOCOL, evaluations: [resolved, evaluation] });
  });

  it.each([
    { ...evaluation, protocol: "wrong" }, { ...evaluation, id: "" }, { ...evaluation, runId: "" },
    { ...evaluation, score: NaN }, { ...evaluation, score: -1 }, { ...evaluation, passed: "yes" },
    { ...evaluation, createdAt: "not-a-date" }, { ...evaluation, extra: 1 }, { ...evaluation, evaluators: [{ ref: "quality" }] },
    { ...evaluation, evaluators: [{ ...judge, source: { name: "quality", version: 0 } }] },
    { ...evaluation, judges: [{ ...evaluation.judges[0], weight: -1 }] },
    { ...evaluation, judges: [{ ...evaluation.judges[0], kind: "unknown" }] },
    { ...evaluation, judges: [{ ...evaluation.judges[0], reason: null }] }
  ])("rejects malformed successful evaluation responses", (value) => {
    expect(() => parseStudioRunEvaluation(value)).toThrow();
  });

  it("requires complete list envelopes", () => {
    for (const value of [{ evaluations: [] }, { protocol: STUDIO_RUN_EVALUATIONS_PROTOCOL },
      { protocol: STUDIO_RUN_EVALUATIONS_PROTOCOL, evaluations: [null] },
      { protocol: STUDIO_RUN_EVALUATIONS_PROTOCOL, evaluations: [], extra: true }]) {
      expect(() => parseStudioRunEvaluationList(value)).toThrow();
    }
  });

  it("declares both Runs operations and schemas including the serve-mode guards", () => {
    const route = "/studio/v1/runs/run-1/evaluations";
    expect(findOperation("post", route)).toMatchObject({ operationId: "evaluateRun", tag: "Runs" });
    expect(findOperation("get", route)).toMatchObject({ operationId: "listRunEvaluations", tag: "Runs" });
    const document = studioOpenApiDocument() as StudioJsonSchema;
    expect(validateStudioJsonSchema({ $ref: "#/components/schemas/StudioRunEvaluation" }, evaluation, document)).toEqual([]);
    expect(validateStudioJsonSchema({ $ref: "#/components/schemas/StudioRunEvaluationRequest" }, { evaluators: [] }, document).length).toBeGreaterThan(0);
    for (const method of ["get", "post"]) {
      const operation = findOperation(method, route)!;
      expect(operation.responses[401]?.description).toBe("No valid token: open Studio from the link omega dev printed.");
      expect(operation.responses[403]?.description).toBe("The Host or Origin is not this local server or an allowed origin.");
    }
  });
});
