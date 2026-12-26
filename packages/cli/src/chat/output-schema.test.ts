import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ModelProvider } from "@omega/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { chatCommand } from "../chat-command.js";
import { type OutputJsonSchema, compileOutputSchema, outputSchemaErrors } from "./output-schema.js";
import { brokenSchemaLine, validateJsonAgainstOutputSchema } from "./structured-io.js";

const cleanup: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of cleanup.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function answerWith(content: string, schema: OutputJsonSchema) {
  const home = mkdtempSync(path.join(tmpdir(), "omega-output-schema-"));
  cleanup.push(home);
  const schemaPath = path.join(home, "answer.schema.json");
  writeFileSync(schemaPath, JSON.stringify(schema));
  let calls = 0;
  const provider: ModelProvider = {
    id: "gpt-4o",
    supports: ["text"],
    async generate() {
      calls += 1;
      return { content };
    },
  };
  let stdout = "";
  let stderr = "";
  vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
    stderr += String(chunk);
    return true;
  });
  const code = await chatCommand(
    [
      ...["--model", "gpt-4o", "--json", "--lean", "--workspace", home],
      ...["--output-schema", schemaPath, "list the failing tests"],
    ],
    {
      stdout: {
        isTTY: false,
        write: (chunk: string) => {
          stdout += chunk;
          return true;
        },
      },
      provider,
      env: { ...process.env, OMEGA_HOME: home, HOME: home },
    },
  );
  return { code, calls, stdout, stderr };
}

const tree = {
  $ref: "#/components/schemas/Node",
  components: {
    schemas: {
      Node: {
        type: "object",
        required: ["name"],
        properties: {
          name: { type: "string" },
          children: { type: "array", items: { $ref: "#/components/schemas/Node" } },
        },
      },
    },
  },
};

