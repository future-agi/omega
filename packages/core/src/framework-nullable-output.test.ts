import { describe, expect, it, vi } from "vitest";
import { agent, createOmega } from "./framework.js";
import type { JsonObject, JsonValue, ModelProvider } from "./types.js";

const nullableObject: JsonObject = {
  type: ["object", "null"],
  properties: { city: { type: "string" } },
  required: ["city"],
  additionalProperties: false
};
const nullableArray: JsonObject = {
  type: ["array", "null"],
  items: { type: "string" },
  minItems: 1
};

function lookupSchema(lookup: JsonObject): JsonObject {
  return {
    type: "object",
    properties: { lookup },
    required: ["lookup"],
    additionalProperties: false
  };
}

function appReturning(value: JsonValue) {
  const generate = vi.fn(async () => ({ content: JSON.stringify(value) }));
  const provider: ModelProvider = { id: "nullable-output-fixture", supports: ["text"], generate };
  const app = createOmega({
    providers: [provider],
    agents: [agent({ name: "Lookup", instructions: "Return JSON.", model: provider.id, tools: [], memory: false })]
  });
  return { app, generate };
}

const nullableReplies: { name: string; schema: JsonObject; value: JsonValue }[] = [
  { name: "object field", schema: lookupSchema(nullableObject), value: { lookup: null } },
  { name: "array field", schema: lookupSchema(nullableArray), value: { lookup: null } },
  { name: "root object", schema: nullableObject, value: null },
  { name: "root array", schema: nullableArray, value: null },
  {
    name: "nested object inside an array",
    schema: { type: "array", items: lookupSchema(nullableObject) },
    value: [{ lookup: null }]
  }
];

describe("J23-001 nullable runJson containers", () => {
  it.each(nullableReplies)("J23-001 accepts null for $name without repairs", async ({ schema, value }) => {
    const { app, generate } = appReturning(value);
    const result = await app.runJson("Find a city.", { output: schema, maxRepairs: 0 });
    expect(result.json).toEqual(value);
    expect(result.value).toEqual(value);
    expect(result.validation).toMatchObject({ passed: true, errors: [] });
    expect(result.repairs).toBe(0);
    expect(generate).toHaveBeenCalledTimes(1);
  });

  it("J23-001 does not spend a default repair call on a valid null lookup", async () => {
    const { app, generate } = appReturning({ lookup: null });
    const result = await app.runJson("Find a city.", { output: lookupSchema(nullableObject) });
    expect(result.value).toEqual({ lookup: null });
    expect(result.repairs).toBe(0);
    expect(generate).toHaveBeenCalledTimes(1);
  });

  it.each<{ name: string; schema: JsonObject; value: JsonValue }>([
    { name: "object", schema: nullableObject, value: { city: "Paris" } },
    { name: "array", schema: nullableArray, value: ["Paris"] }
  ])("keeps valid non-null $name output", async ({ schema, value }) => {
    const { app } = appReturning({ lookup: value });
    await expect(app.runJson("Find a city.", { output: lookupSchema(schema), maxRepairs: 0 }))
      .resolves.toMatchObject({ value: { lookup: value }, repairs: 0, validation: { passed: true, errors: [] } });
  });

  it.each<{ name: string; schema: JsonObject; value: JsonValue; error: string }>([
    { name: "required object field", schema: nullableObject, value: {}, error: "$.lookup.city is required" },
    { name: "object field type", schema: nullableObject, value: { city: 1 }, error: "$.lookup.city must be string" },
    { name: "extra object field", schema: nullableObject, value: { city: "Paris", extra: true }, error: "$.lookup.extra is not allowed" },
    { name: "array item type", schema: nullableArray, value: [1], error: "$.lookup[0] must be string" },
    { name: "array length", schema: nullableArray, value: [], error: "$.lookup must have at least 1 item(s)" },
    { name: "non-nullable object", schema: { ...nullableObject, type: "object" }, value: null, error: "$.lookup must be object, received null" },
    { name: "non-nullable array", schema: { ...nullableArray, type: "array" }, value: null, error: "$.lookup must be array, received null" },
    { name: "disallowed primitive", schema: nullableObject, value: "Paris", error: "$.lookup must be object or null, received string" },
    { name: "enum excluding null", schema: { ...nullableObject, enum: [{ city: "Paris" }] }, value: null, error: "$.lookup must be one of" }
  ])("still rejects an invalid $name", async ({ schema, value, error }) => {
    const { app, generate } = appReturning({ lookup: value });
    await expect(app.runJson("Find a city.", { output: lookupSchema(schema), maxRepairs: 0 })).rejects.toThrow(error);
    expect(generate).toHaveBeenCalledTimes(1);
  });

  it.each<{ value: JsonValue }>([{ value: { city: "Paris" } }, { value: ["Paris"] }, { value: null }])(
    "J23-001 applies only matching container keywords in an object/array/null union for $value",
    async ({ value }) => {
      const { app } = appReturning(value);
      const schema: JsonObject = {
        ...nullableObject,
        type: ["object", "array", "null"],
        items: { type: "string" }
      };
      await expect(app.runJson("Find a city.", { output: schema, maxRepairs: 0 }))
        .resolves.toMatchObject({ value, validation: { passed: true, errors: [] } });
    }
  );
});
