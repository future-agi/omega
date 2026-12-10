import { describe, expect, it } from "vitest";
import { createOmega, agent, tool } from "./framework.js";
import { ToolRegistry } from "./tools.js";
import { validateAgainstSchema } from "./tool-contract.js";
import type { JsonObject, ModelProvider, ModelRequest, ModelResponse, ToolExecutionContext } from "./types.js";

// A combinator branch the validator cannot fully check (a `$ref`, `not`, `if`/`then`, an unknown
// format, ...) may or may not match. Such a branch never counts toward oneOf's "more than one
// matched", so a schema the validator only partly understands is never refused for a value that
// is valid. Pydantic and FastMCP emit exactly this shape for a discriminated union, and MCP tools
// register the server's inputSchema with its $refs unresolved.

const pydanticPet: JsonObject = {
  type: "object",
  properties: {
    pet: {
      oneOf: [{ $ref: "#/$defs/Cat" }, { $ref: "#/$defs/Dog" }],
      discriminator: { propertyName: "kind", mapping: { cat: "#/$defs/Cat", dog: "#/$defs/Dog" } }
    }
  },
  required: ["pet"],
  $defs: {
    Cat: { type: "object", properties: { kind: { const: "cat" } }, required: ["kind"] },
    Dog: { type: "object", properties: { kind: { const: "dog" } }, required: ["kind"] }
  }
};

const messages = (value: unknown, schema: JsonObject) => validateAgainstSchema(value, schema).errors.map((e) => `${e.path || "/"} ${e.message}`);

describe("oneOf with branches the validator cannot fully check", () => {
  it("accepts a Pydantic discriminated union whose branches are $refs", () => {
    expect(messages({ pet: { kind: "cat" } }, pydanticPet)).toEqual([]);
    expect(messages({ pet: { kind: "dog" } }, pydanticPet)).toEqual([]);
    expect(messages({}, pydanticPet)).toEqual(["/pet is required"]);
  });

  it("does not count a $ref branch as a second match beside a checked one", () => {
    const schema: JsonObject = { oneOf: [{ $ref: "#/$defs/Id" }, { type: "string" }], $defs: { Id: { type: "integer" } } };
    expect(messages("x", schema)).toEqual([]);
    expect(messages(5, schema)).toEqual([]);
  });

  // Keywords outside the validator's checked subset keep a oneOf branch uncertain.
  const unchecked: Array<[string, JsonObject]> = [
    ["$ref", { $ref: "#/$defs/X" }],
    ["$dynamicRef", { $dynamicRef: "#node" }],
    ["unevaluatedProperties", { unevaluatedProperties: false }],
    ["an unknown format", { properties: { id: { type: "string", format: "x-custom-id" } } }],
    ["a pattern that does not compile", { properties: { id: { type: "string", pattern: "([" } } }],
    ["a nested unchecked keyword", { properties: { nested: { unevaluatedProperties: false } } }],
    ["an unknown type name", { properties: { id: { type: "decimal" } } }],
    ["a false sub-schema", { properties: { id: false } }]
  ];
  it.each(unchecked)("a branch with %s is not a definite match", (_label, extra) => {
    // Both branches pass every keyword the validator checks; only one carries `extra`.
    const schema: JsonObject = { oneOf: [{ type: "object", ...extra }, { type: "object" }] };
    expect(messages({}, schema)).toEqual([]);
  });

  // Keywords enforced by the validator (including propertyNames, dependentRequired, dependentSchemas,
  // minProperties and multipleOf) produce definite oneOf matches when both branches accept the value.
  const definite: Array<[string, JsonObject, unknown]> = [
    ["if/then/else", { if: { required: ["a"] }, then: { required: ["b"] }, else: { required: ["c"] } }, { c: 1 }],
    ["patternProperties", { patternProperties: { "^x-": { type: "string" } } }, {}],
    ["additionalProperties as a schema", { additionalProperties: { type: "string" } }, {}],
    ["propertyNames", { propertyNames: { pattern: "^[a-z]+$" } }, {}],
    ["dependentRequired", { dependentRequired: { a: ["b"] } }, {}],
    ["dependentSchemas", { dependentSchemas: { a: { required: ["b"] } } }, {}],
    ["minProperties", { minProperties: 1 }, { a: 1 }],
    ["nested multipleOf", { properties: { nested: { multipleOf: 2 } } }, {}]
  ];
  it.each(definite)("a branch with %s is a definite match", (_label, extra, value) => {
    const schema: JsonObject = { oneOf: [{ type: "object", ...extra }, { type: "object" }] };
    expect(messages(value, schema)).toEqual(["/ must match exactly one of the oneOf schemas (matched 2)"]);
  });

  it("annotations do not make a branch uncertain", () => {
    const annotated: JsonObject = { type: "object", title: "A", description: "d", default: {}, examples: [{}], "x-vendor": 1, $comment: "c" };
    expect(messages({}, { oneOf: [annotated, { type: "object" }] })).toEqual(["/ must match exactly one of the oneOf schemas (matched 2)"]);
  });

  it("still refuses a value no branch can match, and two fully checked matches", () => {
    const schema: JsonObject = { oneOf: [{ type: "integer" }, { type: "string", $ref: "#/$defs/S" }] };
    expect(messages(true, schema)).toEqual(["/ must match exactly one of the oneOf schemas (matched 0)"]);
    const overlapping: JsonObject = { oneOf: [{ type: "string" }, { type: "string", maxLength: 10 }, { $ref: "#/$defs/S" }] };
    expect(messages("abc", overlapping)).toEqual(["/ must match exactly one of the oneOf schemas (matched at least 2)"]);
  });

  it("additionalProperties: false allows the keys patternProperties names", () => {
    const schema: JsonObject = {
      type: "object",
      properties: { name: { type: "string" } },
      patternProperties: { "^x-": {} },
      additionalProperties: false
    };
    expect(messages({ name: "a", "x-trace": 1 }, schema)).toEqual([]);
    expect(messages({ name: "a", other: 1 }, schema)).toEqual(["/other is not an allowed property"]);
    expect(messages({ other: 1 }, { ...schema, patternProperties: { "([": {} } })).toEqual([]);
    const union: JsonObject = { oneOf: [schema, { type: "string" }] };
    expect(messages({ "x-trace": 1 }, union)).toEqual([]);
  });
});

