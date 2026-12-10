// The common JSON Schema keywords a wait's answerSchema uses (pydantic, LangGraph): checked as JSON Schema says, with
// format and the other annotations accepted unchecked. A keyword outside the set still fails closed.
import { describe, expect, it } from "vitest";
import * as jsonSchema from "./json-schema.js";
import { StudioSchemaError, validateStudioJsonSchema } from "./json-schema.js";

const ok = (schema: Record<string, unknown>, value: unknown) => expect(validateStudioJsonSchema(schema, value), JSON.stringify(value)).toEqual([]);
const refused = (schema: Record<string, unknown>, value: unknown) =>
  expect(validateStudioJsonSchema(schema, value).length, JSON.stringify(value)).toBeGreaterThan(0);

describe("common answer schema keywords", () => {
  it("oneOf accepts a value that matches exactly one subschema and refuses none or several", () => {
    const schema = { oneOf: [{ type: "string" }, { type: "integer" }] };
    ok(schema, "a"); ok(schema, 3);
    refused(schema, true); refused(schema, 1.5);
    const overlapping = { oneOf: [{ type: "number" }, { type: "integer" }] };
    ok(overlapping, 1.5);
    expect(validateStudioJsonSchema(overlapping, 2)).toEqual([{ path: "$", message: "matches more than one of the allowed shapes" }]);
    expect(() => validateStudioJsonSchema({ oneOf: [] }, 1)).toThrow(StudioSchemaError);
  });

  it("allOf accepts a value every subschema accepts and refuses one any subschema refuses", () => {
    const schema = { type: "number", allOf: [{ minimum: 1 }, { maximum: 5 }] };
    ok(schema, 1); ok(schema, 5);
    refused(schema, 0); refused(schema, 6);
    expect(() => validateStudioJsonSchema({ allOf: [] }, 1)).toThrow(StudioSchemaError);
  });

  it("not refuses a value its subschema accepts", () => {
    const schema = { not: { type: "string" } };
    ok(schema, 1); ok(schema, null);
    expect(validateStudioJsonSchema(schema, "a")).toEqual([{ path: "$", message: "matches a shape that is not allowed" }]);
  });

  it("exclusive bounds refuse the bound itself", () => {
    const schema = { type: "number", exclusiveMinimum: 0, exclusiveMaximum: 1 };
    ok(schema, 0.5);
    expect(validateStudioJsonSchema(schema, 0)).toEqual([{ path: "$", message: "must be more than 0" }]);
    expect(validateStudioJsonSchema(schema, 1)).toEqual([{ path: "$", message: "must be less than 1" }]);
    expect(() => validateStudioJsonSchema({ exclusiveMinimum: true }, 1)).toThrow(StudioSchemaError);
  });

  it("multipleOf checks whole and decimal steps without float error", () => {
    ok({ multipleOf: 2 }, 4); refused({ multipleOf: 2 }, 5);
    ok({ multipleOf: 0.1 }, 0.3); ok({ multipleOf: 0.01 }, 19.99); refused({ multipleOf: 0.1 }, 0.35);
    expect(validateStudioJsonSchema({ multipleOf: 2 }, 5)).toEqual([{ path: "$", message: "must be a multiple of 2" }]);
    expect(() => validateStudioJsonSchema({ multipleOf: 0 }, 1)).toThrow(StudioSchemaError);
  });

  it("minProperties and maxProperties count an object's fields", () => {
    const schema = { type: "object", minProperties: 1, maxProperties: 2 };
    ok(schema, { a: 1 }); ok(schema, { a: 1, b: 2 });
    expect(validateStudioJsonSchema(schema, {})).toEqual([{ path: "$", message: "must have at least 1 field" }]);
    expect(validateStudioJsonSchema(schema, { a: 1, b: 2, c: 3 })).toEqual([{ path: "$", message: "must have at most 2 fields" }]);
  });

  it.each([
    { keyword: "minProperties", kind: "negative", bound: -1 },
    { keyword: "minProperties", kind: "fractional", bound: 1.5 },
    { keyword: "minProperties", kind: "string", bound: "1" },
    { keyword: "maxProperties", kind: "negative", bound: -1 },
    { keyword: "maxProperties", kind: "fractional", bound: 1.5 },
    { keyword: "maxProperties", kind: "string", bound: "1" },
    { keyword: "exclusiveMinimum", kind: "boolean", bound: true },
  ])("preflight rejects $kind $keyword in a skipped anyOf branch", ({ keyword, bound }) => {
    const schema = { anyOf: [{ type: "string" }, { [keyword]: bound }] };
    expect(() => validateStudioJsonSchema(schema, "ok")).toThrow(`${keyword} has a value the validator cannot read`);
    expect(jsonSchema.uncheckedStudioJsonSchemaPart(schema)).toBe(keyword);
  });

  it("reads only own property bounds and rejects an explicit undefined bound", () => {
    ok(Object.create({ minProperties: 2 }), {});
    ok(Object.create({ maxProperties: 0 }), { answer: 1 });
    for (const keyword of ["minProperties", "maxProperties"]) {
      expect(() => validateStudioJsonSchema({ [keyword]: undefined }, {})).toThrow(StudioSchemaError);
    }
  });

  it("preflight inspects subschemas apart from the answer's shape", () => {
    const bad = { exclusiveMinimum: true };
    for (const schema of [
      { properties: { optional: bad } }, { additionalProperties: bad }, { items: bad }, { prefixItems: [bad] },
      { $defs: { Unused: bad } }, { oneOf: [{}, {}, bad] }, { allOf: [bad] }, { not: bad },
    ]) {
      expect(() => validateStudioJsonSchema(schema, {})).toThrow("exclusiveMinimum has a value the validator cannot read");
      expect(jsonSchema.uncheckedStudioJsonSchemaPart(schema)).toBe("exclusiveMinimum");
    }
  });

  it("preflight inspects skipped references resolved against a separate root", () => {
    const bad = { maxProperties: "2" };
    const root = { $defs: { Bad: bad }, components: { schemas: { Bad: bad } } };
    for (const $ref of ["#/$defs/Bad", "#/components/schemas/Bad"]) {
      const schema = { anyOf: [{}, { $ref }] };
      expect(() => validateStudioJsonSchema(schema, {}, root)).toThrow("maxProperties has a value the validator cannot read");
      expect(jsonSchema.uncheckedStudioJsonSchemaPart(schema, root)).toBe("maxProperties");
    }
  });

  it("preflight bounds wide, deep and cyclic inline schemas", () => {
    const wide = { prefixItems: Array<unknown>(160_000).fill({}) };
    let deep: Record<string, unknown> = {};
    for (let n = 0; n < 70; n++) deep = { items: deep };
    const cyclic: Record<string, unknown> = {};
    cyclic.items = cyclic;
    for (const schema of [wide, deep, cyclic]) {
      expect(() => validateStudioJsonSchema(schema, {})).toThrow(StudioSchemaError);
      expect(jsonSchema.uncheckedStudioJsonSchemaPart(schema)).toBeDefined();
    }
  });

  it("preflight accepts shared subschemas and recursive references", () => {
    let shared: Record<string, unknown> = {};
    for (let n = 0; n < 20; n++) shared = { properties: { left: shared, right: shared } };
    ok(shared, {});
    expect(jsonSchema.uncheckedStudioJsonSchemaPart(shared)).toBeUndefined();
    const recursive = { $defs: { Tree: { properties: { child: { $ref: "#/$defs/Tree" } } } },
      allOf: [{ $ref: "#/$defs/Tree" }] };
    ok(recursive, { child: { child: {} } });
    expect(jsonSchema.uncheckedStudioJsonSchemaPart(recursive)).toBeUndefined();
  });

  it("format and the other annotations are accepted and not checked", () => {
    ok({ type: "string", format: "email" }, "not an email");
    ok({ type: "string", format: "date-time", readOnly: true, writeOnly: false, deprecated: true, $comment: "x", contentMediaType: "text/plain" }, "x");
  });

  it("the keyword set is exported for the page, and a keyword outside it still fails closed", () => {
    const keywords = jsonSchema.STUDIO_JSON_SCHEMA_KEYWORDS;
    for (const keyword of ["oneOf", "allOf", "not", "exclusiveMinimum", "exclusiveMaximum", "multipleOf", "minProperties", "maxProperties", "format", "anyOf", "$ref"]) {
      expect(keywords.has(keyword), keyword).toBe(true);
    }
    expect(keywords.has("dependentSchemas")).toBe(false);
    expect(() => validateStudioJsonSchema({ dependentSchemas: {} }, {})).toThrow('unsupported JSON Schema keyword "dependentSchemas"');
  });

  it("multipleOf refuses a large value that is not a multiple", () => {
    refused({ multipleOf: 1 }, 1_000_000_000.5); refused({ multipleOf: 0.01 }, 10_000_000.005); refused({ multipleOf: 1 }, 500_000_000.5);
    ok({ multipleOf: 1 }, 1_000_000_000); ok({ multipleOf: 0.01 }, 10_000_000.01); ok({ multipleOf: 3 }, 2 ** 60);
  });

  it("a schema whose branches multiply past the work budget throws instead of running on", () => {
    const levels = 20;
    const $defs: Record<string, unknown> = { [`A${levels}`]: {} };
    for (let level = 0; level < levels; level++) $defs[`A${level}`] = { allOf: [{ $ref: `#/$defs/A${level + 1}` }, { $ref: `#/$defs/A${level + 1}` }] };
    const started = performance.now();
    expect(() => validateStudioJsonSchema({ $defs, allOf: [{ $ref: "#/$defs/A0" }] }, 1)).toThrow(StudioSchemaError);
    expect(performance.now() - started).toBeLessThan(1000);
  });

  it("inherited names are not an answer's fields or a schema's properties", () => {
    const closed = { type: "object", properties: { a: { type: "string" } }, additionalProperties: false };
    expect(validateStudioJsonSchema(closed, JSON.parse('{"constructor":1}'))).toEqual([{ path: "$.constructor", message: "is not an allowed field" }]);
    expect(validateStudioJsonSchema(closed, JSON.parse('{"__proto__":1}'))).toEqual([{ path: "$.__proto__", message: "is not an allowed field" }]);
    expect(validateStudioJsonSchema({ type: "object", required: ["toString"] }, {})).toEqual([{ path: "$", message: "is missing required field toString" }]);
  });

  it("the unchecked part of a schema is named as the validator would refuse it", () => {
    const unchecked = jsonSchema.uncheckedStudioJsonSchemaPart;
    const cases: Array<[Record<string, unknown>, string | undefined]> = [
      [{ type: "object", dependentSchemas: {} }, "dependentSchemas"],
      [{ type: "object", properties: { color: { $ref: "#/$defs/Color", default: "red" } }, $defs: { Color: { enum: ["red"] } } }, "$ref beside default"],
      [{ type: "number", exclusiveMinimum: true }, "exclusiveMinimum"],
      [{ type: "array", items: [{ type: "string" }] }, "items"],
      [{ type: "date" }, "type"],
      [{ anyOf: [] }, "anyOf"],
      [{ type: "object", properties: { a: { $ref: "#/$defs/Missing" } } }, "$ref"],
      [{ title: "Review", type: "object", $defs: { D: { enum: ["a"] } }, properties: { d: { $ref: "#/$defs/D", description: "x" },
        n: { anyOf: [{ type: "string", format: "email" }, { type: "null" }], default: null } } }, undefined]
    ];
    for (const [schema, expected] of cases) {
      expect(unchecked(schema), JSON.stringify(schema)).toBe(expected);
      const answer = { a: 1, color: "red", d: "a", n: null };
      if (expected !== undefined && expected !== "dependentSchemas") expect(() => validateStudioJsonSchema(schema, answer)).toThrow(StudioSchemaError);
    }
  });
});
