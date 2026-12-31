import { describe, expect, it } from "vitest";
import { studioOpenApiDocument } from "./conformance/openapi.js";
import { findOperation } from "./conformance/shape-suite.js";
import { validateStudioJsonSchema, type StudioJsonSchema } from "./conformance/json-schema.js";
import { parseStudioVerdict } from "./verdict.js";

const verdict = {
  verdictId: "promo_1",
  candidateRunId: "run-v1",
  baselineRunId: "run-v0",
  metric: "accuracy",
  candidateScore: 0.91,
  baselineScore: 0.82,
  bar: 0.85,
  decision: "promoted",
  reason: "Clears the bar.",
} as const;

describe("a verdict on the wire", () => {
  it("parses the comparison, with or without a metric, negative scores included", () => {
    expect(parseStudioVerdict(verdict)).toEqual(verdict);
    const { metric: _metric, ...unnamed } = verdict;
    expect(parseStudioVerdict(unnamed)).toEqual(unnamed);
    expect(
      parseStudioVerdict({ ...verdict, candidateScore: -2, decision: "rejected" }),
    ).toMatchObject({ candidateScore: -2, decision: "rejected" });
  });

  it("refuses a missing, inherited, unknown or malformed field", () => {
    const { bar: _bar, ...noBar } = verdict;
    for (const value of [
      null,
      [],
      "promo_1",
      noBar,
      Object.assign(Object.create({ bar: 0.85 }) as object, noBar),
      { ...verdict, note: "x" },
      { ...verdict, verdictId: "" },
      { ...verdict, candidateRunId: 1 },
      { ...verdict, baselineScore: Number.NaN },
      { ...verdict, candidateScore: "0.91" },
      { ...verdict, metric: "" },
      { ...verdict, decision: "promote" },
      { ...verdict, reason: "" },
    ])
      expect(() => parseStudioVerdict(value), JSON.stringify(value)).toThrow();
  });

  it("declares the read, and no write, in the OpenAPI document", () => {
    expect(findOperation("get", "/studio/v1/verdicts/promo_1")).toMatchObject({
      operationId: "getVerdict",
      tag: "Runs",
    });
    for (const method of ["post", "put", "patch", "delete"])
      expect(findOperation(method, "/studio/v1/verdicts/promo_1"), method).toBeUndefined();
    const document = studioOpenApiDocument() as StudioJsonSchema;
    const violations = (value: unknown) =>
      validateStudioJsonSchema({ $ref: "#/components/schemas/StudioVerdict" }, value, document);
    expect(violations(verdict)).toEqual([]);
    expect(violations({ ...verdict, decision: "promote" }).length).toBeGreaterThan(0);
    expect(violations({ ...verdict, note: "x" }).length).toBeGreaterThan(0);
  });
});
