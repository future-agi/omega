import { describe, expect, it } from "vitest";
import { createOmega, agent, tool } from "./framework.js";
import { ToolRegistry } from "./tools.js";
import { validateAgainstSchema } from "./tool-contract.js";
import { validateStructuredValue } from "./structured-output-extraction.js";
import { scriptedModel } from "./testing/scripted-model.js";
import type { JsonObject, ToolExecutionContext } from "./types.js";

// The JSON Schema keywords multipleOf, uniqueItems, minProperties/maxProperties, propertyNames, dependentRequired,
// dependentSchemas, contains (with minContains/maxContains) and prefixItems, checked by the tool-input validator and
// by runJson's structured-output check. A malformed keyword value fails the check closed.

const messages = (value: unknown, schema: JsonObject) => validateAgainstSchema(value, schema).errors.map((e) => `${e.path || "/"} ${e.message}`);
const valid = (value: unknown, schema: JsonObject) => validateAgainstSchema(value, schema).valid;

describe("multipleOf", () => {
  it("refuses 0.35 for multipleOf 0.1", () => {
    expect(messages(0.35, { type: "number", multipleOf: 0.1 })).toEqual(["/ must be a multiple of 0.1"]);
  });
  it("takes 0.3 for multipleOf 0.1 and 12 for multipleOf 4 (float-safe)", () => {
    expect(valid(0.3, { multipleOf: 0.1 })).toBe(true);
    expect(valid(12, { multipleOf: 4 })).toBe(true);
    expect(valid(1e21, { multipleOf: 3 })).toBe(true);
  });
  it("refuses 7 for multipleOf 2 inside a property", () => {
    expect(messages({ n: 7 }, { properties: { n: { type: "integer", multipleOf: 2 } } })).toEqual(["/n must be a multiple of 2"]);
  });
});

describe("uniqueItems", () => {
  it("refuses duplicate items under uniqueItems", () => {
    expect(messages(["a", "b", "a"], { type: "array", uniqueItems: true })).toEqual(["/ must have unique items (items 0 and 2 are equal)"]);
  });
  it("compares objects by value, whatever their key order", () => {
    expect(valid([{ a: 1, b: 2 }, { b: 2, a: 1 }], { uniqueItems: true })).toBe(false);
    expect(valid([{ a: 1 }, { a: 2 }, [1], [1, 2], 1, "1", null], { uniqueItems: true })).toBe(true);
  });
  it("uniqueItems false allows duplicates", () => {
    expect(valid([1, 1], { uniqueItems: false })).toBe(true);
  });
});

describe("minProperties and maxProperties", () => {
  it("refuses an object with fewer properties than minProperties", () => {
    expect(messages({}, { type: "object", minProperties: 1 })).toEqual(["/ must have at least 1 property(ies)"]);
  });
  it("refuses an object with more properties than maxProperties", () => {
    expect(messages({ a: 1, b: 2, c: 3 }, { type: "object", maxProperties: 2 })).toEqual(["/ must have at most 2 property(ies)"]);
  });
});

describe("propertyNames", () => {
  it("refuses a property name that fails propertyNames", () => {
    expect(messages({ ok: 1, Bad: 2 }, { type: "object", propertyNames: { pattern: "^[a-z]+$" } }))
      .toEqual(["/Bad name must match the pattern ^[a-z]+$"]);
  });
  it("propertyNames false refuses every property", () => {
    expect(valid({}, { propertyNames: false })).toBe(true);
    expect(valid({ a: 1 }, { propertyNames: false })).toBe(false);
  });
});

describe("dependentRequired and dependentSchemas", () => {
  it("refuses a missing dependentRequired property", () => {
    expect(messages({ card: "4111" }, { type: "object", dependentRequired: { card: ["billingAddress"] } }))
      .toEqual(["/billingAddress is required when card is present"]);
    expect(valid({}, { dependentRequired: { card: ["billingAddress"] } })).toBe(true);
  });
  it("applies a dependentSchemas schema when its property is present", () => {
    const schema: JsonObject = { type: "object", dependentSchemas: { card: { properties: { cvv: { type: "string", minLength: 3 } }, required: ["cvv"] } } };
    expect(messages({ card: "4111" }, schema)).toEqual(["/cvv is required"]);
    expect(messages({ card: "4111", cvv: "1" }, schema)).toEqual(["/cvv must be at least 3 character(s)"]);
    expect(valid({ name: "x" }, schema)).toBe(true);
  });
});

