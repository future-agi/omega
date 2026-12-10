import { describe, expect, it } from "vitest";
import { StudioSchemaError, validateStudioJsonSchema } from "./json-schema.js";

const schema = { type: "object", properties: {
  region: { type: "string", enum: ["west", "east"], title: "Region", description: "Deployment region", default: "west" },
  replicas: { type: "integer", minimum: 1, maximum: 10 },
  weight: { type: "number", minimum: 0, maximum: 1 },
  enabled: { type: "boolean" }, label: { type: "string", minLength: 1, maxLength: 4 },
}, required: ["region", "replicas", "enabled"], additionalProperties: false };
const valid = { region: "west", replicas: 3, enabled: false };

describe("Studio wait answer schema validation", () => {
  it("accepts the MCP form's declared schema and valid answer without inserting optional values", () => {
    const answer = Object.freeze({ ...valid });
    expect(validateStudioJsonSchema(schema, answer)).toEqual([]);
    expect(answer).toEqual(valid);
  });

  it("treats default as an annotation, not a replacement for an absent required answer", () => {
    const answer = Object.freeze({ replicas: 3, enabled: false });
    expect(validateStudioJsonSchema(schema, answer)).toEqual([{ path: "$", message: "is missing required field region" }]);
    expect(answer).not.toHaveProperty("region");
    expect(validateStudioJsonSchema(schema, { ...valid, region: "east" })).toEqual([]);
    expect(validateStudioJsonSchema({ type: "object", properties: schema.properties }, {})).toEqual([]);
  });

  it.each([
    { field: "replicas", value: 11, message: "must be at most 10" },
    { field: "weight", value: 1.1, message: "must be at most 1" },
    { field: "label", value: "12345", message: "must have at most 4 characters" },
  ])("enforces $field upper bounds rather than merely allowing their keywords", ({ field, value, message }) => {
    expect(validateStudioJsonSchema(schema, { ...valid, [field]: value })).toEqual([{ path: `$.${field}`, message }]);
  });

  it("accepts both numeric boundaries and retains integer, enum and boolean checks", () => {
    expect(validateStudioJsonSchema(schema, { ...valid, replicas: 1, weight: 0 })).toEqual([]);
    expect(validateStudioJsonSchema(schema, { ...valid, replicas: 10, weight: 1 })).toEqual([]);
    for (const answer of [{ ...valid, replicas: 0 }, { ...valid, replicas: 1.5 }, { ...valid, replicas: "3" },
      { ...valid, region: "north" }, { ...valid, enabled: "false" }, { ...valid, weight: -0.1 }, { ...valid, extra: true }]) {
      expect(validateStudioJsonSchema(schema, answer).length).toBeGreaterThan(0);
    }
  });

  it("counts Unicode code points for both string bounds, matching MCP form validation", () => {
    const character = "\u{1D11E}";
    expect(validateStudioJsonSchema(schema, { ...valid, label: character.repeat(4) })).toEqual([]);
    expect(validateStudioJsonSchema(schema, { ...valid, label: character.repeat(5) })).toEqual([
      { path: "$.label", message: "must have at most 4 characters" }
    ]);
    expect(validateStudioJsonSchema({ type: "string", minLength: 2, maxLength: 2 }, character)).toEqual([
      { path: "$", message: "must have at least 2 characters" }
    ]);
    expect(validateStudioJsonSchema({ type: "string", minLength: 2, maxLength: 2 }, character.repeat(2))).toEqual([]);
  });

  it("still fails closed for unsupported constraints", () => {
    expect(() => validateStudioJsonSchema({ type: "object", dependentSchemas: {} }, {})).toThrow(StudioSchemaError);
  });
});
