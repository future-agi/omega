import { describe, expect, it } from "vitest";
import { normalizeChatToolParameterSchema } from "./models.js";
import type { JsonObject } from "./types.js";

describe("normalizeChatToolParameterSchema", () => {
  it.each<[string, JsonObject]>([
    ["no properties", { type: "object" }],
    ["an empty schema", {}],
    ["properties that are null", { type: "object", properties: null }],
    ["properties that are a list", { type: "object", properties: [] }],
  ])("gives a tool with %s an empty properties object", (_name, schema) => {
    expect(normalizeChatToolParameterSchema(schema)).toEqual({ type: "object", properties: {} });
  });

  it("keeps what else the schema says", () => {
    expect(
      normalizeChatToolParameterSchema({ type: "object", additionalProperties: false }),
    ).toEqual({ type: "object", additionalProperties: false, properties: {} });
  });

  it.each<[JsonObject]>([
    [{ type: "object", properties: { path: { type: "string" } }, required: ["path"] }],
    [{ anyOf: [{ type: "object", properties: {} }] }],
    [{ $ref: "#/$defs/a", $defs: { a: { type: "object" } } }],
  ])("leaves a schema that needs nothing as it is: %j", (schema) => {
    expect(normalizeChatToolParameterSchema(schema)).toEqual(schema);
  });
});
