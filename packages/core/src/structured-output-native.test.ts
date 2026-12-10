import { describe, expect, it } from "vitest";
import {
  anthropicModelSupportsNativeJson,
  anthropicOutputFormat,
  modelResponseFormatForAgent,
  openAiJsonSchemaFormat,
  openAiModelSupportsJsonSchema
} from "./structured-output-native.js";
import { agent, jsonArrayOutput, jsonObjectOutput } from "./framework.js";
import type { JsonObject, ModelResponseFormat } from "./types.js";

const ticket = jsonObjectOutput({
  category: { type: "string", enum: ["billing", "bug", "other"] },
  priority: { type: "integer", minimum: 1, maximum: 3 },
  summary: { type: "string", maxLength: 80 }
}, { description: "One triaged ticket." });

function format(schema: JsonObject): ModelResponseFormat {
  return { type: "json_schema", name: "output", schema };
}

describe("modelResponseFormatForAgent", () => {
  it("reads the output schema agent() records, named after the agent id", () => {
    const spec = agent({ id: "ticket.triage v2", name: "Ticket triage", instructions: "Classify.", output: ticket }).spec;
    expect(modelResponseFormatForAgent(spec)).toEqual({
      type: "json_schema",
      name: "ticket_triage_v2",
      schema: ticket.schema,
      description: "One triaged ticket."
    });
  });

  it("is undefined for an agent with no output schema", () => {
    expect(modelResponseFormatForAgent(agent({ name: "Plain", instructions: "Talk." }).spec)).toBeUndefined();
    expect(modelResponseFormatForAgent(agent({ name: "Parse only", instructions: "x", output: { parse: (value) => value } }).spec)).toBeUndefined();
  });
});

describe("openAiJsonSchemaFormat", () => {
  it("sends a closed, all-required schema strict, without the keywords strict mode refuses", () => {
    expect(openAiJsonSchemaFormat(format(ticket.schema!))).toEqual({
      name: "output",
      strict: true,
      schema: {
        type: "object",
        properties: {
          category: { type: "string", enum: ["billing", "bug", "other"] },
          priority: { type: "integer", minimum: 1, maximum: 3 },
          summary: { type: "string" }
        },
        required: ["category", "priority", "summary"],
        additionalProperties: false
      }
    });
  });

  it("drops formats strict mode does not know, and $schema", () => {
    const wire = openAiJsonSchemaFormat(format({
      $schema: "https://json-schema.org/draft/2020-12/schema",
      type: "object",
      properties: { site: { type: "string", format: "uri" }, at: { type: "string", format: "date-time" } },
      required: ["site", "at"],
      additionalProperties: false
    }));
    expect(wire?.strict).toBe(true);
    expect(wire?.schema).toEqual({
      type: "object",
      properties: { site: { type: "string" }, at: { type: "string", format: "date-time" } },
      required: ["site", "at"],
      additionalProperties: false
    });
  });

  it("sends an open or partly optional schema as it is, not strict", () => {
    const optional = jsonObjectOutput({ vendor: "string", note: "string" }, { required: ["vendor"] }).schema!;
    expect(openAiJsonSchemaFormat(format(optional))).toEqual({ name: "output", strict: false, schema: optional });
    const open = jsonObjectOutput({ vendor: "string" }, { additionalProperties: true }).schema!;
    expect(openAiJsonSchemaFormat(format(open))?.strict).toBe(false);
    const oneOf: JsonObject = {
      type: "object",
      properties: { amount: { oneOf: [{ type: "integer" }, { type: "string" }] } },
      required: ["amount"],
      additionalProperties: false
    };
    expect(openAiJsonSchemaFormat(format(oneOf))).toEqual({ name: "output", strict: false, schema: oneOf });
  });

  it("sends nothing for a schema whose root is not an object", () => {
    expect(openAiJsonSchemaFormat(format(jsonArrayOutput("string").schema!))).toBeUndefined();
  });

  it("keeps the description", () => {
    expect(openAiJsonSchemaFormat({ ...format(ticket.schema!), description: "One ticket." })?.description).toBe("One ticket.");
  });
});

describe("anthropicOutputFormat", () => {
  it("sends a closed schema without numeric, string and array bounds", () => {
    const schema: JsonObject = {
      type: "object",
      properties: {
        sku: { type: "string", pattern: "^SKU-[0-9]+$", minLength: 5 },
        quantity: { type: "integer", minimum: 1 },
        tags: { type: "array", items: { type: "string" }, minItems: 2, maxItems: 4 },
        lines: { type: "array", items: { $ref: "#/$defs/line" }, minItems: 1 },
        note: { anyOf: [{ type: "string" }, { type: "null" }] }
      },
      required: ["sku", "quantity"],
      additionalProperties: false,
      $defs: { line: { type: "object", properties: { id: { type: "string", format: "uuid" } }, additionalProperties: false } }
    };
    expect(anthropicOutputFormat(format(schema))).toEqual({
      type: "json_schema",
      schema: {
        type: "object",
        properties: {
          sku: { type: "string" },
          quantity: { type: "integer" },
          tags: { type: "array", items: { type: "string" } },
          lines: { type: "array", items: { $ref: "#/$defs/line" }, minItems: 1 },
          note: { anyOf: [{ type: "string" }, { type: "null" }] }
        },
        required: ["sku", "quantity"],
        additionalProperties: false,
        $defs: { line: { type: "object", properties: { id: { type: "string", format: "uuid" } }, additionalProperties: false } }
      }
    });
  });

  it("sends nothing when an object is open, a keyword cannot be expressed, a $ref recurses or the root is not an object", () => {
    const open = jsonObjectOutput({ vendor: "string" }, { additionalProperties: true }).schema!;
    expect(anthropicOutputFormat(format(open))).toBeUndefined();
    expect(anthropicOutputFormat(format({ type: "object", properties: { a: { type: "object" } }, additionalProperties: false }))).toBeUndefined();
    expect(anthropicOutputFormat(format({
      type: "object",
      properties: { amount: { oneOf: [{ type: "integer" }, { type: "string" }] } },
      additionalProperties: false
    }))).toBeUndefined();
    expect(anthropicOutputFormat(format({
      type: "object",
      properties: { root: { $ref: "#/$defs/node" } },
      additionalProperties: false,
      $defs: { node: { type: "object", properties: { children: { type: "array", items: { $ref: "#/$defs/node" } } }, additionalProperties: false } }
    }))).toBeUndefined();
    expect(anthropicOutputFormat(format(jsonArrayOutput("string").schema!))).toBeUndefined();
  });
});

