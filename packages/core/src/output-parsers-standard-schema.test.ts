import { beforeAll, describe, expect, expectTypeOf, it } from "vitest";
import { z } from "zod/v4";
import { scriptedModel } from "./testing/scripted-model.js";
import { OutputParserError, type OutputParser } from "./output-parsers.js";
import { OutputParserSchemaError, withFixingParser, withRetryParser } from "./output-parsers-json.js";
import type { JsonObject, OmegaStandardSchemaV1 } from "./index.js";

// Keep RED collectible when the new module does not yet exist: every test asserts the missing export.
let standardSchemaParser: typeof import("./output-parsers-standard-schema.js").standardSchemaParser;
beforeAll(async () => {
  const modulePath = "./output-parsers-standard-schema.js";
  try { ({ standardSchemaParser } = await import(modulePath)); } catch { /* Each named test fails on the missing export. */ }
});

const Ticket = z.object({
  title: z.string().min(1),
  priority: z.number().int(),
  labels: z.array(z.string()).default([])
});
const ticketInputSchema = z.toJSONSchema(Ticket, { io: "input" }) as JsonObject;

/**
 * Zod 4.x exposes the Standard Schema `jsonSchema` hook for its input and output. The Zod pinned in this repo predates that hook, so this gives
 * a Zod schema the same hook, built from its own `z.toJSONSchema`.
 */
function withVendorHook<TOutput>(schema: z.ZodType<TOutput>): OmegaStandardSchemaV1<unknown, TOutput> {
  const toJson = (io: "input" | "output") => (options: { target: string }) =>
    z.toJSONSchema(schema, { target: options.target as "draft-2020-12", io });
  return {
    "~standard": { ...schema["~standard"], jsonSchema: { input: toJson("input"), output: toJson("output") } }
  } as unknown as OmegaStandardSchemaV1<unknown, TOutput>;
}

function fakeSchema<TOutput>(
  validate: (value: unknown) => unknown,
  jsonSchema?: Record<string, unknown>
): OmegaStandardSchemaV1<unknown, TOutput> {
  return {
    "~standard": { version: 1 as const, vendor: "fake", validate, ...(jsonSchema === undefined ? {} : { jsonSchema }) }
  } as unknown as OmegaStandardSchemaV1<unknown, TOutput>;
}

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try { await promise; } catch (error) { return error; }
  throw new Error("expected a rejection");
}