describe("contains, minContains and maxContains", () => {
  it("refuses an array with no item matching contains", () => {
    expect(messages([1, 2], { type: "array", contains: { type: "string" } })).toEqual(["/ must contain at least 1 item(s) matching the contains schema"]);
  });
  it("counts matches against minContains and maxContains", () => {
    const schema: JsonObject = { contains: { const: "x" }, minContains: 2, maxContains: 3 };
    expect(valid(["x", "y"], schema)).toBe(false);
    expect(valid(["x", "x", "y"], schema)).toBe(true);
    expect(messages(["x", "x", "x", "x"], schema)).toEqual(["/ must contain at most 3 item(s) matching the contains schema"]);
    expect(valid([], { contains: { const: "x" }, minContains: 0 })).toBe(true);
  });
});

describe("prefixItems", () => {
  it("checks each position against its prefixItems schema", () => {
    expect(messages(["a", "b"], { type: "array", prefixItems: [{ type: "string" }, { type: "number" }] })).toEqual(["/1 must be a number"]);
  });
  it("applies items only past the prefix", () => {
    const schema: JsonObject = { prefixItems: [{ type: "string" }], items: { type: "number" } };
    expect(messages(["a", 1, 2], schema)).toEqual([]);
    expect(messages(["a", 1, "b"], schema)).toEqual(["/2 must be a number"]);
  });
});

describe("malformed keyword values fail closed", () => {
  it.each([
    ["multipleOf 0", 3, { multipleOf: 0 }],
    ["multipleOf a string", 3, { multipleOf: "2" }],
    ["uniqueItems a string", [1], { uniqueItems: "yes" }],
    ["minProperties negative", {}, { minProperties: -1 }],
    ["maxProperties fractional", {}, { maxProperties: 1.5 }],
    ["propertyNames a number", {}, { propertyNames: 3 }],
    ["dependentRequired with a non-array", {}, { dependentRequired: { a: "b" } }],
    ["dependentSchemas with a non-schema", {}, { dependentSchemas: { a: 3 } }],
    ["contains a number", [], { contains: 3 }],
    ["minContains negative", ["x"], { contains: { const: "x" }, minContains: -1 }],
    ["prefixItems an object", [], { prefixItems: { type: "string" } }]
  ] satisfies Array<[string, unknown, JsonObject]>)("refuses a value under %s", (_label, value, schema) => {
    expect(valid(value, schema)).toBe(false);
  });
});

describe("composition decides on these keywords", () => {
  it("oneOf with a multipleOf branch decides", () => {
    const schema: JsonObject = { oneOf: [{ type: "number", multipleOf: 2 }, { type: "number", multipleOf: 3 }] };
    expect(messages(6, schema)).toEqual(["/ must match exactly one of the oneOf schemas (matched 2)"]);
    expect(messages(4, schema)).toEqual([]);
    expect(messages(5, schema)).toEqual(["/ must match exactly one of the oneOf schemas (matched 0)"]);
  });
  it("not with a uniqueItems schema decides", () => {
    expect(messages([1, 2], { not: { uniqueItems: true } })).toEqual(["/ must not match the not schema"]);
  });
  it("a branch holding an unchecked keyword inside contains is not a definite match", () => {
    const schema: JsonObject = { oneOf: [{ type: "array", contains: { unevaluatedProperties: false } }, { type: "array" }] };
    expect(messages([{}], schema)).toEqual([]);
  });
});

