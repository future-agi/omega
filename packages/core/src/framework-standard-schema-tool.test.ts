import { describe, expect, expectTypeOf, it, vi } from "vitest";
import { z } from "zod/v4";
import {
  agent,
  createOmega,
  defineTool,
  tool,
  ToolRegistry,
  type JsonObject,
  type ModelProvider,
  type ModelRequest,
  type OmegaStandardSchemaV1,
  type ToolDefinition,
  type ToolErrorPolicy,
  type ToolExecutionContext
} from "./index.js";

// These pure tools only read runId; no sandbox/memory/learning hooks are used.
const context = { runId: "schema-tools-run" } as ToolExecutionContext;
const amountInput: JsonObject = {
  type: "object",
  properties: { cents: { type: "integer" } },
  required: ["cents"],
  additionalProperties: false
};
const Amount = z.object({ cents: z.number().int() }).strict()
  .transform(({ cents }) => ({ usd: cents / 100 }));

describe("Standard Schema tool builder", () => {
  it("infers execute input from the schema and passes its transformed value without transport callId", async () => {
    const seen: Array<{ usd: number }> = [];
    const definition = tool({
      name: "amount",
      description: "Convert cents.",
      schema: Amount,
      inputSchema: amountInput,
      annotations: { readOnly: true },
      execute(input, ctx) {
        expectTypeOf(input).toEqualTypeOf<{ usd: number }>();
        expectTypeOf(ctx).toEqualTypeOf<ToolExecutionContext>();
        seen.push(input);
        return { usd: input.usd, runId: ctx.runId };
      }
    });
    expectTypeOf(definition).toEqualTypeOf<ToolDefinition<JsonObject, { usd: number; runId: string }>>();
    const registry = new ToolRegistry({ validateInput: true }).register(definition);
    const raw = Object.freeze({ cents: 4250, callId: "amount-1" });

    const result = await registry.execute("amount", raw, context);

    expect(result).toMatchObject({ id: "amount-1", ok: true, content: { usd: 42.5, runId: context.runId } });
    expect(seen).toEqual([{ usd: 42.5 }]);
    expect(raw).toEqual({ cents: 4250, callId: "amount-1" });
    expect(registry.schemas()).toEqual([{
      name: "amount", description: "Convert cents.", inputSchema: amountInput,
      metadata: { annotations: { readOnly: true } }
    }]);
  });

  it("awaits an async Standard Schema and infers a non-JSON transformed input", async () => {
    const validate = vi.fn(async () => ({ value: new Date("2024-01-02T00:00:00.000Z") }));
    const schema: OmegaStandardSchemaV1<unknown, Date> = {
      "~standard": { version: 1, vendor: "fixture", validate }
    };
    const definition = tool({
      name: "date", description: "Read a transformed date.", schema,
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      execute(input) {
        expectTypeOf(input).toEqualTypeOf<Date>();
        return input instanceof Date ? input.getUTCFullYear() : -1;
      }
    });
    const registry = new ToolRegistry().register(definition);

    expect(await registry.execute("date", { callId: "date-1" }, context)).toMatchObject({ ok: true, content: 2024 });
    expect(validate).toHaveBeenCalledTimes(1);
    expect(validate).toHaveBeenCalledWith({});
  });

  it.each(["return", "raise", "selector"] as const)("returns refinement feedback without execute under %s error policy", async (policy) => {
    const execute = vi.fn(() => "must not run");
    const select = vi.fn(() => "raise" as const);
    const toolErrors: ToolErrorPolicy = policy === "selector" ? select : policy;
    const schema = z.object({ cents: z.number() }).refine(({ cents }) => cents > 0, {
      message: "must be positive", path: ["cents"]
    });
    const registry = new ToolRegistry({ validateInput: true, toolErrors }).register(tool({
      name: "positive", description: "Require positive cents.", schema, inputSchema: amountInput, execute
    }));

    const result = await registry.execute("positive", { cents: -1, callId: "positive-1" }, context);

    expect(result).toEqual({
      id: "positive-1", name: "positive", ok: false, content: null,
      error: "Invalid input for positive: $.cents: must be positive. Fix the arguments and call the tool again."
    });
    expect(execute).not.toHaveBeenCalled();
    expect(select).not.toHaveBeenCalled();
  });

  it("sends schema feedback to the model and accepts its repaired arguments", async () => {
    const requests: ModelRequest[] = [];
    const seen: number[] = [];
    const schema = z.object({ cents: z.number() }).refine(({ cents }) => cents > 0, {
      message: "must be positive", path: ["cents"]
    }).transform(({ cents }) => ({ usd: cents / 100 }));
    const definition = tool({
      name: "positive", description: "Require positive cents.", schema, inputSchema: amountInput,
      execute(input) { seen.push(input.usd); return input.usd; }
    });
    const model: ModelProvider = {
      id: "schema-repair", supports: ["text"],
      async generate(request) {
        requests.push(request);
        if (requests.length <= 2) return {
          content: "", toolCalls: [{ id: `call-${requests.length}`, name: "positive", arguments: { cents: requests.length === 1 ? -1 : 4250 } }]
        };
        return { content: "Converted." };
      }
    };
    const app = createOmega({
      providers: [model],
      agents: [agent({ name: "Converter", instructions: "Convert cents with the tool.", model: model.id, tools: [definition] })]
    });

    const result = await app.run("Convert cents.");

    expect(result.toolResults[0]).toMatchObject({ ok: false, error: expect.stringContaining("Invalid input for positive: $.cents: must be positive") });
    expect(result.toolResults[1]).toMatchObject({ ok: true, content: 42.5 });
    expect(seen).toEqual([42.5]);
    expect(requests[0]?.tools?.find((entry) => entry.name === "positive")?.inputSchema).toEqual(amountInput);
    expect(requests[1]?.messages.find((entry) => entry.role === "tool")?.content).toContain("Fix the arguments and call the tool again.");
    expect(result.content).toBe("Converted.");
  });

  it("keeps schema refusal feedback when a validator reports an empty issue list", async () => {
    const execute = vi.fn(() => null);
    const schema: OmegaStandardSchemaV1<unknown, JsonObject> = {
      "~standard": { version: 1, vendor: "fixture", validate: () => ({ issues: [] }) }
    };
    const registry = new ToolRegistry().register(tool({ name: "refuse", description: "Refuse.", inputSchema: {}, schema, execute }));

    expect(await registry.execute("refuse", {}, context)).toEqual({
      id: "refuse_invalid", name: "refuse", ok: false, content: null,
      error: "Invalid input for refuse: $: the schema refused the value. Fix the arguments and call the tool again."
    });
    expect(execute).not.toHaveBeenCalled();
  });

  it("retains JSON Schema validation before the Standard Schema and execute", async () => {
    const validate = vi.fn(() => ({ value: { usd: 1 } }));
    const execute = vi.fn(() => 1);
    const registry = new ToolRegistry({ validateInput: true }).register(tool({
      name: "json-first", description: "Check JSON first.", inputSchema: amountInput,
      schema: { "~standard": { version: 1, vendor: "fixture", validate } }, execute
    }));

    expect(await registry.execute("json-first", { cents: "wrong" }, context)).toMatchObject({
      ok: false, error: expect.stringContaining("Invalid input for json-first:")
    });
    expect(validate).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
  });

  it("keeps validator exceptions distinct from invalid arguments and honors raise", async () => {
    const failure = new Error("validator unavailable");
    const execute = vi.fn(() => null);
    const schema: OmegaStandardSchemaV1<unknown, JsonObject> = {
      "~standard": { version: 1, vendor: "fixture", validate: async () => { throw failure; } }
    };
    const registry = new ToolRegistry({ toolErrors: "raise" }).register(tool({
      name: "broken", description: "Broken validator.", inputSchema: {}, schema, execute
    }));

    await expect(registry.execute("broken", {}, context)).rejects.toBe(failure);
    expect(execute).not.toHaveBeenCalled();
  });

  it("does not enter execute after cancellation while async schema validation is pending", async () => {
    const controller = new AbortController();
    const execute = vi.fn(() => "must not run");
    const schema: OmegaStandardSchemaV1<unknown, JsonObject> = {
      "~standard": {
        version: 1, vendor: "fixture",
        async validate() { controller.abort(new Error("cancelled")); return { value: {} }; }
      }
    };
    const registry = new ToolRegistry().register(tool({ name: "cancel", description: "Cancel.", schema, inputSchema: {}, execute }));

    expect(await registry.execute("cancel", {}, { ...context, signal: controller.signal })).toMatchObject({ ok: false, error: "cancelled" });
    expect(execute).not.toHaveBeenCalled();
  });

  it("leaves defineTool identity and existing shorthand and generic tool usage unchanged", async () => {
    const definition: ToolDefinition<{ cents: number }, number> = {
      name: "legacy", description: "Legacy.", inputSchema: amountInput, execute: ({ cents }) => cents
    };
    expect(defineTool(definition)).toBe(definition);
    const shorthand = tool({ name: "shorthand", description: "Shorthand.", inputSchema: { cents: "number" }, execute: ({ cents }: { cents: number }) => cents });
    const generic = tool<{ cents: number }, number>({ name: "generic", description: "Generic.", inputSchema: amountInput, execute: ({ cents }) => cents });
    expectTypeOf(shorthand).toEqualTypeOf<ToolDefinition<{ cents: number }, number>>();
    expectTypeOf(generic).toEqualTypeOf<ToolDefinition<{ cents: number }, number>>();
    const empty = tool({
      name: "empty", description: "Default empty schema.",
      execute(input) { expectTypeOf(input).toEqualTypeOf<JsonObject>(); return "pong"; }
    });
    const registry = new ToolRegistry({ validateInput: true }).register(defineTool(definition)).register(shorthand).register(generic).register(empty);
    for (const name of ["legacy", "shorthand", "generic"]) {
      expect(await registry.execute(name, { cents: 7 }, context)).toMatchObject({ ok: true, content: 7 });
    }
    expect(await registry.execute("empty", {}, context)).toMatchObject({ ok: true, content: "pong" });
    expect(await registry.execute("shorthand", { cents: "wrong" }, context)).toMatchObject({ ok: false, error: expect.stringContaining("Invalid input for shorthand:") });
  });

  it("keeps a JSON-Schema tool plain when an optional schema field is undefined", async () => {
    const builder: Record<string, unknown> = { schema: undefined };
    const withInput = tool({ name: "plain_input", description: "Plain.", inputSchema: amountInput, execute: () => "ok", ...builder } as never);
    const withDefault = tool({ name: "plain_default", description: "Plain.", execute: () => "ok", ...builder } as never);
    const registry = new ToolRegistry({ validateInput: true }).register(withInput).register(withDefault);
    expect(await registry.execute("plain_input", { cents: 5 }, context)).toMatchObject({ ok: true, content: "ok" });
    expect(await registry.execute("plain_default", {}, context)).toMatchObject({ ok: true, content: "ok" });
    expect(Object.hasOwn(withDefault, "schema")).toBe(false);
  });
});
