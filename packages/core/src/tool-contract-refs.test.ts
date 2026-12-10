import { describe, expect, it } from "vitest";
import { createOmega, validateAgainstSchema, type JsonObject, type ModelProvider } from "./index.js";

const messages = (value: unknown, schema: JsonObject, root?: JsonObject) =>
  validateAgainstSchema(value, schema, root !== undefined ? { root } : {}).errors.map((e) => `${e.path} ${e.message}`);

// A discriminated union as pydantic and FastMCP emit it: oneOf over local $refs.
const petSchema: JsonObject = {
  type: "object",
  $defs: {
    Cat: { title: "Cat", type: "object", properties: { kind: { const: "cat", title: "Kind", type: "string" }, meow: { type: "boolean" } }, required: ["kind"] },
    Dog: { title: "Dog", type: "object", properties: { kind: { const: "dog", title: "Kind", type: "string" }, bark: { type: "boolean" } }, required: ["kind"] }
  },
  properties: {
    pet: { oneOf: [{ $ref: "#/$defs/Cat" }, { $ref: "#/$defs/Dog" }], discriminator: { propertyName: "kind" } }
  },
  required: ["pet"]
};

describe("validateAgainstSchema resolves local $ref", () => {
  it("a oneOf of $ref branches accepts each branch and rejects a value no branch matches", () => {
    expect(messages({ pet: { kind: "cat", meow: true } }, petSchema)).toEqual([]);
    expect(messages({ pet: { kind: "dog" } }, petSchema)).toEqual([]);
    expect(messages({ pet: { kind: "bird" } }, petSchema)).toEqual(["/pet must match exactly one of the oneOf schemas (matched 0)"]);
  });

  it("a property that is a $ref is checked against its target, under $defs or definitions", () => {
    const schema: JsonObject = {
      type: "object",
      definitions: { Port: { type: "integer", minimum: 1, maximum: 65535 } },
      properties: { port: { $ref: "#/definitions/Port" } }
    };
    expect(messages({ port: 8080 }, schema)).toEqual([]);
    expect(messages({ port: 0 }, schema)).toEqual(["/port must be >= 1"]);
  });

  it("not with a resolvable $ref rejects a match; not with an unresolvable $ref rejects nothing", () => {
    const resolvable: JsonObject = { type: "object", $defs: { Text: { type: "string" } }, properties: { a: { not: { $ref: "#/$defs/Text" } } } };
    expect(messages({ a: 1 }, resolvable)).toEqual([]);
    expect(messages({ a: "x" }, resolvable)).toEqual(["/a must not match the not schema"]);
    const unresolvable: JsonObject = { type: "object", properties: { a: { not: { $ref: "#/$defs/Missing" } } } };
    expect(messages({ a: 1 }, unresolvable)).toEqual([]);
    expect(messages({ a: "x" }, unresolvable)).toEqual([]);
    expect(messages({ a: 1 }, { properties: { a: { not: { $ref: "https://example.com/schema.json" } } } })).toEqual([]);
  });

  it("a recursive $ref follows the value and a $ref cycle that never reaches into it stops", () => {
    const tree: JsonObject = {
      $defs: { Node: { type: "object", properties: { name: { type: "string" }, children: { type: "array", items: { $ref: "#/$defs/Node" } } }, required: ["name"] } },
      $ref: "#/$defs/Node"
    };
    expect(messages({ name: "a", children: [{ name: "b", children: [] }] }, tree)).toEqual([]);
    expect(messages({ name: "a", children: [{ children: [] }] }, tree)).toEqual(["/children/0/name is required"]);
    const cycle: JsonObject = { $defs: { A: { $ref: "#/$defs/B" }, B: { $ref: "#/$defs/A" } }, $ref: "#/$defs/A" };
    expect(messages("anything", cycle)).toEqual([]);
  });

  it("resolves against options.root when the schema is a piece of a larger document", () => {
    const root: JsonObject = { $defs: { Id: { type: "string", pattern: "^T-\\d+$" } } };
    expect(messages("T-1", { $ref: "#/$defs/Id" }, root)).toEqual([]);
    expect(messages("x", { $ref: "#/$defs/Id" }, root)).toEqual([" must match the pattern ^T-\\d+$"]);
  });
});