describe("standardSchemaParser", () => {
  it("parses a reply into the schema's typed output, with an explicit jsonSchema for a plain Zod 4 schema", async () => {
    const parser = standardSchemaParser(Ticket, { jsonSchema: ticketInputSchema });
    expectTypeOf(parser).toEqualTypeOf<OutputParser<Promise<{ title: string; priority: number; labels: string[] }>>>();

    const fenced = 'Here you go:\n```json\n{"title": "Broken zipper", "priority": 2}\n```';
    await expect(parser.parse(fenced)).resolves.toEqual({ title: "Broken zipper", priority: 2, labels: [] });
    await expect(parser.parse('{"title": "Late order", "priority": 1, "labels": ["ship"]}'))
      .resolves.toEqual({ title: "Late order", priority: 1, labels: ["ship"] });
  });

  it("derives the format instructions from the schema's own JSON Schema, input side first", () => {
    const parser = standardSchemaParser(withVendorHook(Ticket));
    const text = parser.formatInstructions();
    expect(text).toContain("JSON Schema");
    for (const name of ["title", "priority", "labels"]) expect(text).toContain(`"${name}"`);
    // `labels` has a default, so the input side does not require it.
    expect(text).toContain('"required":["title","priority"]');
    expect(text).not.toContain("$schema");
    expect(parser.formatInstructions()).toBe(text);

    const explicit = standardSchemaParser(Ticket, { jsonSchema: { type: "object", title: "Explicit" } });
    expect(explicit.formatInstructions()).toContain('"title":"Explicit"');
  });

  it("returns the transformed output, not the raw JSON", async () => {
    const Amount = z.object({ cents: z.number().int() }).transform(({ cents }) => ({ usd: cents / 100 }));
    const parser = standardSchemaParser(withVendorHook(Amount));
    expectTypeOf(parser).toEqualTypeOf<OutputParser<Promise<{ usd: number }>>>();
    await expect(parser.parse('Total: {"cents": 4250}')).resolves.toEqual({ usd: 42.5 });
  });

  it("awaits an asynchronous Standard Schema", async () => {
    const parser = standardSchemaParser(
      fakeSchema<{ readonly shout: string }>(async (value) => ({ value: { shout: String((value as { word: string }).word).toUpperCase() } })),
      { jsonSchema: { type: "object", properties: { word: { type: "string" } }, required: ["word"] } }
    );
    await expect(parser.parse('{"word": "hello"}')).resolves.toEqual({ shout: "HELLO" });
  });

  it("always returns a promise: failures reject and never throw", async () => {
    const parser = standardSchemaParser(Ticket, { jsonSchema: ticketInputSchema, maxChars: 20 });
    const results = [parser.parse("x".repeat(21)), parser.parse("no json here"), parser.parse('{"title": 7}')];
    for (const result of results) expect(result).toBeInstanceOf(Promise);
    const [tooLong, noJson] = await Promise.all([rejection(results[0]!), rejection(results[1]!)]);
    expect(tooLong).toBeInstanceOf(OutputParserError);
    expect(noJson).toBeInstanceOf(OutputParserError);
    expect(await rejection(results[2]!)).toBeInstanceOf(OutputParserSchemaError);
  });

  it("rejects a reply the schema refuses with OutputParserSchemaError, naming the path and quoting nothing", async () => {
    const secret = "s3cr3t-model-text";
    const parser = standardSchemaParser(Ticket, { jsonSchema: ticketInputSchema });
    const error = await rejection(parser.parse(`{"title": "${secret}", "priority": "${secret}"}`));

    expect(error).toBeInstanceOf(OutputParserSchemaError);
    const failure = error as OutputParserSchemaError;
    expect(failure.path).toBe("/priority");
    expect(failure.issues.length).toBeGreaterThan(0);
    for (const text of [failure.message, failure.stack ?? "", JSON.stringify(failure)]) expect(text).not.toContain(secret);
    expect(Object.hasOwn(failure, "cause")).toBe(false);
  });

  it("lets the Standard Schema have the last word: a refinement the JSON Schema cannot express still rejects", async () => {
    const Even = z.object({ n: z.number().int().refine((value) => value % 2 === 0, "must be even") });
    const parser = standardSchemaParser(Even, { jsonSchema: z.toJSONSchema(Even, { io: "input" }) as JsonObject });
    await expect(parser.parse('{"n": 4}')).resolves.toEqual({ n: 4 });
    const error = await rejection(parser.parse('{"n": 3}'));
    expect(error).toBeInstanceOf(OutputParserSchemaError);
    expect((error as OutputParserSchemaError).path).toBe("/n");
    expect((error as OutputParserSchemaError).message).not.toContain("even");
  });

  it("does not let a stricter JSON Schema overrule a Standard Schema that accepts the value", async () => {
    const lenient = fakeSchema<{ readonly n: number }>((value) => ({ value: value as { n: number } }),
      { input: () => ({ type: "object", properties: { n: { type: "string" } }, required: ["n"] }) });
    const parser = standardSchemaParser(lenient);
    await expect(parser.parse('{"n": 5}')).resolves.toEqual({ n: 5 });
  });

  it("picks the JSON value that matches the schema out of prose that holds a citation first", async () => {
    const parser = standardSchemaParser(Ticket, { jsonSchema: ticketInputSchema });
    await expect(parser.parse('See [1]. The ticket is {"title": "Cracked screen", "priority": 3}'))
      .resolves.toEqual({ title: "Cracked screen", priority: 3, labels: [] });
  });

  it("offers every JSON value in a reply to the Standard Schema, not only the first the JSON Schema picks", async () => {
    const titleOrNumber = fakeSchema<{ readonly title: string | number }>((value) => {
      const title = (value as { title?: unknown }).title;
      return typeof title === "string" || typeof title === "number" ? { value: value as { title: string | number } } : { issues: [{ message: "no title" }] };
    }, { input: () => ({ type: "object", properties: { title: { type: "string" } }, required: ["title"] }) });
    await expect(standardSchemaParser(titleOrNumber).parse('Example shape: {"note": "x"}. Final: {"title": 5}'))
      .resolves.toEqual({ title: 5 });

    // A value the JSON Schema accepts but a refinement refuses does not hide a later answer.
    const NotExample = z.object({ title: z.string() }).refine((value) => value.title !== "example", "no placeholder");
    const parser = standardSchemaParser(NotExample, { jsonSchema: z.toJSONSchema(NotExample, { io: "input" }) as JsonObject });
    await expect(parser.parse('For example {"title":"example"}. Answer: {"title":"Broken"}')).resolves.toEqual({ title: "Broken" });
    const error = await rejection(parser.parse('Only {"title":"example"} and {"title":"example"}'));
    expect(error).toBeInstanceOf(OutputParserSchemaError);
  });

  it("keeps undeclared keys out of the path when the Standard Schema refuses", async () => {
    const secret = "s3cr3t-key";
    const Scores = z.object({ m: z.record(z.string(), z.number()) });
    const parser = standardSchemaParser(Scores, { jsonSchema: { type: "object", properties: { m: { type: "object" } }, required: ["m"] } });
    const error = await rejection(parser.parse(`{"m": {"${secret}": "x"}}`));
    expect(error).toBeInstanceOf(OutputParserSchemaError);
    const failure = error as OutputParserSchemaError;
    expect(failure.path).toBe("/m");
    for (const text of [failure.message, failure.stack ?? "", JSON.stringify(failure)]) expect(text).not.toContain(secret);
    expect(failure.issues.every((issue) => issue.message === "does not match the schema")).toBe(true);
  });

  it("turns a Standard Schema that throws or rejects into OutputParserError without its message", async () => {
    const jsonSchema = { input: () => ({ type: "object" }) };
    const throwing = standardSchemaParser(fakeSchema(() => { throw new Error("boom s3cr3t"); }, jsonSchema));
    const rejecting = standardSchemaParser(fakeSchema(() => Promise.reject(new Error("boom s3cr3t")), jsonSchema));
    for (const parser of [throwing, rejecting]) {
      const error = await rejection(parser.parse('{"a": 1}'));
      expect(error).toBeInstanceOf(OutputParserError);
      expect(error).not.toBeInstanceOf(OutputParserSchemaError);
      expect(JSON.stringify(error) + String((error as Error).stack) + (error as Error).message).not.toContain("s3cr3t");
    }
  });

  it("composes with withFixingParser and withRetryParser: a model rewrite is parsed again", async () => {
    const parser = standardSchemaParser(Ticket, { jsonSchema: ticketInputSchema });
    const model = scriptedModel({ turns: ['{"title": "Fixed title", "priority": 5}'] });
    const fixing = withFixingParser(parser, { model });
    expectTypeOf(fixing.parse).returns.resolves.toEqualTypeOf<{ readonly value: { title: string; priority: number; labels: string[] }; readonly attempts: number }>();
    await expect(fixing.parse('title: "Fixed title", priority five'))
      .resolves.toEqual({ value: { title: "Fixed title", priority: 5, labels: [] }, attempts: 1 });
    expect(model.calls).toBe(1);
    expect(fixing.formatInstructions()).toBe(parser.formatInstructions());

    const retryModel = scriptedModel({ turns: ['{"title": "Retried", "priority": 1}'] });
    const retrying = withRetryParser(parser, { model: retryModel });
    await expect(retrying.parse("nothing useful", { prompt: "Describe the ticket." }))
      .resolves.toEqual({ value: { title: "Retried", priority: 1, labels: [] }, attempts: 1 });
  });

  it("refuses at construction a schema that gives no JSON Schema, naming the jsonSchema option", () => {
    const build = () => standardSchemaParser(fakeSchema<{ readonly a: number }>((value) => ({ value: value as { a: number } })));
    expect(build).toThrow(TypeError);
    expect(build).toThrow("Cannot derive a JSON Schema from this fake schema");
    expect(build).toThrow("jsonSchema");
    expect(build).not.toThrow(/structuredOutput/);
  });

  it("copies an explicit jsonSchema when the parser is made", () => {
    const schema: JsonObject = { type: "object", title: "Before" };
    const parser = standardSchemaParser(Ticket, { jsonSchema: schema });
    (schema as { title: string }).title = "After";
    expect(parser.formatInstructions()).toContain("Before");
    expect(parser.formatInstructions()).not.toContain("After");
  });

  it("validates its inputs: a non-Standard-Schema and a bad maxChars throw at construction", () => {
    expect(() => standardSchemaParser({} as unknown as OmegaStandardSchemaV1)).toThrow(TypeError);
    expect(() => standardSchemaParser(Ticket, { jsonSchema: ticketInputSchema, maxChars: 0 })).toThrow(RangeError);
  });

  it("runs the parse-model-output.md Zod snippet with an unshimmed Zod 4 schema", async () => {
    const zod = z; // the page imports `z` from "zod/v4"
    // docs:parse-model-output-zod:start
    const Contact = zod.object({ name: zod.string(), email: zod.email(), tags: zod.array(zod.string()).default([]) });
    const contactParser = standardSchemaParser(Contact, { jsonSchema: zod.toJSONSchema(Contact, { io: "input" }) });

    const contact = await contactParser.parse('Saved: {"name": "Ada Lovelace", "email": "ada@example.com"}');
    // contact is { name: "Ada Lovelace", email: "ada@example.com", tags: [] }
    // docs:parse-model-output-zod:end
    expect(contact).toEqual({ name: "Ada Lovelace", email: "ada@example.com", tags: [] });
    expect(contactParser.formatInstructions()).toContain('"required":["name","email"]');
    await expect(contactParser.parse('{"name": "Ada", "email": "not-an-email"}')).rejects.toBeInstanceOf(OutputParserSchemaError);
  });
});
