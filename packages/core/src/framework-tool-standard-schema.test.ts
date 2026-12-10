import { describe, expect, expectTypeOf, it } from "vitest";
import { z } from "zod/v4";
import {
  ToolRegistry,
  tool,
  type JsonObject,
  type OmegaStandardSchemaV1,
  type ToolDefinition,
  type ToolExecutionContext
} from "./index.js";

const zod = z;
const context = { runId: "tool-derived-schema-run" } as ToolExecutionContext;

/**
 * Zod 4.x exposes the Standard Schema `jsonSchema` hook for its input and output. The Zod pinned in this repo predates that hook,
 * so this gives a Zod schema the same hook, built from its own `z.toJSONSchema`.
 */
function withVendorHook<TOutput>(schema: z.ZodType<TOutput>): OmegaStandardSchemaV1<unknown, TOutput> {
  const toJson = (io: "input" | "output") => (options: { target: string }) =>
    z.toJSONSchema(schema, { target: options.target as "draft-2020-12", io });
  return {
    "~standard": { ...schema["~standard"], jsonSchema: { input: toJson("input"), output: toJson("output") } }
  } as unknown as OmegaStandardSchemaV1<unknown, TOutput>;
}

const Search = z.object({ query: z.string().min(1), limit: z.number().int().default(10) });

function fakeSchema(
  jsonSchema: Record<string, unknown> | undefined,
  validate: (value: unknown) => unknown = (value) => ({ value })
): OmegaStandardSchemaV1<unknown, { readonly term: string }> {
  return {
    "~standard": {
      version: 1 as const,
      vendor: "fake",
      validate,
      ...(jsonSchema === undefined ? {} : { jsonSchema })
    }
  } as unknown as OmegaStandardSchemaV1<unknown, { readonly term: string }>;
}

