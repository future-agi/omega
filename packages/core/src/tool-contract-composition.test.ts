import { describe, expect, it } from "vitest";
import { createOmega, validateAgainstSchema, type JsonObject, type ModelProvider } from "./index.js";

const messages = (value: unknown, schema: JsonObject) =>
  validateAgainstSchema(value, schema).errors.map((e) => `${e.path} ${e.message}`);

describe("validateAgainstSchema composition keywords and pattern", () => {
  it("anyOf passes when one branch matches and names the keyword when none does", () => {
    const schema = { anyOf: [{ type: "string" }, { type: "integer", minimum: 0 }] };
    expect(messages("x", schema)).toEqual([]);
    expect(messages(3, schema)).toEqual([]);
    expect(messages(-1, schema)).toEqual([" must match at least one of the anyOf schemas"]);
  });

  it("oneOf needs exactly one matching branch", () => {
    const schema = { oneOf: [{ type: "integer" }, { type: "number", minimum: 10 }] };
    expect(messages(2, schema)).toEqual([]);
    expect(messages(10.5, schema)).toEqual([]);
    expect(messages(12, schema)).toEqual([" must match exactly one of the oneOf schemas (matched 2)"]);
    expect(messages("x", schema)).toEqual([" must match exactly one of the oneOf schemas (matched 0)"]);
  });

  it("allOf applies every branch at the same path", () => {
    const schema = { allOf: [{ type: "string", minLength: 2 }, { maxLength: 3 }] };
    expect(messages("ab", schema)).toEqual([]);
    expect(messages("abcd", schema)).toEqual([" must be at most 3 character(s)"]);
  });

  it("not rejects a value that matches its schema", () => {
    const schema = { type: "string", not: { enum: ["root"] } };
    expect(messages("alice", schema)).toEqual([]);
    expect(messages("root", schema)).toEqual([" must not match the not schema"]);
  });

  it("pattern is checked on strings as an unanchored Unicode regex; an invalid pattern is ignored", () => {
    const schema = { type: "object", properties: { id: { type: "string", pattern: "^[A-Z]-\\d+$" } } };
    expect(messages({ id: "A-1042" }, schema)).toEqual([]);
    expect(messages({ id: "a-1042" }, schema)).toEqual(["/id must match the pattern ^[A-Z]-\\d+$"]);
    expect(messages("café", { pattern: "é" })).toEqual([]);
    expect(messages("x", { pattern: "(" })).toEqual([]);
    expect(messages(42, { pattern: "^x$" })).toEqual([]);
  });

  it("a pattern that compiles only without the u flag (an identity escape like \\_) is still checked", () => {
    const schema = { type: "string", pattern: "^a\\_b$" };
    expect(messages("a_b", schema)).toEqual([]);
    expect(messages("a-b", schema)).toEqual([" must match the pattern ^a\\_b$"]);
  });

  it("composition nests inside properties and items", () => {
    const schema = { type: "array", items: { anyOf: [{ type: "string" }, { type: "null" }] } };
    expect(messages(["a", null], schema)).toEqual([]);
    expect(messages(["a", 1], schema)).toEqual(["/1 must match at least one of the anyOf schemas"]);
  });
});

describe("runJson enforces the same keywords", () => {
  const reply = (content: string): ModelProvider => ({
    id: `reply-${content.length}`,
    supports: ["text"],
    async generate() {
      return { content };
    }
  });
  const schema = {
    type: "object",
    properties: {
      id: { type: "string", pattern: "^T-\\d+$" },
      owner: { anyOf: [{ type: "string" }, { type: "null" }] },
      kind: { oneOf: [{ const: "bug" }, { const: "task" }] },
      note: { not: { const: "" } }
    },
    required: ["id"]
  };
  const run = async (content: string) => {
    const model = reply(content);
    const app = createOmega({ providers: [model], agents: [{ id: "a", name: "A", instructions: "x", model: model.id }] });
    return app.runJson("go", { output: { schema } });
  };

  it("passes a value that meets every keyword", async () => {
    const result = await run('{"id":"T-7","owner":null,"kind":"bug","note":"ok"}');
    expect(result.value).toEqual({ id: "T-7", owner: null, kind: "bug", note: "ok" });
  });

  it("reports the path inside the value for an allOf branch", async () => {
    const model = reply('{"tags":["x",1]}');
    const app = createOmega({ providers: [model], agents: [{ id: "a", name: "A", instructions: "x", model: model.id }] });
    const nested = { allOf: [{ type: "object", properties: { tags: { type: "array", items: { type: "string" } } } }] };
    await expect(app.runJson("go", { output: { schema: nested } })).rejects.toThrow("$.tags[1] must be a string");
  });

  it("fails a value that breaks pattern, anyOf, oneOf or not", async () => {
    await expect(run('{"id":"7","owner":3,"kind":"epic","note":""}')).rejects.toThrow(
      "Structured output failed validation: $.id must match the pattern ^T-\\d+$; $.owner must match at least one of the anyOf schemas; $.kind must match exactly one of the oneOf schemas (matched 0); $.note must not match the not schema"
    );
  });
});
