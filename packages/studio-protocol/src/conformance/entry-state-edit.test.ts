import { describe, expect, it } from "vitest";
import { validateStudioJsonSchema } from "./json-schema.js";
import { studioOpenApiDocument } from "./openapi.js";

const document = studioOpenApiDocument();
const entry = { $ref: "#/components/schemas/StudioEntry" };
const valid = {
  id: "graph", kind: "bridge", label: "Graph", source: { module: "./omega.studio.json#bridge", export: "graph" }, status: "ready",
  loadError: null, runnable: true, default: true, fingerprint: `sha256:${"a".repeat(64)}`
};

describe("StudioEntry bridgeStateEdit", () => {
  it("the schema accepts the field with its one value and refuses another value", () => {
    expect(validateStudioJsonSchema(entry, { ...valid, bridgeStateEdit: "native-update-only-v1" }, document)).toEqual([]);
    expect(validateStudioJsonSchema(entry, valid, document)).toEqual([]);
    for (const bad of ["other", "", null, true, 1]) {
      expect(validateStudioJsonSchema(entry, { ...valid, bridgeStateEdit: bad }, document).length, String(bad)).toBeGreaterThan(0);
    }
  });
});

describe("StudioEntry bridgeStateEditContinue", () => {
  it("the schema accepts the capability flag as true and refuses anything else", () => {
    expect(validateStudioJsonSchema(entry, { ...valid, bridgeStateEditContinue: true }, document)).toEqual([]);
    for (const bad of [false, "yes", null, 1, {}]) {
      expect(validateStudioJsonSchema(entry, { ...valid, bridgeStateEditContinue: bad }, document).length, String(bad)).toBeGreaterThan(0);
    }
  });
});