describe("--output-schema checks every constraint it knows", () => {
  it.each<[string, OutputJsonSchema, unknown, unknown]>([
    ["uniqueItems", { uniqueItems: true }, ["a", "b"], ["a", "a"]],
    ["contains", { contains: { const: "z" } }, ["a", "z"], ["a"]],
    ["maxContains", { contains: { const: "z" }, maxContains: 1 }, ["z"], ["z", "z"]],
    ["prefixItems", { prefixItems: [{ const: "b" }] }, ["b"], ["a"]],
    ["items: false", { prefixItems: [{}], items: false }, [1], [1, 2]],
    ["propertyNames", { propertyNames: { pattern: "^x" } }, { x1: 1 }, { a: 1 }],
    ["patternProperties", { patternProperties: { "^n": { type: "number" } } }, { n: 1 }, { n: "" }],
    [
      "additionalProperties with patternProperties",
      { patternProperties: { "^n": true }, additionalProperties: false },
      { n: 1 },
      { a: 1 },
    ],
    ["a false property", { properties: { gone: false } }, {}, { gone: 1 }],
    ["dependentRequired", { dependentRequired: { a: ["b"] } }, { a: 1, b: 1 }, { a: 1 }],
    ["dependentSchemas", { dependentSchemas: { a: { required: ["b"] } } }, { b: 1 }, { a: 1 }],
    ["then", { if: { required: ["a"] }, then: { required: ["b"] } }, {}, { a: 1 }],
    ["else", { if: { required: ["a"] }, else: { required: ["b"] } }, { a: 1 }, {}],
    ["format", { format: "date-time" }, "2026-01-02T03:04:05Z", "yesterday"],
    ["maxLength in characters", { maxLength: 1 }, "\u{1F600}", "ab"],
    ["a recursive $ref", tree, { name: "a", children: [] }, { name: "a", children: [{}] }],
    ["an escaped $ref", { $ref: "#/$defs/a%20b", $defs: { "a b": { type: "null" } } }, null, 1],
    ["a false schema", { anyOf: [false, { type: "null" }] }, null, 1],
    // An unknown keyword is a note. It must not loosen the oneOf or not it sits in.
    [
      "oneOf with a note",
      {
        oneOf: [
          { type: "number", note: "n" },
          { minimum: 5, note: "n" },
        ],
      },
      1,
      6,
    ],
    ["not with a note", { not: { type: "number", note: "n" } }, "a", 1],
  ])("%s", (_name, schema, good, bad) => {
    expect(compileOutputSchema(schema).unchecked).toEqual([]);
    expect(outputSchemaErrors(good, schema)).toEqual([]);
    expect(outputSchemaErrors(bad, schema)).not.toEqual([]);
  });

  it("keeps notes and unknown formats as notes", () => {
    const schema = { title: "Count", format: "uint32", "x-order": 1, deprecated: true };
    expect(outputSchemaErrors(-1, schema)).toEqual([]);
    expect(outputSchemaErrors("text", schema)).toEqual([]);
  });

  it("fails an answer it cannot finish checking", () => {
    let answer: unknown = [];
    for (let depth = 0; depth < 50_000; depth += 1) answer = [answer];
    expect(outputSchemaErrors(answer, { items: { $ref: "#" } })).not.toEqual([]);
  });

  // 1.9 used such a schema too: what it did not know it passed over, and a place that names nothing let no value through.
  it.each<[OutputJsonSchema, string, unknown, unknown]>([
    [
      { required: ["a"], properties: { a: { unevaluatedProperties: false, type: "object" } } },
      "unevaluatedProperties at #/properties/a (use additionalProperties)",
      { a: { b: 1 } },
      { a: 1 },
    ],
    [
      { type: "array", items: [{ type: "string" }] },
      "a list of items at # (use prefixItems)",
      [1],
      "a",
    ],
    [
      { type: "object", dependencies: { a: ["b"] } },
      "dependencies at # (use dependentRequired or dependentSchemas)",
      { a: 1 },
      1,
    ],
    [
      { properties: { a: { $ref: "https://example.com/a.json" } } },
      '$ref "https://example.com/a.json" at #/properties/a names no schema in this file, so no value passes there',
      {},
      { a: 1 },
    ],
    [
      { properties: { a: { $ref: "#/$defs/a" } }, $defs: { a: { type: "strng" } } },
      "type at #/$defs/a names no type of JSON Schema, so no value passes there",
      {},
      { a: "b" },
    ],
    [{ type: ["string", "strng"] }, "a type at # that JSON Schema does not have", "a", 1],
    [
      { pattern: "(" },
      'the pattern "(" at #, which is not a valid regular expression, so no text passes there',
      1,
      "a",
    ],
    [{ type: "object", required: "a" }, "required at #, whose value is not valid", {}, 1],
    [{ required: ["a", 1] }, "required at #, whose value is not valid", { a: 1 }, {}],
    [{ type: "array", minItems: "1" }, "minItems at #, whose value is not valid", [], 1],
    [
      { properties: { a: { anyOf: [] } } },
      "anyOf at #/properties/a lists no schema, so no value passes there",
      {},
      { a: 1 },
    ],
    [{ type: "object", allOf: [1] }, "#/allOf/0 is not a schema", {}, 1],
    [{ type: "object", properties: { a: 1 } }, "#/properties/a is not a schema", { a: 1 }, 1],
  ])("uses %j and names what it cannot check", (schema, unchecked, good, bad) => {
    expect(compileOutputSchema(schema).unchecked).toEqual([unchecked]);
    expect(outputSchemaErrors(good, schema)).toEqual([]);
    expect(outputSchemaErrors(bad, schema)).not.toEqual([]);
  });
});