describe("anthropicModelSupportsNativeJson", () => {
  it("is on for current Claude models and off for Claude 3, the 4.0 models and other vendors' models", () => {
    for (const model of ["claude-sonnet-4-6", "claude-opus-4-8", "claude-haiku-4-5", "claude-sonnet-4-5-20250929", "claude-opus-4-5", "claude-opus-5"]) {
      expect(anthropicModelSupportsNativeJson(model), model).toBe(true);
    }
    for (const model of [
      "claude-3-5-sonnet-latest", "claude-3-7-sonnet-20250219", "claude-sonnet-4-20250514", "claude-opus-4-0", "claude-sonnet-4",
      "claude-opus-4-1", "claude-opus-4-1-20250805", "anthropic.claude-opus-4-1-20250805-v1:0", "kimi-k2", "MiniMax-M2"
    ]) {
      expect(anthropicModelSupportsNativeJson(model), model).toBe(false);
    }
  });
});

describe("openAiModelSupportsJsonSchema", () => {
  it("is off for the models OpenAI documents as JSON mode only, and on for the rest", () => {
    for (const model of [
      "gpt-3.5-turbo", "gpt-3.5-turbo-0125", "gpt-4", "gpt-4-0613", "gpt-4-32k", "gpt-4-turbo", "gpt-4-turbo-2024-04-09",
      "gpt-4-1106-preview", "gpt-4-vision-preview", "gpt-4o-2024-05-13", "chatgpt-4o-latest", "o1-preview", "o1-mini",
      "o1-mini-2024-09-12", "openai/gpt-4-turbo", "ft:gpt-3.5-turbo-0125:acme::abc123"
    ]) {
      expect(openAiModelSupportsJsonSchema(model), model).toBe(false);
    }
    for (const model of [
      "gpt-4o", "gpt-4o-mini", "gpt-4o-2024-08-06", "gpt-4o-mini-2024-07-18", "gpt-4.1", "gpt-4.1-mini", "gpt-4.5-preview",
      "gpt-5", "gpt-5-mini", "o1", "o1-2024-12-17", "o3-mini", "o4-mini", "ft:gpt-4o-mini-2024-07-18:acme::abc123"
    ]) {
      expect(openAiModelSupportsJsonSchema(model), model).toBe(true);
    }
  });
});

describe("anthropicOutputFormat stays inside Anthropic's documented schema limits", () => {
  function objectOf(count: number, property: (index: number) => JsonObject, required: boolean): JsonObject {
    const properties = Object.fromEntries(Array.from({ length: count }, (_, index) => [`p${index}`, property(index)]));
    return { type: "object", properties, ...(required ? { required: Object.keys(properties) } : {}), additionalProperties: false };
  }

  it("sends at most 24 optional properties, counted across the whole schema", () => {
    expect(anthropicOutputFormat(format(objectOf(24, () => ({ type: "string" }), false)))).toBeDefined();
    expect(anthropicOutputFormat(format(objectOf(25, () => ({ type: "string" }), false)))).toBeUndefined();
    const nested = objectOf(20, () => ({ type: "string" }), false);
    const withChild = { ...nested, properties: { ...(nested.properties as JsonObject), child: objectOf(5, () => ({ type: "string" }), false) } };
    expect(anthropicOutputFormat(format(withChild))).toBeUndefined();
  });

  it("sends at most 16 union-typed properties (anyOf or a type list)", () => {
    const union = (index: number): JsonObject => index % 2 === 0 ? { anyOf: [{ type: "string" }, { type: "null" }] } : { type: ["integer", "null"] };
    expect(anthropicOutputFormat(format(objectOf(16, union, true)))).toBeDefined();
    expect(anthropicOutputFormat(format(objectOf(17, union, true)))).toBeUndefined();
  });

  it("sends no allOf that holds a $ref, and no enum with a value that is not a scalar", () => {
    const defs = { $defs: { code: { type: "string" } } };
    expect(anthropicOutputFormat(format({ ...objectOf(1, () => ({ allOf: [{ type: "string" }] }), true) }))).toBeDefined();
    expect(anthropicOutputFormat(format({ ...objectOf(1, () => ({ allOf: [{ $ref: "#/$defs/code" }] }), true), ...defs }))).toBeUndefined();
    expect(anthropicOutputFormat(format(objectOf(1, () => ({ enum: ["a", 1, true, null] }), true)))).toBeDefined();
    expect(anthropicOutputFormat(format(objectOf(1, () => ({ enum: ["a", { b: 1 }] }), true)))).toBeUndefined();
    expect(anthropicOutputFormat(format(objectOf(1, () => ({ type: "array", items: { type: "string" }, enum: [["a"]] }), true)))).toBeUndefined();
  });
});
