import { describe, expect, it } from "vitest";
import {
  agent,
  createOmega,
  OmegaStructuredOutputError,
  type JsonObject,
  type JsonValue,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse
} from "./index.js";

class FixedJsonModel implements ModelProvider {
  readonly id = "object-equality-fixture";
  readonly supports = ["text"] as const;
  readonly requests: ModelRequest[] = [];

  constructor(private readonly content: string) {}

  async generate(request: ModelRequest): Promise<ModelResponse> {
    this.requests.push(request);
    return { content: this.content };
  }
}

function fixture(content: string) {
  const model = new FixedJsonModel(content);
  const app = createOmega({
    providers: [model],
    agents: [agent({ name: "Object equality", instructions: "Return JSON.", model: model.id, tools: [] })]
  });
  return { model, app };
}

function constraint(keyword: "const" | "enum", value: JsonValue): JsonObject {
  return keyword === "const" ? { const: value } : { enum: [value] };
}

const reorderedCases: { name: string; allowed: JsonValue; reply: string }[] = [
  {
    name: "root object keys",
    allowed: { a: 1, b: 2 },
    reply: '{"b":2,"a":1}'
  },
  {
    name: "nested object keys",
    allowed: { result: { first: 1, second: { x: 2, y: 3 } }, enabled: true },
    reply: '{"enabled":true,"result":{"second":{"y":3,"x":2},"first":1}}'
  },
  {
    name: "object keys inside ordered arrays",
    allowed: [{ a: 1, b: 2 }, "tail"],
    reply: '[{"b":2,"a":1},"tail"]'
  }
];

const equalControls: { name: string; value: JsonValue; reply: string }[] = [
  { name: "same-order objects", value: { a: 1, b: 2 }, reply: '{"a":1,"b":2}' },
  { name: "strings", value: "allowed", reply: '"allowed"' },
  { name: "numbers", value: 2, reply: "2" },
  { name: "booleans", value: false, reply: "false" },
  { name: "null", value: null, reply: "null" },
  { name: "ordered arrays", value: [1, "two", null], reply: '[1,"two",null]' },
  { name: "empty objects", value: {}, reply: "{}" },
  { name: "empty arrays", value: [], reply: "[]" }
];

const unequalControls: { name: string; allowed: JsonValue; reply: string }[] = [
  { name: "different property values", allowed: { a: 1, b: 2 }, reply: '{"a":1,"b":3}' },
  { name: "missing properties", allowed: { a: 1, b: 2 }, reply: '{"a":1}' },
  { name: "extra properties", allowed: { a: 1, b: 2 }, reply: '{"a":1,"b":2,"c":3}' },
  { name: "different property names", allowed: { a: 1, b: 2 }, reply: '{"a":1,"c":2}' },
  { name: "different nested values", allowed: { a: { x: 1, y: 2 } }, reply: '{"a":{"y":3,"x":1}}' },
  { name: "reordered array elements", allowed: [{ id: 1 }, { id: 2 }], reply: '[{"id":2},{"id":1}]' },
  { name: "reordered nested arrays", allowed: { items: [1, 2] }, reply: '{"items":[2,1]}' },
  { name: "different array lengths", allowed: [1, 2], reply: "[1]" },
  { name: "array versus object", allowed: [], reply: "{}" },
  { name: "object versus array", allowed: {}, reply: "[]" },
  { name: "null versus object", allowed: null, reply: "{}" },
  { name: "object versus null", allowed: {}, reply: "null" },
  { name: "string versus number", allowed: 1, reply: '"1"' },
  { name: "boolean versus number", allowed: true, reply: "1" }
];

describe.each(["const", "enum"] as const)("runJson %s JSON equality", (keyword) => {
  it.each(reorderedCases)("accepts reordered $name without a repair", async ({ allowed, reply }) => {
    const { app, model } = fixture(reply);
    const result = await app.runJson("Return the allowed value.", {
      output: constraint(keyword, allowed),
      maxRepairs: 0
    });

    expect(result.value).toEqual(allowed);
    expect(result.json).toEqual(JSON.parse(reply));
    expect(result.run.content).toBe(reply);
    expect(result.validation).toMatchObject({ passed: true, errors: [] });
    expect(result.repairs).toBe(0);
    expect(model.requests).toHaveLength(1);
  });

  it("accepts reordered object keys in a property schema", async () => {
    const { app, model } = fixture('{"choice":{"b":2,"a":1}}');
    const result = await app.runJson("Return the allowed object.", {
      output: {
        type: "object",
        properties: { choice: { type: "object", ...constraint(keyword, { a: 1, b: 2 }) } },
        required: ["choice"],
        additionalProperties: false
      },
      maxRepairs: 0
    });

    expect(result.value).toEqual({ choice: { a: 1, b: 2 } });
    expect(result.validation).toMatchObject({ passed: true, errors: [] });
    expect(result.repairs).toBe(0);
    expect(model.requests).toHaveLength(1);
  });

  it("accepts reordered object keys in an items schema", async () => {
    const { app, model } = fixture('[{"b":2,"a":1}]');
    const result = await app.runJson("Return the allowed array.", {
      output: { type: "array", items: { type: "object", ...constraint(keyword, { a: 1, b: 2 }) } },
      maxRepairs: 0
    });

    expect(result.value).toEqual([{ a: 1, b: 2 }]);
    expect(result.validation).toMatchObject({ passed: true, errors: [] });
    expect(result.repairs).toBe(0);
    expect(model.requests).toHaveLength(1);
  });

  it("does not spend the default repair budget on reordered object keys", async () => {
    const { app, model } = fixture('{"b":2,"a":1}');
    const result = await app.runJson("Return the allowed object.", {
      output: { type: "object", ...constraint(keyword, { a: 1, b: 2 }) }
    });

    expect(result.value).toEqual({ a: 1, b: 2 });
    expect(result.repairs).toBe(0);
    expect(model.requests).toHaveLength(1);
  });

  it.each(equalControls)("still accepts equal $name", async ({ value, reply }) => {
    const { app, model } = fixture(reply);
    const result = await app.runJson("Return the allowed value.", {
      output: constraint(keyword, value),
      maxRepairs: 0
    });

    expect(result.value).toEqual(value);
    expect(result.validation).toMatchObject({ passed: true, errors: [] });
    expect(result.repairs).toBe(0);
    expect(model.requests).toHaveLength(1);
  });

  it.each(unequalControls)("still rejects $name", async ({ allowed, reply }) => {
    const { app, model } = fixture(reply);
    const error = await app.runJson("Return the allowed value.", {
      output: constraint(keyword, allowed),
      maxRepairs: 0
    }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(OmegaStructuredOutputError);
    const failure = error as OmegaStructuredOutputError;
    expect(failure.errors).toEqual([
      keyword === "const"
        ? `$ must equal ${JSON.stringify(allowed)}`
        : `$ must be one of ${JSON.stringify([allowed])}`
    ]);
    expect(failure.repairs).toBe(0);
    expect(model.requests).toHaveLength(1);
  });
});

it("matches a reordered object against a later enum member", async () => {
  const { app, model } = fixture('{"b":2,"a":1}');
  const result = await app.runJson("Return the allowed object.", {
    output: { type: "object", enum: [{ a: 1, b: 3 }, { a: 1, b: 2 }] },
    maxRepairs: 0
  });

  expect(result.value).toEqual({ a: 1, b: 2 });
  expect(result.validation).toMatchObject({ passed: true, errors: [] });
  expect(result.repairs).toBe(0);
  expect(model.requests).toHaveLength(1);
});
