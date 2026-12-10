// Editing dataset rows (LangSmith parity): a saved row's input and reference output can be replaced
// (`PATCH /datasets/{name}/rows/{rowId}`), and "Keep as a test" can keep a step's turn as the person edited it,
// still kept from that step. These are the request shapes and their place in the OpenAPI table.
import { describe, expect, it } from "vitest";
import { parseStudioDatasetRowRequest, parseStudioDatasetRowUpdate } from "./dataset.js";
import { StudioProtocolError } from "./errors.js";
import { STUDIO_OPERATIONS, studioOpenApiDocument } from "./conformance/openapi.js";

function refusal(parse: () => unknown): StudioProtocolError {
  try { parse(); } catch (error) { return error as StudioProtocolError; }
  throw new Error("expected a refusal");
}

describe("Editing a dataset row: the request shapes", () => {
  it("a row update replaces the input, the reference output, or both; output null clears the reference", () => {
    expect(parseStudioDatasetRowUpdate({ input: { q: 1 } })).toEqual({ input: { q: 1 } });
    expect(parseStudioDatasetRowUpdate({ output: "x" })).toEqual({ output: "x" });
    expect(parseStudioDatasetRowUpdate({ output: null })).toEqual({ output: null });
    expect(parseStudioDatasetRowUpdate({ input: null, output: [1, { a: false }] })).toEqual({ input: null, output: [1, { a: false }] });
  });

  it("a row update that changes nothing, names another field, or is not an object is a 400 naming the field", () => {
    expect(refusal(() => parseStudioDatasetRowUpdate({}))).toMatchObject({ code: "invalid_request", status: 400 });
    expect(refusal(() => parseStudioDatasetRowUpdate({ input: 1, id: "row_2" }))).toMatchObject({ status: 400, details: { field: "id" } });
    expect(refusal(() => parseStudioDatasetRowUpdate({ source: null })).details).toEqual({ field: "source" });
    for (const bad of [null, [], "x", 3]) expect(refusal(() => parseStudioDatasetRowUpdate(bad)).status).toBe(400);
  });

  it("an update's fields are its own: an inherited input is not a change", () => {
    const inherited = Object.create({ input: { q: "inherited" } }) as Record<string, unknown>;
    expect(refusal(() => parseStudioDatasetRowUpdate(inherited)).status).toBe(400);
  });

  it("a step row may carry the turn as the person edited it (edited: { input, output? }), still naming the step", () => {
    const step = { runId: "r", nodeId: "route", superstep: 1 };
    expect(parseStudioDatasetRowRequest({ step, edited: { input: { q: "changed" } } })).toEqual({ step, edited: { input: { q: "changed" } } });
    expect(parseStudioDatasetRowRequest({ step, edited: { input: 1, output: null } })).toEqual({ step, edited: { input: 1, output: null } });
    expect(refusal(() => parseStudioDatasetRowRequest({ step, edited: { output: 1 } })).details).toEqual({ field: "edited.input" });
    expect(refusal(() => parseStudioDatasetRowRequest({ step, edited: { input: 1, source: null } })).details).toEqual({ field: "source" });
    expect(refusal(() => parseStudioDatasetRowRequest({ step, edited: [1] })).details).toEqual({ field: "edited" });
    // A hand row has nothing to edit from: `edited` belongs to a step row only.
    expect(refusal(() => parseStudioDatasetRowRequest({ input: 1, edited: { input: 2 } })).status).toBe(400);
  });
});

describe("Editing a dataset row: the OpenAPI table", () => {
  it("declares PATCH /datasets/{datasetName}/rows/{rowId} (updateDatasetRow) and GET /runs/{runId}/test-row (previewDatasetRow)", () => {
    const update = STUDIO_OPERATIONS.find((operation) => operation.operationId === "updateDatasetRow");
    expect(update).toMatchObject({ method: "patch", path: "/studio/v1/datasets/{datasetName}/rows/{rowId}", requestBody: "StudioDatasetRowUpdate" });
    expect(Object.keys(update!.responses).sort()).toEqual(["200", "400", "401", "403", "404", "409"]);
    const preview = STUDIO_OPERATIONS.find((operation) => operation.operationId === "previewDatasetRow");
    expect(preview).toMatchObject({ method: "get", path: "/studio/v1/runs/{runId}/test-row" });
    const schemas = (studioOpenApiDocument() as { components: { schemas: Record<string, unknown> } }).components.schemas;
    expect(schemas).toHaveProperty("StudioDatasetRowUpdate");
    expect(schemas).toHaveProperty("StudioDatasetRowUpdated");
    expect(schemas).toHaveProperty("StudioDatasetRowPreview");
  });
});