describe("schemas without these keywords validate identically", () => {
  const schema: JsonObject = {
    type: "object",
    properties: { name: { type: "string", minLength: 1 }, tags: { type: "array", items: { type: "string" }, maxItems: 2 }, n: { type: "number", minimum: 0 } },
    required: ["name"],
    additionalProperties: false
  };
  it.each([
    [{ name: "a", tags: ["x", "x"], n: 0.35 }, []],
    [{ name: "", tags: ["x", "y", "z"], n: -1, extra: true }, ["/name must be at least 1 character(s)", "/tags must have at most 2 item(s)", "/n must be >= 0", "/extra is not an allowed property"]],
    [{}, ["/name is required"]]
  ] satisfies Array<[unknown, string[]]>)("%j", (value, expected) => {
    expect(messages(value, schema)).toEqual(expected);
  });
});

describe("the paths that use the validator", () => {
  it("a tool call that repeats an item under uniqueItems is refused with a repairable error", async () => {
    let calls = 0;
    const registry = new ToolRegistry({ validateInput: true }).register(tool({
      name: "tag",
      description: "Tag a ticket.",
      inputSchema: { type: "object", properties: { tags: { type: "array", items: { type: "string" }, uniqueItems: true } }, required: ["tags"] },
      execute: () => { calls += 1; return { tagged: true }; }
    }));
    const ctx = {} as ToolExecutionContext;
    const refused = await registry.execute("tag", { tags: ["a", "a"], callId: "c1" } as never, ctx);
    expect(refused.ok).toBe(false);
    expect(refused.error).toContain("tags must have unique items");
    expect(calls).toBe(0);
    expect(await registry.execute("tag", { tags: ["a", "b"], callId: "c2" } as never, ctx)).toMatchObject({ ok: true });
  });

  it("runJson's structured-output check reports these keywords", () => {
    const schema: JsonObject = { type: "object", properties: { step: { type: "number", multipleOf: 5 }, ids: { type: "array", uniqueItems: true } }, minProperties: 2 };
    expect(validateStructuredValue({ step: 7, ids: [1, 1] }, schema).errors).toEqual([
      "$.step must be a multiple of 5",
      "$.ids must have unique items (items 0 and 1 are equal)"
    ]);
    expect(validateStructuredValue({ step: 10 }, schema).errors).toEqual(["$ must have at least 2 property(ies)"]);
    expect(validateStructuredValue({ pair: ["a", 1] }, { properties: { pair: { prefixItems: [{ type: "string" }], items: { type: "number" } } } }).passed).toBe(true);
  });

  it("runJson repair sees a uniqueItems violation", async () => {
    const model = scriptedModel({ turns: ['{"ids":[1,1]}', '{"ids":[1,2]}'] });
    const app = createOmega({ providers: [model], agents: [agent({ name: "Lister", instructions: "Return JSON.", model: model.id })] });
    const result = await app.runJson("ids?", { output: { type: "object", properties: { ids: { type: "array", uniqueItems: true } }, required: ["ids"] } });
    expect(result.value).toEqual({ ids: [1, 2] });
    expect(result.repairs).toBe(1);
    expect(JSON.stringify(model.requests[1]!.messages.at(-1)!.content)).toContain("unique items");
  });
});

describe("uniqueItems on values JSON has no form for", () => {
  it("a Date, a Map or a class instance is not reported as a duplicate", () => {
    const shared = new Date(1);
    expect(valid([new Date(1), new Date(2)], { uniqueItems: true })).toBe(true);
    expect(valid([new Map(), new Map()], { uniqueItems: true })).toBe(true);
    expect(valid([shared, shared], { uniqueItems: true })).toBe(true);
  });
  it("an item nested too deep to compare is passed, not an exception", () => {
    let deep: unknown = 1;
    for (let level = 0; level < 200_000; level += 1) deep = [deep];
    expect(() => validateAgainstSchema([deep, deep], { uniqueItems: true })).not.toThrow();
  });
});

describe("uniqueItems on cyclic items", () => {
  it("two different cyclic items are not duplicates", () => {
    const first: unknown[] = []; first.push(first);
    const second: unknown[] = [1]; second.push(second);
    expect(valid([first, second], { uniqueItems: true })).toBe(true);
  });
});
