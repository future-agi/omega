import { describe, expect, it } from "vitest";
import { simulatedInterrupt } from "../testing/project-states.js";
import { validateStudioJsonSchema } from "./json-schema.js";
import { studioOpenApiDocument } from "./openapi.js";

// A wait lifted from an embedded child names its child step; every other interrupt omits both fields.
const document = studioOpenApiDocument();
const schema = { $ref: "#/components/schemas/StudioInterrupt" };
const wait = simulatedInterrupt({ id: "review-reply", runId: "run_1", kind: "wait" }, "pending");
describe("StudioInterrupt child step fields", () => {
  it.each([{}, { childNodeId: "review:items:quantity", childLabel: "Quantity" }, { childNodeId: "m:ask", childLabel: null }])(
    "accepts %j", (child) => {
      expect(validateStudioJsonSchema(schema, { ...wait, ...child }, document)).toEqual([]);
    });
  it.each([{ childNodeId: "" }, { childNodeId: null }, { childLabel: 1 }])("rejects %j", (child) => {
    expect(validateStudioJsonSchema(schema, { ...wait, ...child }, document).length).toBeGreaterThan(0);
  });
});