describe("the answer 1.9 accepts and the whole schema refuses", () => {
  it.each<[OutputJsonSchema, unknown, readonly string[]]>([
    [{ contains: { const: "z" } }, ["a"], ["contains at $"]],
    [{ properties: { at: { format: "date" } } }, { at: "soon" }, ["format at $/at"]],
    [{ patternProperties: { "^n": { type: "number" } } }, { n: "" }, ["patternProperties at $/n"]],
    [{ prefixItems: [{ type: "string" }] }, [1], ["prefixItems at $/0"]],
    [{ if: { required: ["a"] }, then: { required: ["b"] } }, { a: 1 }, ["then at $/b"]],
    [{ dependentRequired: { a: ["b"] } }, { a: 1 }, ["dependentRequired at $/b"]],
    [
      { propertyNames: { maxLength: 1 }, uniqueItems: true },
      { long: 1 },
      ["propertyNames at $/long"],
    ],
    [{ minimum: 1, exclusiveMinimum: true }, 1, ["exclusiveMinimum at $"]],
  ])("%j", (schema, answer, places) => {
    const check = validateJsonAgainstOutputSchema(JSON.stringify(answer), schema);
    expect(check).toMatchObject({
      ok: true,
      broken: places.map((place) => expect.stringContaining(`${place} (`)),
    });
  });

  it("keeps what 1.9 refused, in its words", () => {
    expect(validateJsonAgainstOutputSchema("1", { uniqueItems: true, type: "array" })).toEqual({
      ok: false,
      errors: ["$: expected type array"],
    });
  });
  it.each<[OutputJsonSchema, unknown]>([
    [
      { type: "object", properties: { kids: { type: "array", items: { $ref: "#" } } } },
      { kids: [{ kids: [] }] },
    ],
    [
      { patternProperties: { "^x_": { type: "string" } }, additionalProperties: false },
      { x_a: "b" },
    ],
    [{ $ref: "#/$defs/a%20b", $defs: { "a b": { type: "object" } } }, {}],
    [{ type: "string", pattern: "^\\d+\\-\\d+$" }, "1-2"],
    [{ $ref: "#/$defs/l", $defs: { l: { $ref: "#/$defs/l" } } }, {}],
    [{ not: { format: "email" } }, "abc"],
  ])("keeps the refusal of 1.9 where it misread the schema: %j", (schema, answer) => {
    expect(validateJsonAgainstOutputSchema(JSON.stringify(answer), schema)).toMatchObject({
      ok: false,
      errors: [expect.any(String)],
    });
  });
  it("writes control characters in a name out, so the line stays one line", () => {
    const schema = { additionalProperties: { type: "array", uniqueItems: true } };
    const check = validateJsonAgainstOutputSchema('{"a\\u001b[31mX\\nY":[1,1]}', schema);
    const line = brokenSchemaLine((check.ok && check.broken) || []);
    expect(line).toContain("uniqueItems at $/a\\u001b[31mX\\u000aY (");
    expect(line).toMatch(/^[ -~]+\n$/u);
  });
});
describe("omega chat --output-schema", () => {
  const unique = {
    type: "object",
    properties: { failing: { type: "array", uniqueItems: true } },
  };

  it("prints an answer that breaks what 1.9 did not check, exits 0 as it did and names the place on stderr", async () => {
    const broken = await answerWith('{"failing":["a","a"]}', unique);
    expect(broken).toMatchObject({ code: 0, calls: 1 }); // no second request: 1.9 sent one
    expect(broken.stdout).not.toContain("SCHEMA");
    expect(broken.stderr).toContain(
      "omega chat: --output-schema: the answer is printed, but it breaks uniqueItems at $/failing (must have unique items (items 0 and 1 are equal)).\n",
    );
    const kept = await answerWith('{"failing":["a","b"]}', unique);
    expect(kept).toMatchObject({ code: 0, calls: 1 });
    expect(kept.stderr).not.toContain("--output-schema");
  });

  it("exits 2 with the words of 1.9 on an answer that breaks what 1.9 checked", async () => {
    const run = await answerWith('{"failing":[1]}', {
      type: "object",
      properties: { failing: { type: "array", uniqueItems: true, items: { type: "string" } } },
    });
    expect(run).toMatchObject({ code: 2, calls: 2 }); // the refused answer is asked for once more
    expect(run.stdout).toContain("OMEGA_OUTPUT_SCHEMA_MISMATCH");
    expect(run.stdout).toContain('"schemaErrors":["$.failing[0]: expected type string"]');
  });

  it("goes on with a constraint it cannot check, and names it on stderr", async () => {
    const run = await answerWith('{"a":1}', { type: "object", unevaluatedProperties: false });
    expect(run).toMatchObject({ code: 0, calls: 1 });
    expect(run.stdout).not.toContain("unevaluatedProperties");
    expect(run.stderr).toContain(
      "omega chat: --output-schema: Omega cannot check unevaluatedProperties at # (use additionalProperties). The rest of the schema is checked.\n",
    );
    expect(await answerWith("[]", { type: "object", unevaluatedProperties: false })).toMatchObject({
      code: 2,
      calls: 2,
    });
  });

  it("shows no part of a known value in what JSON.parse says of the answer", () => {
    const value = ["zqxwlo", "Vkjhqw", "Xzpvkq", "Jwxyzq"].join("");
    vi.stubEnv("VAULT_API_KEY", value);
    try {
      for (const answer of [`${value} is it`, `{"a":1} ${value}`, value]) {
        const check = validateJsonAgainstOutputSchema(answer, { type: "object" });
        const errors = check.ok ? "" : check.errors.join("; ");
        expect(errors).toMatch(/^Output is not valid JSON \(.+\)\.$/u);
        for (let at = 0; at + 3 <= value.length; at += 1)
          expect(errors).not.toContain(value.slice(at, at + 3));
      }
    } finally {
      vi.unstubAllEnvs();
    }
    const other = validateJsonAgainstOutputSchema("river", { type: "object" });
    expect(other).toMatchObject({ ok: false, errors: [expect.stringContaining('"river"')] });
  });
});