describe("tool() derives the model-facing JSON Schema from schema", () => {
  it("derives inputSchema from a Zod schema with the input side, so a defaulted field is not required", async () => {
    const seen: Array<{ query: string; limit: number }> = [];
    const definition = tool({
      name: "search",
      description: "Search the catalog.",
      schema: withVendorHook(Search),
      execute(input) {
        expectTypeOf(input).toEqualTypeOf<{ query: string; limit: number }>();
        seen.push(input);
        return { count: input.limit };
      }
    });

    const { $schema: _dialect, ...expected } = z.toJSONSchema(Search, { io: "input" }) as Record<string, unknown>;
    expect(definition.inputSchema).toEqual(expected);
    expect(definition.inputSchema.required).toEqual(["query"]);
    expect((definition.inputSchema as { properties: Record<string, unknown> }).properties).toHaveProperty("limit");
    expect(definition.inputSchema).not.toHaveProperty("$schema");

    const registry = new ToolRegistry({ validateInput: true }).register(definition);
    const result = await registry.execute("search", { query: "boots", callId: "search-1" }, context);
    expect(result).toMatchObject({ id: "search-1", ok: true, content: { count: 10 } });
    expect(seen).toEqual([{ query: "boots", limit: 10 }]);
  });

  it("takes the vendor hook of a Standard Schema that exposes only jsonSchema.output or only jsonSchema.input", () => {
    const outputOnly = tool({
      name: "output_only",
      description: "Output hook.",
      schema: fakeSchema({ output: () => ({ type: "object", properties: { term: { type: "string" } }, required: ["term"] }) }),
      execute: ({ term }) => ({ term })
    });
    expect(outputOnly.inputSchema).toEqual({ type: "object", properties: { term: { type: "string" } }, required: ["term"] });

    const inputOnly = tool({
      name: "input_only",
      description: "Input hook.",
      schema: fakeSchema({ input: () => ({ $schema: "https://json-schema.org/draft/2020-12/schema", type: "object", properties: { term: { type: "string" } } }) }),
      execute: ({ term }) => ({ term })
    });
    expect(inputOnly.inputSchema).toEqual({ type: "object", properties: { term: { type: "string" } } });

    const both = tool({
      name: "both",
      description: "Both hooks.",
      schema: fakeSchema({ input: () => ({ type: "object", title: "input" }), output: () => ({ type: "object", title: "output" }) }),
      execute: ({ term }) => ({ term })
    });
    expect(both.inputSchema).toEqual({ type: "object", title: "input" });
  });

  it("falls back to a toJSONSchema method on the schema", () => {
    const base = fakeSchema(undefined);
    const withMethod = Object.assign(base, { toJSONSchema: () => ({ type: "object", title: "method" }) });
    const definition = tool({ name: "method", description: "Method.", schema: withMethod, execute: ({ term }) => ({ term }) });
    expect(definition.inputSchema).toEqual({ type: "object", title: "method" });
  });

  it("keeps an explicit inputSchema unchanged and does not call the derivation hooks", () => {
    const explicit: JsonObject = { type: "object", properties: { term: { type: "string" } }, required: ["term"], additionalProperties: false };
    let called = 0;
    const hook = () => { called += 1; return { type: "object", title: "derived" }; };
    const definition = tool({
      name: "explicit",
      description: "Explicit wins.",
      schema: fakeSchema({ input: hook, output: hook }),
      inputSchema: explicit,
      execute: ({ term }) => ({ term })
    });
    expect(definition.inputSchema).toEqual(explicit);
    expect(called).toBe(0);
  });

  it("refuses at tool() when the schema cannot give a JSON Schema, with a TypeError that names inputSchema", () => {
    const build = () => tool({
      name: "no_json",
      description: "No JSON Schema.",
      schema: fakeSchema(undefined),
      execute: ({ term }) => ({ term })
    });
    expect(build).toThrow(TypeError);
    expect(build).toThrow(
      "Cannot derive a JSON Schema from this fake schema: the model needs one to see the tool's arguments. Pass it yourself as inputSchema."
    );
    expect(build).not.toThrow(/structuredOutput/);

    // The input side is the primary one, so its error is the one reported.
    const refusing = fakeSchema({
      input: () => { throw new Error("Custom types cannot be represented in JSON Schema"); },
      output: () => { throw new Error("Transforms cannot be represented in JSON Schema"); }
    });
    expect(() => tool({ name: "refusing", description: "Refuses.", schema: refusing, execute: ({ term }) => ({ term }) }))
      .toThrow("Cannot derive a JSON Schema from this fake schema (fake: Custom types cannot be represented in JSON Schema): the model needs one");

    // Only the output side throws: its error is reported.
    const outputRefuses = fakeSchema({ output: () => { throw new Error("Transforms cannot be represented in JSON Schema"); } });
    expect(() => tool({ name: "out", description: "Refuses.", schema: outputRefuses, execute: ({ term }) => ({ term }) }))
      .toThrow("(fake: Transforms cannot be represented in JSON Schema)");

    // The input side throws but the output side works: the tool gets the output schema.
    const fallback = tool({
      name: "fallback",
      description: "Falls back.",
      schema: fakeSchema({ input: () => { throw new Error("no input"); }, output: () => ({ type: "object", title: "output" }) }),
      execute: ({ term }) => ({ term })
    });
    expect(fallback.inputSchema).toEqual({ type: "object", title: "output" });
  });

  it("refuses a Zod schema from a release without Standard JSON Schema support, naming inputSchema", () => {
    const Plain = zod.object({ q: zod.string() });
    if ("jsonSchema" in Plain["~standard"]) return; // A Zod that has the hook derives it; the tests above cover that.
    const build = () => tool({ name: "plain_zod", description: "Plain Zod.", schema: Plain, execute: ({ q }) => ({ q }) });
    expect(build).toThrow(TypeError);
    expect(build).toThrow(
      "Cannot derive a JSON Schema from this zod schema: the model needs one to see the tool's arguments. " +
      'Pass it yourself as inputSchema, for example inputSchema: z.toJSONSchema(schema, { io: "input" }) with Zod 4.'
    );
    // Passing inputSchema keeps such a schema usable.
    const explicit = tool({
      name: "plain_zod_explicit",
      description: "Plain Zod with inputSchema.",
      schema: Plain,
      inputSchema: zod.toJSONSchema(Plain, { io: "input" }) as JsonObject,
      execute: ({ q }) => ({ q })
    });
    expect(explicit.inputSchema).toMatchObject({ type: "object", required: ["q"] });
  });

  it("still rejects bad arguments through the schema's validation when inputSchema was derived", async () => {
    const definition = tool({
      name: "validated",
      description: "Validated.",
      schema: withVendorHook(Search),
      execute: ({ query }) => ({ query })
    });
    const registry = new ToolRegistry({ validateInput: false }).register(definition);

    const bad = await registry.execute("validated", { query: "", callId: "bad-1" }, context);
    expect(bad).toMatchObject({ id: "bad-1", ok: false });
    expect(JSON.stringify(bad)).toContain("$.query");

    const missing = await registry.execute("validated", { callId: "bad-2" }, context);
    expect(missing).toMatchObject({ id: "bad-2", ok: false });

    const good = await registry.execute("validated", { query: "ok", callId: "good-1" }, context);
    expect(good).toMatchObject({ id: "good-1", ok: true, content: { query: "ok" } });
  });

  it("runs the from-langchain.md Zod-only tool: optional and defaulted fields stay out of required", async () => {
    // The page's snippet below is included from this test. Zod 4 releases with Standard JSON Schema support
    // put `~standard.jsonSchema` on every schema; the Zod pinned here lacks it, so `z.object` adds the hook.
    const z = { ...zod, object: ((shape) => withVendorHook(zod.object(shape))) as typeof zod.object };
    // docs:from-langchain-zod-tool:start
    const searchDatabase = tool({
      name: "search_database",
      description: "Search the customer database for records matching the query.",
      schema: z.object({
        query: z.string().describe("Search terms to look for"),
        limit: z.number().int().optional().describe("Maximum number of results to return")
      }),
      execute: ({ query, limit = 10 }) => `Found ${limit} results for '${query}'`
    });
    // docs:from-langchain-zod-tool:end

    expect(searchDatabase.inputSchema.required).toEqual(["query"]);
    expect(searchDatabase.inputSchema).toMatchObject({
      type: "object",
      properties: { query: { type: "string", description: "Search terms to look for" }, limit: { type: "integer" } }
    });
    const registry = new ToolRegistry({ validateInput: true }).register(searchDatabase);
    expect(await registry.execute("search_database", { query: "Ada", callId: "doc-1" }, context))
      .toMatchObject({ ok: true, content: "Found 10 results for 'Ada'" });
    expect(await registry.execute("search_database", { query: "Ada", limit: "3", callId: "doc-2" }, context))
      .toMatchObject({ ok: false });
  });

  it("makes inputSchema optional only in the schema overload", () => {
    const derived = tool({
      name: "typed",
      description: "Typed.",
      schema: withVendorHook(Search),
      execute: ({ query }) => ({ query })
    });
    expectTypeOf(derived).toEqualTypeOf<ToolDefinition<JsonObject, { query: string }>>();

    // These type assertions are checked by an ad hoc `tsc` over this file; the package typecheck excludes tests.
    // The plain overload keeps its own contract: no `schema` and no `inputSchema` is a tool with no arguments.
    const plain = tool({ name: "plain", description: "Plain.", execute: () => ({ ok: true }) });
    expect(plain.inputSchema).toEqual({ type: "object", properties: {}, additionalProperties: false });

    // `execute` input is still inferred from the schema, so a wrong use is a type error. Never called.
    const typeErrors = () => {
      tool({
        name: "wrong",
        description: "Wrong.",
        schema: withVendorHook(Search),
        // @ts-expect-error execute input comes from the schema output, which has no `missing` field.
        execute: ({ missing }) => ({ missing })
      });
      // @ts-expect-error a schema-less tool still needs `execute`.
      tool({ name: "no_execute", description: "No execute." });
    };
    expect(typeErrors).toBeTypeOf("function");
  });
});