describe("oneOf and not never reject on a keyword the validator skips", () => {
  it("oneOf branches that differ only by format accept a string and still reject a number", () => {
    const schema: JsonObject = { type: "object", properties: { when: { oneOf: [{ type: "string", format: "date" }, { type: "string", format: "date-time" }] } } };
    expect(messages({ when: "2026-01-01" }, schema)).toEqual([]);
    expect(messages({ when: 5 }, schema)).toEqual(["/when must match exactly one of the oneOf schemas (matched 0)"]);
  });

  it("an unresolvable $ref in a matched branch does not count it as an exact match", () => {
    expect(messages(1, { oneOf: [{ $ref: "#/$defs/Missing" }, { type: "integer" }] })).toEqual([]);
    expect(messages(1, { oneOf: [{ type: "integer", if: { minimum: 0 }, then: { maximum: 9 } }, { type: "number" }] })).toEqual([" must match exactly one of the oneOf schemas (matched 2)"]);
    expect(messages(0, { oneOf: [{ type: "number", exclusiveMinimum: 0 }, { type: "number", maximum: 0 }] })).toEqual([]);
    expect(messages("2026-01-01", { type: "string", not: { format: "phone-number" } })).toEqual([]);
  });

  it("two fully checked branches that both match still fail", () => {
    expect(messages(3, { oneOf: [{ type: "integer" }, { type: "number" }] })).toEqual([" must match exactly one of the oneOf schemas (matched 2)"]);
    expect(messages(3, { oneOf: [{ type: "integer" }, { type: "number" }, { type: "number", format: "int32" }] })).toEqual([
      " must match exactly one of the oneOf schemas (matched at least 2)"
    ]);
  });

  it("boolean branches count as schemas: true matches everything, false nothing", () => {
    expect(messages(5, { anyOf: [true, { type: "string" }] })).toEqual([]);
    expect(messages(5, { oneOf: [false, { type: "integer" }] })).toEqual([]);
    expect(messages(5, { oneOf: [true, { type: "integer" }] })).toEqual([" must match exactly one of the oneOf schemas (matched 2)"]);
  });
});

describe("string lengths count code points, as JSON Schema specifies", () => {
  it("an emoji is one character", () => {
    expect(messages("😀", { type: "string", maxLength: 1 })).toEqual([]);
    expect(messages("😀", { type: "string", minLength: 2 })).toEqual([" must be at least 2 character(s)"]);
  });
});

describe("tool input and runJson both resolve $ref branches", () => {
  const scripted = (id: string, replies: readonly ({ content: string; toolCalls?: { id: string; name: string; arguments: JsonObject }[] })[]): ModelProvider => {
    let turn = 0;
    return {
      id,
      supports: ["text"],
      async generate() {
        const reply = replies[Math.min(turn, replies.length - 1)]!;
        turn += 1;
        return reply;
      }
    };
  };

  it("a tool whose inputSchema is a $ref discriminated union runs for each branch", async () => {
    const seen: string[] = [];
    const model = scripted("pets", [
      { content: "", toolCalls: [{ id: "c1", name: "adopt", arguments: { pet: { kind: "cat" } } }, { id: "c2", name: "adopt", arguments: { pet: { kind: "dog", bark: true } } }] },
      { content: "done" }
    ]);
    const app = createOmega({
      providers: [model],
      tools: [{ name: "adopt", description: "Adopt a pet.", inputSchema: petSchema, execute: (input: JsonObject) => { seen.push(String((input.pet as JsonObject).kind)); return "ok"; } }],
      agents: [{ id: "a", name: "A", instructions: "x", model: model.id }]
    });
    const output = await app.run("adopt both");
    expect(output.toolResults.map((result) => result.ok)).toEqual([true, true]);
    expect(seen).toEqual(["cat", "dog"]);
  });

  it("runJson resolves $ref against the output schema's own $defs", async () => {
    const run = async (content: string) => {
      const model = scripted(`json-${content.length}`, [{ content }]);
      const app = createOmega({ providers: [model], agents: [{ id: "a", name: "A", instructions: "x", model: model.id }] });
      return app.runJson("go", { output: { schema: petSchema } });
    };
    await expect(run('{"pet":{"kind":"dog"}}')).resolves.toMatchObject({ value: { pet: { kind: "dog" } } });
    await expect(run('{"pet":{"kind":"bird"}}')).rejects.toThrow("$.pet must match exactly one of the oneOf schemas (matched 0)");
  });
});
