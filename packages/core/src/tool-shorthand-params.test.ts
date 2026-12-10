// The input shorthand's parameter wrapper: `{ $params: { ... } }` names every key inside as a parameter, so a tool can
// take an argument called `type`, `properties` or `items`. Every other shorthand keeps its exact schema.
import { describe, expect, it } from "vitest";
import { jsonSchema, structuredOutput, tool } from "./framework.js";
import type { JsonObject } from "./types.js";

const closed = (properties: JsonObject): JsonObject => ({
  type: "object",
  properties,
  required: Object.keys(properties),
  additionalProperties: false
});
const noop = () => ({ ok: true });

describe("input shorthand parameter wrapper", () => {
  it("the shorthand names a parameter type, properties or items through the parameter wrapper", () => {
    const cart = tool({
      name: "add_to_cart",
      description: "Add items to a cart.",
      inputSchema: { $params: { cartId: "string", items: ["string"], type: "string", properties: { color: "string" } } },
      execute: noop
    });
    expect(cart.inputSchema).toEqual(closed({
      cartId: { type: "string" },
      items: { type: "array", items: { type: "string" } },
      type: { type: "string" },
      properties: closed({ color: { type: "string" } })
    }));
    // Nested, inside an array item, and through jsonSchema / structuredOutput alike.
    expect(jsonSchema({ order: { $params: { items: "integer" } } })).toEqual(closed({ order: closed({ items: { type: "integer" } }) }));
    expect(jsonSchema([{ $params: { enum: "string" } }])).toEqual({ type: "array", items: closed({ enum: { type: "string" } }) });
    expect(structuredOutput({ $params: { const: "boolean" } }).schema).toEqual(closed({ const: { type: "boolean" } }));
    // A parameter literally named $params goes inside the wrapper; an empty wrapper is an object with no parameters.
    expect(jsonSchema({ $params: { $params: "string" } })).toEqual(closed({ $params: { type: "string" } }));
    expect(jsonSchema({ $params: {} })).toEqual({ type: "object", properties: {}, required: [], additionalProperties: false });
  });

  it.each<[string, Parameters<typeof jsonSchema>[0], string]>([
    ["a type name", "string", '{"type":"string"}'],
    ["a one-item array", ["integer"], '{"type":"array","items":{"type":"integer"}}'],
    ["a flat map", { title: "string", urgent: "boolean" },
      '{"type":"object","properties":{"title":{"type":"string"},"urgent":{"type":"boolean"}},"required":["title","urgent"],"additionalProperties":false}'],
    ["a nested map", { address: { city: "string" } },
      '{"type":"object","properties":{"address":{"type":"object","properties":{"city":{"type":"string"}},"required":["city"],"additionalProperties":false}},"required":["address"],"additionalProperties":false}'],
    ["a map with a full schema value", { speed: { type: "string", enum: ["a", "b"] } },
      '{"type":"object","properties":{"speed":{"enum":["a","b"],"type":"string"}},"required":["speed"],"additionalProperties":false}'],
    ["a map with a keyword key (still read as a schema)", { cartId: "string", items: ["string"] }, '{"cartId":"string","items":["string"]}'],
    ["a full JSON Schema", { type: "object", properties: { a: { type: "number" } }, required: ["a"] },
      '{"properties":{"a":{"type":"number"}},"required":["a"],"type":"object"}'],
    ["a map with $params beside another key", { $params: { a: "string" }, other: "number" },
      '{"type":"object","properties":{"$params":{"type":"object","properties":{"a":{"type":"string"}},"required":["a"],"additionalProperties":false},"other":{"type":"number"}},"required":["$params","other"],"additionalProperties":false}'],
    ["an empty map", {}, '{"type":"object","properties":{},"required":[],"additionalProperties":false}']
  ])("existing shorthand inputs produce the same schema as before: %s", (_name, input, expected) => {
    expect(JSON.stringify(jsonSchema(input))).toBe(expected);
  });

  it.each<[string, JsonObject]>([
    ["a type name", { $params: "string" }],
    ["an array", { $params: ["string"] }],
    ["null", { $params: null }],
    ["a number", { $params: 3 }]
  ])("a wrapper key that is not a plain object is refused with the existing error type: %s", (_name, input) => {
    expect(() => jsonSchema(input)).toThrow(Error);
    expect(() => jsonSchema(input)).toThrow("Structured-output schema shorthand must be a JSON schema, scalar type, object map, or one-item array.");
    expect(() => tool({ name: "t", description: "d", inputSchema: input, execute: noop })).toThrow(Error);
  });
});