describe("the paths that use the validator", () => {
  it("a tool with a $ref discriminated union runs (tool input validation is on by default in runtimes)", async () => {
    let received: unknown;
    const registry = new ToolRegistry({ validateInput: true }).register(tool({
      name: "adopt",
      description: "Adopt a pet.",
      inputSchema: pydanticPet,
      execute: (input) => { received = input.pet; return { adopted: true }; }
    }));
    const ctx = {} as ToolExecutionContext;
    const result = await registry.execute("adopt", { pet: { kind: "cat" }, callId: "c1" } as never, ctx);
    expect(result).toMatchObject({ ok: true, content: { adopted: true } });
    expect(received).toEqual({ kind: "cat" });
    const missing = await registry.execute("adopt", { callId: "c2" } as never, ctx);
    expect(missing.ok).toBe(false);
    expect(missing.error).toContain("pet is required");
  });

  it("runJson accepts structured output whose schema is a $ref discriminated union", async () => {
    const provider: ModelProvider = {
      id: "pet-json",
      supports: ["text"],
      generate: async (_request: ModelRequest): Promise<ModelResponse> => ({ content: JSON.stringify({ pet: { kind: "dog" } }) })
    };
    const app = createOmega({
      providers: [provider],
      agents: [agent({ name: "Pet Reporter", instructions: "Return JSON.", model: "pet-json" })]
    });
    const result = await app.runJson("Which pet?", { output: pydanticPet });
    expect(result.validation).toMatchObject({ passed: true, errors: [] });
    expect(result.value).toEqual({ pet: { kind: "dog" } });
  });
});
