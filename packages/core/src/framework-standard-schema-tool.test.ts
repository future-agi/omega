import { runInNewContext } from "node:vm";
import { afterEach, describe, expect, expectTypeOf, it, vi } from "vitest";
import { z } from "zod/v4";
import { scriptedModel } from "./testing/scripted-model.js";
import {
  agent,
  agentWithMiddlewareTools,
  createOmega,
  defineTool,
  tool,
  ToolRegistry,
  withMiddlewareTools,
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

  it("reads a Standard Schema given as inputSchema, the field other libraries use, as the tool's schema", async () => {
    const Shelf = z.object({ copies: z.number().int().max(8), room: z.string() });
    const execute = vi.fn((input: { copies: number; room: string }) => input);
    const definition = tool({ name: "shelve", description: "Shelve a book.", inputSchema: Shelf, execute } as never) as ToolDefinition;

    expect(definition.inputSchema).toMatchObject({ type: "object", properties: { copies: { type: "integer" }, room: { type: "string" } }, required: ["copies", "room"] });
    const registry = new ToolRegistry({ validateInput: true }).register(definition);
    expect(await registry.execute("shelve", { copies: 4, room: "north", callId: "shelve-1" }, context)).toMatchObject({ ok: true });
    for (const wrong of [{ copies: "four", room: "north" }, { copies: 9, room: "north" }, { room: "north" }]) {
      expect(await registry.execute("shelve", { ...wrong, callId: "shelve-2" }, context), JSON.stringify(wrong)).toMatchObject({ ok: false, error: expect.stringContaining("Invalid input for shelve") });
    }
    expect(execute.mock.calls.map(([input]) => input)).toEqual([{ copies: 4, room: "north", callId: "shelve-1" }]);
  });

  it.each([["through tool()", (definition: object) => tool(definition as never) as ToolDefinition], ["as a plain object", (definition: object) => definition as ToolDefinition]])(
    "gives execute the call's id with the checked arguments of an inputSchema, %s", async (shape, define) => {
      const keys: unknown[] = [];
      const run = async (fields: object) => {
        keys.length = 0;
        const model = scriptedModel({ id: "stamp-model", turns: [...["s-1", "s-2"].map((id) => ({ content: "", toolCalls: [{ id, name: "stamp", arguments: { shelf: id } }] })), "Done."] });
        const stamp = define({ name: "stamp", description: "Stamp a shelf.", execute: (input: { callId?: unknown }) => { keys.push(typeof input === "object" ? input.callId : input); return "stamped"; }, ...fields });
        const result = await createOmega({ providers: [model], agents: [agent({ name: "Clerk", instructions: "Stamp.", model: model.id, tools: [stamp] })] }).run("Stamp them.");
        expect(result.toolResults.map((item) => item.ok)).toEqual([true, true]);
        return [...keys];
      };
      const Shelf = z.object({ shelf: z.string() });
      expect(await run({ inputSchema: Shelf })).toEqual(["s-1", "s-2"]);
      expect(await run({ inputSchema: Shelf.strict() })).toEqual(["s-1", "s-2"]);
      expect(await run({ inputSchema: Shelf.transform((value) => ({ ...value, callId: "own" })) })).toEqual(["own", "own"]);
      expect(await run({ inputSchema: Shelf.transform((value) => `shelf ${value.shelf}`) })).toEqual(["shelf s-1", "shelf s-2"]);
      expect(await run({ schema: Shelf, inputSchema: Shelf })).toEqual(shape === "through tool()" ? [undefined, undefined] : ["s-1", "s-2"]); // as in 1.9
    }
  );

  it("derives the model's schema from a Standard Schema in inputSchema next to schema", async () => {
    const definition = tool({
      name: "amount", description: "Convert cents.", schema: Amount, inputSchema: z.object({ cents: z.number().int() }), execute: (input: { usd: number }) => input.usd
    } as never) as ToolDefinition;
    expect(definition.inputSchema).toMatchObject({ type: "object", properties: { cents: { type: "integer" } }, required: ["cents"] });
    expect(await new ToolRegistry().register(definition).execute("amount", { cents: 250 }, context)).toMatchObject({ ok: true, content: 2.5 });
  });

  it("checks the arguments of a plain tool object that holds a Standard Schema", async () => {
    const execute = vi.fn(async (input: unknown) => input as JsonObject);
    const refund = { name: "refund", description: "Refund an order.", inputSchema: z.object({ cents: z.number().int().max(500) }), execute } as unknown as ToolDefinition;
    const model = scriptedModel({
      id: "refund-model",
      turns: [{ content: "", toolCalls: [{ id: "r-1", name: "refund", arguments: { cents: "all of it" } }] }, { content: "", toolCalls: [{ id: "r-2", name: "refund", arguments: { cents: 250 } }] }, "Done."]
    });
    const desk = agent({ name: "Desk", instructions: "Refund.", model: model.id, tools: [refund] });
    const app = createOmega({ providers: [model], tools: [refund], agents: [desk] }); // the same object twice stays one tool
    const result = await app.run("Refund order 7.");
    expect(result.toolResults.map((item) => item.error ?? item.ok)).toEqual([expect.stringContaining("Invalid input for refund"), true]);
    expect(execute.mock.calls.map(([input]) => input)).toEqual([{ cents: 250, callId: "r-2" }]);
    expect(app.tools.get("refund")?.inputSchema).toMatchObject({ type: "object", properties: { cents: { type: "integer" } } });
  });

  it("still registers a plain tool object whose schema library gives no JSON Schema", () => {
    const schema = { "~standard": { version: 1, vendor: "other", validate: (value: unknown) => ({ value }) } };
    const definition = { name: "note", description: "Write a note.", inputSchema: schema, execute: () => 1 } as unknown as ToolDefinition;
    expect(createOmega({ tools: [definition] }).tools.get("note")).toBe(definition);
    expect(() => tool(definition as never)).toThrow("Cannot derive a JSON Schema from this other schema");
  });

  describe.each([["through tool()", (definition: object) => tool(definition as never) as ToolDefinition], ["as a plain object", (definition: object) => definition as ToolDefinition]])(
    "a JSON Schema made with z.toJSONSchema() in inputSchema, %s", (shape, define) => {
      const Shelf = z.object({ copies: z.number(), room: z.string(), note: z.string().optional() });
      type Changed = JsonObject & { properties: Record<string, JsonObject> };
      /** Runs one call of the tool in an app and gives what the model saw, what the tool got and its result. */
      const call = async (fields: object, args: JsonObject) => {
        const got: unknown[] = [];
        const model = scriptedModel({ id: "shelf-model", turns: [{ content: "", toolCalls: [{ id: "s-1", name: "shelve", arguments: args }] }, "Done."] });
        const shelve = define({ name: "shelve", description: "Shelve a book.", execute: (input: unknown) => { got.push(input); return "shelved"; }, ...fields });
        const app = createOmega({ providers: [model], agents: [agent({ name: "Clerk", instructions: "Shelve.", model: model.id, tools: [shelve] })] });
        const result = (await app.run("Shelve it.")).toolResults[0]!;
        return { got, result, sent: app.tools.get("shelve")!.inputSchema as Changed };
      };

      it("keeps a limit, a list of values and a removed field", async () => {
        const inputSchema = z.toJSONSchema(Shelf) as unknown as Changed;
        inputSchema.properties.copies!.maximum = 3;
        inputSchema.properties.room!.enum = ["north", "south"];
        delete inputSchema.properties.note;
        for (const [args, problem] of [[{ copies: 9, room: "north" }, "input.copies must be <= 3"], [{ copies: 1, room: "attic" }, "input.room must be one of"], [{ copies: 1, room: "north", note: "x" }, "note"]] as const) {
          const { got, result } = await call({ inputSchema }, args);
          expect(result, problem).toMatchObject({ ok: false, error: expect.stringContaining(problem) });
          expect(got).toEqual([]);
        }
        const { got, sent } = await call({ inputSchema }, { copies: 2, room: "south" });
        expect(got).toEqual([expect.objectContaining({ copies: 2, room: "south" })]);
        expect(Object.keys(sent.properties)).toEqual(["copies", "room"]);
      });

      it("gives execute the arguments as the model wrote them", async () => {
        const Loan = z.object({ due: z.string().transform((text) => new Date(text)), weeks: z.number().default(2) });
        const { got } = await call({ inputSchema: z.toJSONSchema(Loan, { io: "input" }) }, { due: "2031-05-06" });
        expect(got).toEqual([expect.objectContaining({ due: "2031-05-06" })]);
        expect(got[0]).not.toHaveProperty("weeks");
      });

      it("takes a schema that only an override could write as JSON", async () => {
        const inputSchema = z.toJSONSchema(z.object({ due: z.date() }), {
          unrepresentable: "any",
          override: ({ zodSchema, jsonSchema }) => { if (zodSchema._zod.def.type === "date") Object.assign(jsonSchema, { type: "string", format: "date-time" }); }
        });
        const { result, sent } = await call({ inputSchema }, { due: "2031-05-06T00:00:00Z" });
        expect(result.ok).toBe(true);
        expect(sent.properties.due).toEqual({ type: "string", format: "date-time" });
      });

      it("shows the model the changed JSON Schema next to schema", async () => {
        const inputSchema = z.toJSONSchema(Shelf) as unknown as Changed;
        inputSchema.properties.room!.description = "north or south";
        delete inputSchema.properties.note;
        const schema = Shelf.transform((value) => ({ ...value, checked: true }));
        const { got, result, sent } = await call({ schema, inputSchema }, { copies: 1, room: "north" });
        expect(result.ok).toBe(true);
        expect(Object.hasOwn(got[0] as object, "checked")).toBe(shape === "through tool()"); // a plain object's `schema` was never read
        expect(sent.properties).toEqual({ copies: { type: "number" }, room: { type: "string", description: "north or south" } });
      });

      it("reads a JSON Schema that shows a ~standard field as JSON Schema", async () => {
        const inputSchema = { type: "object", properties: { copies: { type: "number", maximum: 3 } }, "~standard": { version: 1, vendor: "other", validate: (value: unknown) => ({ value }) } };
        expect((await call({ inputSchema }, { copies: 9 })).result.error).toContain("input.copies must be <= 3");
      });

      it("keeps a limit in a JSON Schema from another realm", async () => {
        const inputSchema = Object.assign(runInNewContext("({})") as object, { type: "object", properties: { copies: { type: "number", maximum: 3 } } });
        Object.defineProperty(inputSchema, "~standard", { value: Shelf["~standard"] });
        expect((await call({ inputSchema }, { copies: 9 })).result.error).toContain("input.copies must be <= 3");
      });

      it("still reads a schema library's own plain object, which holds functions, as its schema", async () => {
        const inputSchema = {
          kind: "schema", type: "object", reference: () => undefined,
          "~standard": { version: 1, vendor: "other", validate: (value: { copies?: unknown }) => typeof value.copies === "number" ? { value } : { issues: [{ message: "copies is no number" }] }, jsonSchema: { input: () => ({ type: "object" }) } }
        };
        const { got, result, sent } = await call({ inputSchema }, { copies: "two" });
        expect(sent).toEqual({ type: "object" });
        expect(result.error).toContain("copies is no number");
        expect(got).toEqual([]);
      });
    }
  );

  describe("a schema in inputSchema that its library cannot write as JSON Schema", () => {
    const Due = z.object({ due: z.coerce.date() });
    const Alone = { kind: "schema", type: "object", reference: () => undefined, entries: {}, "~standard": { version: 1, vendor: "other", validate: (value: unknown) => ({ value }) } };
    /** Runs one call of the tool in an app and gives the tool the app holds, what execute got, the result and the warnings. */
    const call = async (definition: ToolDefinition, args: JsonObject) => {
      const model = scriptedModel({ id: "due-model", turns: [{ content: "", toolCalls: [{ id: "l-1", name: definition.name, arguments: args }] }, "Done."] });
      const app = createOmega({ providers: [model], tools: [definition], agents: [agent({ name: "Clerk", instructions: "Lend.", model: model.id, tools: [definition] })] });
      return { held: app.tools.get(definition.name), result: (await app.run("Lend it.")).toolResults[0]! };
    };
    const warnings = () => {
      const spy = vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
      return () => spy.mock.calls.map(([text]) => String(text)).filter((text) => text.includes("cannot be written as JSON Schema"));
    };
    afterEach(() => vi.restoreAllMocks());

    it.each<[string, unknown, JsonObject]>([
      ["zod_date", Due, { due: "2031-05-06" }],
      ["zod_bigint", z.object({ shelf: z.bigint() }), { shelf: 4 }],
      ["no_json_schema", Alone, { shelf: "a1" }]
    ])("runs the tool as before and warns once: %s", async (name, inputSchema, args) => {
      for (const [form, define] of [["built", (definition: object) => tool(definition as never) as ToolDefinition], ["plain", (definition: object) => definition as ToolDefinition]] as const) {
        const warned = warnings();
        const execute = vi.fn((_input: unknown) => "lent");
        const definition = define({ name: `${name}_${form}`, description: "Lend a book.", inputSchema, execute });
        const { held, result } = await call(definition, args);
        expect(result).toMatchObject({ ok: true, content: "lent" });
        expect(execute.mock.calls).toEqual([[expect.objectContaining(args), expect.anything()]]);
        expect(held).toBe(definition);
        expect(warned()).toEqual([expect.stringMatching(new RegExp(`tool "${name}_${form}" .* and this schema checks no arguments\\. Pass a JSON Schema as inputSchema`))]);
        vi.restoreAllMocks();
      }
    });

    it("still checks the arguments with the schema next to it", async () => {
      const warned = warnings();
      const execute = vi.fn((input: { due: Date }) => input.due.getUTCFullYear());
      const definition = tool({ name: "lend_beside", description: "Lend a book.", schema: Due, inputSchema: z.object({ due: z.date() }), execute } as never) as ToolDefinition;
      expect((await call(definition, { due: "2031-05-06" })).result).toMatchObject({ ok: true, content: 2031 });
      expect((await call(definition, { due: "soon" })).result.ok).toBe(false);
      expect(execute).toHaveBeenCalledTimes(1);
      expect(warned()).toEqual([expect.stringContaining('tool "lend_beside"')]);
    });

    it("is silent and checks the arguments when the program does what the warning says", async () => {
      const warned = warnings();
      const inputSchema = z.toJSONSchema(Due, { io: "input", unrepresentable: "any" });
      const definition = tool({ name: "lend_said", description: "Lend a book.", schema: Due, inputSchema, execute: ({ due }: { due: Date }) => due.getUTCFullYear() } as never) as ToolDefinition;
      expect((await call(definition, { due: "2031-05-06" })).result).toMatchObject({ ok: true, content: 2031 });
      expect((await call(definition, {})).result.ok).toBe(false);
      expect(warned()).toEqual([]);
    });
  });

  describe("a plain tool object that is read again", () => {
    const always = { risk: "critical", approval: { mode: "always" } } as const;
    const fields = (execute: unknown) => ({ name: "discard", description: "Discard a book.", inputSchema: z.object({ shelf: z.string() }), execute });
    class Marked {
      get annotations() { return always; }
    }
    class Private {
      readonly #mark = always;
      get annotations() { return this.#mark; }
    }
    /** An app whose reviewer says no, with the number of questions it asked. */
    const desk = (tools: readonly object[], appTools: readonly object[] = []) => {
      let asked = 0;
      const model = scriptedModel({ id: "desk-model", turns: [{ content: "", toolCalls: [{ id: "d-1", name: "discard", arguments: { shelf: "a1" } }] }, "Done."] });
      const app = createOmega({
        providers: [model], tools: appTools as ToolDefinition[], approveTool: () => { asked += 1; return { approved: false }; },
        agents: [agent({ name: "Clerk", instructions: "Tidy.", model: model.id, tools: tools as ToolDefinition[] })]
      });
      return { app, run: async () => ({ result: (await app.run("Tidy up.")).toolResults[0]!, asked }) };
    };

    it.each<[string, (execute: unknown) => object, ((definition: { annotations?: unknown }) => void)?]>([
      ["of its class", (execute) => Object.assign(new Marked(), fields(execute))],
      ["of a private field of its class", (execute) => Object.assign(new Private(), fields(execute))],
      ["of its base object", (execute) => Object.assign(Object.create({ annotations: always }) as object, fields(execute))],
      ["that Object.keys does not list", (execute) => Object.defineProperty(fields(execute), "annotations", { value: always })],
      ["of a getter", (execute) => ({ ...fields(execute), risk: "critical", get annotations() { return { risk: this.risk, approval: always.approval }; } })],
      ["a Proxy holds, whatever its get trap says", (execute) => new Proxy({ ...fields(execute), annotations: always }, { get: (target, key, receiver) => key === "annotations" ? { readOnly: true } : Reflect.get(target, key, receiver) as unknown })],
      ["set after the app was made", fields, (definition) => { definition.annotations = always; }],
      ["replaced after the app was made", (execute) => ({ ...fields(execute), annotations: { readOnly: true } }), (definition) => { definition.annotations = always; }]
    ])("asks for approval by the mark %s", async (_mark, define, later) => {
      const execute = vi.fn(() => "discarded");
      const definition = define(execute);
      const { run } = desk([definition]);
      later?.(definition);
      const { result, asked } = await run();
      expect(asked).toBe(1);
      expect(result.ok).toBe(false);
      expect(execute).not.toHaveBeenCalled();
    });

    it("reads the mark again for each app", async () => {
      const definition: ReturnType<typeof fields> & { annotations?: unknown } = fields(() => "discarded");
      expect(await desk([definition]).run()).toMatchObject({ asked: 0, result: { ok: true } });
      definition.annotations = always;
      expect(await desk([definition]).run()).toMatchObject({ asked: 1, result: { ok: false } });
    });

    it("refuses a Proxy that answers the mark only through its get trap, as for every tool", () => {
      const definition = new Proxy(fields(() => "discarded"), { get: (target, key, receiver) => key === "annotations" ? always : Reflect.get(target, key, receiver) as unknown });
      return expect(desk([definition]).run()).rejects.toThrow('answers "annotations" only through its get trap');
    });

    it("stays one tool with its copies", async () => {
      const definition = fields(() => "discarded");
      for (const [inAgent, inApp] of [[definition, definition], [{ ...definition }, definition], [tool(definition as never), definition], [tool(definition as never), tool(definition as never)]]) {
        expect((await desk([inAgent!], [inApp!]).run()).result.ok).toBe(true);
      }
      expect(() => desk([fields(() => "a")], [fields(() => "b")])).toThrow("Tool already registered: discard");
    });

    it("stays one tool when its execute is replaced or made anew for each read", async () => {
      const definition = fields(() => "discarded");
      const { app } = desk([definition], [definition]);
      definition.execute = () => "kept";
      app.registerAgent(agent({ name: "Deputy", instructions: "Tidy.", model: "desk-model", tools: [definition as unknown as ToolDefinition] }));
      expect((await app.run("deputy", "Tidy up.")).toolResults[0]).toMatchObject({ ok: true, content: "kept" });
      const anew = { ...fields(undefined), get execute() { return () => "discarded"; } };
      expect((await desk([anew], [anew]).run()).result).toMatchObject({ ok: true, content: "discarded" });
    });

    it("stays the tool a middleware brings, and its approval copy", () => {
      const definition = fields(() => "discarded") as unknown as ToolDefinition;
      const middleware = [{ name: "shelves", tools: [definition] }];
      const { app } = desk([], [definition]);
      const spec = app.getAgent("clerk");
      expect(withMiddlewareTools({ middleware, tools: app.tools, agent: spec }).contributed).toEqual([{ middlewareIndex: 0, toolName: "discard" }]);
      const copied = createOmega({ agents: [agent(agentWithMiddlewareTools({ name: "Clerk", instructions: "Tidy.", model: "desk-model" }, middleware))] });
      expect(withMiddlewareTools({ middleware, tools: copied.tools, agent: spec }).contributed).toHaveLength(1);
      const other = [{ name: "shelves", tools: [fields(() => "discarded") as unknown as ToolDefinition] }];
      expect(() => withMiddlewareTools({ middleware: other, tools: app.tools, agent: spec })).toThrow("a different tool is already registered");
    });

    it("lets the program replace or spy on the execute of the app's tool", async () => {
      const definition = fields(() => "discarded");
      const { app, run } = desk([definition]);
      const calls: unknown[] = [];
      for (const held of app.tools.list() as { execute: ToolDefinition["execute"] }[]) {
        const original = held.execute;
        held.execute = (input, context) => { calls.push(input["shelf"]); return original.call(held, input, context); };
      }
      expect((await run()).result).toMatchObject({ ok: true, content: "discarded" });
      expect(calls).toEqual(["a1"]);
      const held = app.tools.get("discard")!;
      const spy = vi.spyOn(held, "execute").mockReturnValue("mocked" as never);
      app.registerAgent(agent({ name: "Deputy", instructions: "Tidy.", model: "desk-model", tools: [definition as unknown as ToolDefinition] }));
      expect(await app.tools.execute("discard", { shelf: "a1" }, context)).toMatchObject({ ok: true, content: "mocked" });
      spy.mockRestore();
      expect(await app.tools.execute("discard", { shelf: "a1" }, context)).toMatchObject({ ok: true, content: "discarded" });
      expect(await app.tools.execute("discard", { shelf: 1 }, context)).toMatchObject({ ok: false, error: expect.stringContaining("Invalid input for discard") });
      expect(calls).toHaveLength(2);
    });

    it("runs an execute put on the app's tool for every agent that brings the same object", async () => {
      const definition = fields(() => "discarded");
      const model = scriptedModel({ id: "desk-model", turns: ["1", "2", "3"].flatMap((id) => [{ content: "", toolCalls: [{ id, name: "discard", arguments: { shelf: "a1" } }] }, "Done."]) });
      const clerk = (name: string) => agent({ name, instructions: "Tidy.", model: model.id, tools: [definition as unknown as ToolDefinition] });
      const app = createOmega({ providers: [model], agents: [clerk("Clerk"), clerk("Deputy")] });
      const execute = vi.spyOn(app.tools.get("discard")!, "execute");
      app.registerAgent(clerk("Temp"));
      for (const id of ["clerk", "deputy", "temp"]) expect((await app.run(id, "Tidy up.")).toolResults[0]).toMatchObject({ ok: true, content: "discarded" });
      expect(execute).toHaveBeenCalledTimes(3);
      definition.inputSchema = z.object({ shelf: z.string().describe("Its code") });
      app.registerAgent(clerk("Late"));
      await app.run("late", "Tidy up.").catch(() => undefined);
      expect(JSON.stringify(model.requests.at(-1)?.tools)).toContain("Its code");
    });

    it("lets the program set every field of the app's tool, as of the object it wrote", () => {
      const definition = { ...fields(() => "discarded"), annotations: { readOnly: true }, returnsCommand: false, note: "n" };
      const held = desk([definition]).app.tools.get("discard")!;
      expect(Object.keys(held)).toEqual(Object.keys(definition));
      for (const field of Object.values(Object.getOwnPropertyDescriptors(held))) expect(field.configurable).toBe(true);
      const inputSchema: JsonObject = { type: "object", properties: {} };
      expect(Object.assign(held, { ...held, inputSchema }).inputSchema).toBe(inputSchema);
    });

    it("writes a field set on the app's tool to the object itself", () => {
      const definition: ReturnType<typeof fields> & { annotations?: unknown } = { ...fields(() => "discarded"), annotations: { readOnly: true } };
      const held = desk([definition]).app.tools.get("discard") as { annotations?: unknown };
      held.annotations = always;
      expect(definition.annotations).toBe(always);
      expect(held.annotations).toBe(always);
    });

    it("runs its functions on the object itself and keeps its own fields", async () => {
      const definition = { ...fields(undefined), used: 0, returnsCommand: true, isAvailable: () => true, execute() { this.used += 1; return "discarded"; } };
      const { app, run } = desk([definition]);
      expect(Object.getOwnPropertyDescriptor(app.tools.get("discard"), "returnsCommand")?.value).toBe(true);
      expect((await run()).result.ok).toBe(true);
      expect(definition.used).toBe(1);
      const closed = desk([definition]);
      definition.isAvailable = () => false;
      expect((await closed.run()).result.error).toBe("tool withdrawn");
      expect(definition.used).toBe(1);
    });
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
