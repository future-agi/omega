// Preflight refuses a malformed bound keyword (minimum, maximum, minLength, maxLength, minItems, maxItems, pattern,
// required) before any answer is checked, also in a branch the answer does not reach, and names where in the schema it is.
import { describe, expect, it } from "vitest";
import { StudioSchemaError, uncheckedStudioJsonSchemaPart, validateStudioJsonSchema } from "./json-schema.js";

/** Refused whatever the answer: at the root, and in an anyOf branch a string answer does not reach. */
function refusedSchema(keyword: string, value: unknown): void {
  const label = `${keyword}: ${JSON.stringify(value) ?? String(value)}`;
  const direct = { [keyword]: value };
  const skipped = { anyOf: [{ type: "string" }, { type: "object", [keyword]: value }] };
  for (const [schema, answer] of [[direct, "ok"], [direct, 5], [direct, {}], [direct, []], [skipped, "ok"]] as const) {
    expect(() => validateStudioJsonSchema(schema, answer), label).toThrow(StudioSchemaError);
    expect(() => validateStudioJsonSchema(schema, answer), label).toThrow(`${keyword} has a value the validator cannot read`);
  }
  expect(uncheckedStudioJsonSchemaPart(direct), label).toBe(keyword);
  expect(uncheckedStudioJsonSchemaPart(skipped), label).toBe(keyword);
}

describe("preflight of bound keywords", () => {
  it("refuses a schema whose minimum is not a finite number", () => {
    for (const keyword of ["minimum", "maximum"]) {
      for (const value of ["1", null, true, [1], { n: 1 }, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) refusedSchema(keyword, value);
    }
  });

  it("refuses a schema whose maxLength is negative or fractional", () => {
    for (const keyword of ["minLength", "maxLength"]) {
      for (const value of [-1, 1.5, "2", null, true, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53]) refusedSchema(keyword, value);
    }
  });

  it("refuses a schema whose minItems is a string", () => {
    for (const keyword of ["minItems", "maxItems"]) {
      for (const value of ["1", -1, 0.5, null, false, Number.NaN, 2 ** 53]) refusedSchema(keyword, value);
    }
  });

  it("refuses a schema whose pattern does not compile", () => {
    // "\\a" compiles without the u flag; the validator matches with it, so it is refused too.
    for (const value of ["(", "[a-", "a{2,1}", "\\a", "\\p{NotAProperty}", 1, null, true, ["a"]]) refusedSchema("pattern", value);
    expect(() => validateStudioJsonSchema({ type: "string", pattern: "(" }, "x")).not.toThrow(SyntaxError);
  });

  it("refuses a schema whose required is not a list of strings", () => {
    for (const value of [1, true, null, "name", { name: true }, [1], ["name", 2], [null]]) refusedSchema("required", value);
    expect(() => validateStudioJsonSchema({ type: "object", required: 1 }, {})).not.toThrow(TypeError);
  });

  it("names the schema path of the bad keyword", () => {
    const cases: [Record<string, unknown>, string][] = [
      [{ minimum: "0" }, "minimum has a value the validator cannot read at $.minimum"],
      [{ type: "object", properties: { age: { type: "integer", minimum: "0" } } }, "minimum has a value the validator cannot read at $.properties.age.minimum"],
      [{ type: "array", items: { type: "string", maxLength: -1 } }, "maxLength has a value the validator cannot read at $.items.maxLength"],
      [{ anyOf: [{ type: "string" }, { type: "string", pattern: "(" }] }, "pattern has a value the validator cannot read at $.anyOf[1].pattern"],
      [{ prefixItems: [{}, { minItems: "1" }] }, "minItems has a value the validator cannot read at $.prefixItems[1].minItems"],
      [{ $defs: { Item: { type: "object", required: "id" } } }, "required has a value the validator cannot read at $.$defs.Item.required"],
      [{ additionalProperties: { not: { maxItems: 1.5 } } }, "maxItems has a value the validator cannot read at $.additionalProperties.not.maxItems"],
      [{ properties: { a: { exclusiveMinimum: true } } }, "exclusiveMinimum has a value the validator cannot read at $.properties.a.exclusiveMinimum"],
      [{ properties: { a: { minProperties: -1 } } }, "minProperties has a value the validator cannot read at $.properties.a.minProperties"],
      [{ allOf: [{ properties: { a: { if: {} } } }] }, 'unsupported JSON Schema keyword "if" at $.allOf[0].properties.a.if'],
    ];
    for (const [schema, message] of cases) {
      expect(() => validateStudioJsonSchema(schema, {}), message).toThrow(message);
      expect(() => validateStudioJsonSchema(schema, {}), message).toThrow(StudioSchemaError);
    }
  });

  it("names the reference of a bad keyword in a schema reached through $ref", () => {
    const root = { components: { schemas: { Bad: { properties: { n: { minimum: "1" } } } } } };
    const schema = { anyOf: [{}, { $ref: "#/components/schemas/Bad" }] };
    expect(() => validateStudioJsonSchema(schema, {}, root)).toThrow("minimum has a value the validator cannot read at #/components/schemas/Bad.properties.n.minimum");
  });

  it("accepts every well-formed bound keyword and reports the same violations", () => {
    const schema = {
      type: "object", required: ["name", "tags"], properties: {
        name: { type: "string", minLength: 2, maxLength: 4, pattern: "^\\p{Lu}" },
        age: { type: "integer", minimum: 0, maximum: 130.5 },
        score: { type: "number", minimum: -1.5, maximum: -0.5 },
        tags: { type: "array", minItems: 1, maxItems: 2, items: { type: "string", minLength: 0, maxLength: 0 } },
        none: { required: [], pattern: "" },
      },
    };
    expect(validateStudioJsonSchema(schema, { name: "Ada", age: 36, score: -1, tags: [""] })).toEqual([]);
    expect(validateStudioJsonSchema(schema, { name: "a", age: -1, score: 0, tags: ["x", "y", "z"] })).toEqual([
      { path: "$.name", message: "must have at least 2 characters" },
      { path: "$.name", message: "must match ^\\p{Lu}" },
      { path: "$.age", message: "must be at least 0" },
      { path: "$.score", message: "must be at most -0.5" },
      { path: "$.tags", message: "must have at most 2 items" },
      { path: "$.tags[0]", message: "must have at most 0 characters" },
      { path: "$.tags[1]", message: "must have at most 0 characters" },
      { path: "$.tags[2]", message: "must have at most 0 characters" },
    ]);
    expect(validateStudioJsonSchema(schema, {})).toEqual([
      { path: "$", message: "is missing required field name" },
      { path: "$", message: "is missing required field tags" },
    ]);
    expect(uncheckedStudioJsonSchemaPart(schema)).toBeUndefined();
  });

  it("judges only bound keywords the schema holds itself", () => {
    expect(validateStudioJsonSchema({ type: "string" }, "x")).toEqual([]);
    expect(validateStudioJsonSchema({ type: "string", minLength: undefined, pattern: undefined, required: undefined }, "x")).toEqual([]);
    expect(uncheckedStudioJsonSchemaPart(Object.create({ pattern: "(", required: 1 }) as Record<string, unknown>)).toBeUndefined();
  });
});
