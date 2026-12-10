// An evaluator that scores against each dataset row's reference output declares it (`usesReference: true`); only the
// judges whose expected value is text can take it (output.exact, output.contains), and then the text comes from the
// row, never from params as well. A run evaluation has no row, so it cannot take one. Results and compare rows carry
// the outputs and the reference as optional fields, in the OpenAPI document too.
import { describe, expect, it } from "vitest";
import {
  parseStudioExperimentCreate, parseStudioExperimentEvaluators, studioEvaluatorUsesReference, studioReferenceText,
  STUDIO_EXPERIMENT_OUTPUT_MAX_BYTES, type StudioExperimentEvaluator, type StudioExperimentResult
} from "./experiment.js";
import type { StudioCompareRow } from "./experiment-compare.js";
import { parseStudioEvaluatorCreateRequest } from "./evaluator-registry.js";
import { StudioProtocolError } from "./errors.js";
import { studioOpenApiDocument } from "./conformance/openapi.js";

const request = (evaluators: unknown) => parseStudioExperimentCreate({ dataset: "cases", entry: "router", evaluators });
function invalid(run: () => unknown, path: string): void {
  let caught: unknown;
  try { run(); } catch (error) { caught = error; }
  expect(caught).toBeInstanceOf(StudioProtocolError);
  expect(caught).toMatchObject({ code: "invalid_experiment", status: 422, details: { path } });
}

describe("evaluators that score against a row's reference output", () => {
  it.each(["output.exact", "output.contains"])("accepts usesReference on %s with no expected text of its own", (kind) => {
    const evaluator = { kind, usesReference: true } as StudioExperimentEvaluator;
    expect(request([evaluator]).evaluators).toEqual([evaluator]);
    expect(studioEvaluatorUsesReference(evaluator)).toBe(true);
    expect(parseStudioExperimentEvaluators([{ ...evaluator, id: "matches" }], "resolved")).toEqual([{ ...evaluator, id: "matches" }]);
  });

  it("an evaluator that does not declare it is unchanged and does not use the reference", () => {
    const plain: StudioExperimentEvaluator = { kind: "output.contains", params: { text: "fast" } };
    expect(request([plain]).evaluators).toEqual([plain]);
    expect(studioEvaluatorUsesReference(plain)).toBe(false);
    expect(studioEvaluatorUsesReference({ kind: "output.exact", usesReference: false, params: { text: "x" } })).toBe(false);
  });

  it.each(["workflow.status", "output.regex", "workflow.node.completed"])("refuses usesReference on %s", (kind) => {
    invalid(() => request([{ kind, usesReference: true }]), "$.evaluators[0].usesReference");
  });

  it.each(["yes", 1, null, {}])("refuses a usesReference that is not true or false (%j)", (value) => {
    invalid(() => request([{ kind: "output.exact", usesReference: value }]), "$.evaluators[0].usesReference");
  });

  it.each([["output.exact", "text"], ["output.contains", "text"], ["output.contains", "all"], ["output.contains", "any"]])(
    "refuses %s with usesReference and its own params.%s", (kind, key) => {
      invalid(() => request([{ kind, usesReference: true, params: { [key]: "fast" } }]), `$.evaluators[0].params.${key}`);
    }
  );

  it("a registry judge may declare it, with the same rules", () => {
    expect(parseStudioEvaluatorCreateRequest({ name: "matches-reference", judge: { kind: "output.exact", usesReference: true } }).judge)
      .toEqual({ kind: "output.exact", usesReference: true });
    let caught: unknown;
    try { parseStudioEvaluatorCreateRequest({ name: "bad", judge: { kind: "workflow.status", usesReference: true } }); } catch (error) { caught = error; }
    expect(caught).toBeDefined();
  });

  it("the reference reads as text the way core reads a run's output: a string as it is, text parts joined, anything else as JSON", () => {
    expect(studioReferenceText("Order A-1001 is on its way.")).toBe("Order A-1001 is on its way.");
    expect(studioReferenceText({ route: "fast" })).toBe('{"route":"fast"}');
    expect(studioReferenceText([{ type: "text", text: "one" }, { type: "text", text: "two" }, 3])).toBe("one\ntwo\n3");
    expect(studioReferenceText(42)).toBe("42");
    expect(STUDIO_EXPERIMENT_OUTPUT_MAX_BYTES).toBe(65_536);
  });

  it("the new result and compare fields are optional in the types", () => {
    const plain: StudioExperimentResult = {
      index: 0, rowId: "row_0", status: "scored", runId: "run_0", runStatus: "succeeded", score: 1, passed: true, judges: [], error: null
    };
    const full: StudioExperimentResult = { ...plain, output: "a", reference: "a" };
    const unscored: StudioExperimentResult = { ...plain, status: "failed", score: null, passed: null, notScored: "no_reference", output: "a" };
    const row: StudioCompareRow = {
      rowId: "row_0", baseline: { runId: "run_0", passed: true, score: 1, output: "a" }, candidate: { runId: "run_1", passed: false, score: 0 },
      direction: "regressed", reference: "a"
    };
    expect([plain, full, unscored, row]).toHaveLength(4);
  });

  it("the OpenAPI document describes the new fields as optional", () => {
    const schemas = (studioOpenApiDocument() as { components: { schemas: Record<string, { properties: Record<string, unknown>; required: string[] }> } }).components.schemas;
    expect(schemas.StudioExperimentEvaluator!.properties).toHaveProperty("usesReference", { type: "boolean" });
    expect(schemas.StudioExperimentEvaluator!.required).not.toContain("usesReference");
    expect(schemas.StudioExperimentResolvedEvaluator!.properties).toHaveProperty("usesReference");
    for (const key of ["output", "reference", "notScored"]) {
      expect(schemas.StudioExperimentResult!.properties, key).toHaveProperty(key);
      expect(schemas.StudioExperimentResult!.required).not.toContain(key);
    }
    expect(schemas.StudioExperimentResult!.properties.notScored).toEqual({ enum: ["no_reference"] });
    expect(schemas.StudioCompareRowSide!.properties).toHaveProperty("output");
    expect(schemas.StudioCompareRowSide!.required).not.toContain("output");
    expect(schemas.StudioCompareRow!.properties).toHaveProperty("reference");
    expect(schemas.StudioCompareRow!.required).not.toContain("reference");
  });
});
