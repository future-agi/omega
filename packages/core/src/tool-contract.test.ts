import { describe, expect, it } from "vitest";
import { validateAgainstSchema, formatSchemaErrors, ToolRegistry, tool, type JsonObject, type JsonValue, type ToolExecutionContext } from "./index.js";

const ticketSchema: JsonObject = {
  type: "object", properties: { ticketId: { type: "string" } }, required: ["ticketId"], additionalProperties: false
};

const schema = {
  type: "object",
  properties: {
    item: { type: "string" },
    count: { type: "integer", minimum: 1 },
    mode: { type: "string", enum: ["dev", "prod"] },
    tags: { type: "array", items: { type: "string" }, minItems: 1 }
  },
  required: ["item", "count"],
  additionalProperties: false
};

describe("validateAgainstSchema (dependency-free tool-input validation)", () => {
  describe("explicit reference roots", () => {
    const fragment: JsonObject = { $ref: "#/$defs/Ticket" };
    const root: JsonObject = { $defs: { Ticket: { type: "string" } } };

    it.each(["inherited descriptor trap", "throwing descriptor", "trap-only root", "throwing getter"] as const)(
      "fails closed for an unreadable explicit root (%s)", (mode) => {
        const options = mode === "throwing getter"
          ? { get root(): JsonObject { throw new Error("private-root-error"); } }
          : new Proxy({ root }, mode === "throwing descriptor"
            ? { getOwnPropertyDescriptor() { throw new Error("private-root-error"); } }
            : mode === "trap-only root"
              ? { getOwnPropertyDescriptor() { return undefined; } }
              : {});
        const original = Object.getOwnPropertyDescriptor(Object.prototype, "getOwnPropertyDescriptor");
        let result;
        try {
          if (mode === "inherited descriptor trap") {
            Object.defineProperty(Object.prototype, "getOwnPropertyDescriptor", { configurable: true, value: undefined });
          }
          result = validateAgainstSchema(7, fragment, options);
        } finally {
          if (original === undefined) Reflect.deleteProperty(Object.prototype, "getOwnPropertyDescriptor");
          else Object.defineProperty(Object.prototype, "getOwnPropertyDescriptor", original);
        }
        expect(result).toEqual({ valid: false, errors: [{ path: "", message: "schema could not be read safely" }] });
      }
    );

    it("preserves absent, transparent, hidden-get and receiver-sensitive explicit roots", () => {
      expect(validateAgainstSchema(7, fragment).valid).toBe(true); // an unresolved reference is still skipped
      for (const options of [new Proxy({ root }, {}), new Proxy({ root }, { get() { return undefined; } })]) {
        expect(validateAgainstSchema(7, fragment, options).valid).toBe(false);
        expect(validateAgainstSchema("ticket-7", fragment, options).valid).toBe(true);
      }
      let reads = 0;
      const options = { get root() { expect(this).toBe(options); reads += 1; return root; } };
      expect(validateAgainstSchema(7, fragment, options).valid).toBe(false);
      expect(reads).toBe(1);
    });
  });

  it("accepts a well-formed input", () => {
    const r = validateAgainstSchema({ item: "widget", count: 2, mode: "dev", tags: ["a"] }, schema);
    expect(r.valid).toBe(true);
    expect(r.errors).toEqual([]);
  });

  it("flags missing required fields", () => {
    const r = validateAgainstSchema({ mode: "dev" }, schema);
    expect(r.valid).toBe(false);
    const paths = r.errors.map((e) => e.path);
    expect(paths).toContain("/item");
    expect(paths).toContain("/count");
  });

  it("flags wrong types (model-repairable message)", () => {
    const r = validateAgainstSchema({ item: "x", count: "two" }, schema);
    expect(r.valid).toBe(false);
    expect(formatSchemaErrors(r.errors)).toContain("count must be a integer");
  });

  it("flags non-integer numbers, out-of-range, and bad enums", () => {
    expect(validateAgainstSchema({ item: "x", count: 1.5 }, schema).valid).toBe(false); // not integer
    expect(validateAgainstSchema({ item: "x", count: 0 }, schema).valid).toBe(false); // < minimum
    const r = validateAgainstSchema({ item: "x", count: 1, mode: "staging" }, schema);
    expect(formatSchemaErrors(r.errors)).toContain('mode must be one of "dev", "prod"');
  });

  it("enforces primitive and structural const values", () => {
    const boundSchema = {
      type: "object",
      properties: {
        generationToken: { type: "string", const: "generation-7" },
        enabled: { type: "boolean", const: false },
        contract: { const: { sourceRepresentation: true, expectedPeriodCount: 12 } }
      },
      required: ["generationToken", "enabled", "contract"]
    };

    expect(validateAgainstSchema({
      generationToken: "generation-7",
      enabled: false,
      contract: { expectedPeriodCount: 12, sourceRepresentation: true }
    }, boundSchema).valid).toBe(true);

    const mismatch = validateAgainstSchema({
      generationToken: "stale-generation",
      enabled: true,
      contract: { sourceRepresentation: true, expectedPeriodCount: 11 }
    }, boundSchema);
    expect(mismatch.valid).toBe(false);
    expect(mismatch.errors.map((error) => error.path)).toEqual([
      "/generationToken",
      "/enabled",
      "/contract"
    ]);
  });

  it("validates nested array items + minItems", () => {
    expect(validateAgainstSchema({ item: "x", count: 1, tags: [] }, schema).valid).toBe(false); // minItems
    const r = validateAgainstSchema({ item: "x", count: 1, tags: ["ok", 7] }, schema);
    expect(r.valid).toBe(false);
    expect(r.errors.some((e) => e.path === "/tags/1")).toBe(true);
  });

  it("rejects additional properties when additionalProperties:false", () => {
    const r = validateAgainstSchema({ item: "x", count: 1, surprise: true }, schema);
    expect(r.valid).toBe(false);
    expect(r.errors.some((e) => e.path === "/surprise")).toBe(true);
  });

  it.each(["constructor", "toString", "hasOwnProperty", "__proto__"])("rejects undeclared own property %s in a closed schema", (key) => {
    const input = JSON.parse(`{"ticketId":"ticket-7","${key}":"extra"}`) as JsonObject;
    expect(Object.hasOwn(input, key)).toBe(true);
    expect(validateAgainstSchema(input, ticketSchema)).toEqual({
      valid: false, errors: [{ path: `/${key}`, message: "is not an allowed property" }]
    });
  });

  it.each<[string, JsonObject, unknown]>([
    ["$ref", { $ref: "#/$defs/Ticket", $defs: { Ticket: { type: "string" } } }, 7],
    ["const", { const: "ticket-7" }, 7],
    ["enum", { enum: ["ticket-7"] }, 7],
    ["type", { type: "string" }, 7],
    ["properties", { properties: { ticketId: { type: "string" } } }, { ticketId: 7 }],
    ["required", { required: ["ticketId"] }, {}],
    ["additionalProperties", { additionalProperties: false }, { extra: true }],
    ["patternProperties", { additionalProperties: false, patternProperties: { "^ticket": {} } }, { extra: true }],
    ["items", { items: { type: "string" } }, [7]],
    ["minItems", { minItems: 1 }, []],
    ["maxItems", { maxItems: 0 }, [7]],
    ["minLength", { minLength: 2 }, "a"],
    ["maxLength", { maxLength: 0 }, "a"],
    ["pattern", { pattern: "^ticket" }, "other"],
    ["format", { format: "email" }, "not-an-email"],
    ["minimum", { minimum: 1 }, 0],
    ["maximum", { maximum: 0 }, 1],
    ["exclusiveMinimum", { exclusiveMinimum: 1 }, 1],
    ["exclusiveMaximum", { exclusiveMaximum: 0 }, 0],
    ["if", { if: { type: "number" }, then: { maximum: 0 } }, 7],
    ["patternProperties values", { patternProperties: { "^t": { type: "string" } } }, { ticket: 7 }],
    ["additionalProperties schema", { additionalProperties: { type: "string" } }, { extra: 7 }],
    ["allOf", { allOf: [{ type: "string" }] }, 7],
    ["anyOf", { anyOf: [{ type: "string" }] }, 7],
    ["oneOf", { oneOf: [{ type: "string" }, {}] }, "ticket-7"],
    ["not", { not: { type: "string" } }, "ticket-7"]
  ])("reads own %s constraints through descriptors and ignores inherited constraints", (_keyword, constraint, input) => {
    const reads: PropertyKey[] = [];
    const guarded = new Proxy(constraint, {
      get(target, key, receiver) {
        reads.push(key);
        return Reflect.get(target, key, receiver);
      }
    });
    expect(validateAgainstSchema(input, guarded).valid).toBe(false);
    expect(reads).toEqual([]);
    expect(validateAgainstSchema(input, Object.create(constraint) as JsonObject).valid).toBe(true);
  });

  it.each([7, "ticket-7"])("fails closed without invoking inherited descriptor traps on a property schema Proxy (ticketId=%s)", (ticketId) => {
    const propertySchema = { type: "string" };
    const guardedSchema = { ...ticketSchema, properties: { ticketId: new Proxy(propertySchema, {}) } };
    const original = Object.getOwnPropertyDescriptor(Object.prototype, "getOwnPropertyDescriptor");
    let descriptorReads = 0;
    let result;
    try {
      // A forwarding-only fixture: even a benign inherited trap makes descriptors untrustworthy.
      Object.defineProperty(Object.prototype, "getOwnPropertyDescriptor", { configurable: true, value(target: object, key: PropertyKey) {
        if (target === propertySchema) descriptorReads += 1;
        return Reflect.getOwnPropertyDescriptor(target, key);
      } });
      result = validateAgainstSchema({ ticketId }, guardedSchema);
    } finally {
      if (original === undefined) Reflect.deleteProperty(Object.prototype, "getOwnPropertyDescriptor");
      else Object.defineProperty(Object.prototype, "getOwnPropertyDescriptor", original);
    }
    expect(result?.valid).toBe(false);
    expect(result?.errors.length).toBeGreaterThan(0);
    expect(descriptorReads).toBe(0);
  });

  it("rejects unreadable schema descriptors instead of throwing or dropping constraints", () => {
    const unreadable = new Proxy({ type: "string" }, { getOwnPropertyDescriptor() { throw new Error("Unreadable schema."); } });
    expect(validateAgainstSchema(7, unreadable)).toMatchObject({ valid: false, errors: [expect.objectContaining({ message: expect.any(String) })] });
  });

  it.each(["$defs", "definitions"])("resolves %s entries through own descriptors and preserves getter receivers", (keyword) => {
    let reads = 0;
    let getters = 0;
    const definitions: JsonObject = new Proxy({
      get Ticket() {
        expect(this).toBe(definitions);
        getters += 1;
        return { type: "string" };
      }
    }, {
      get(target, key, receiver) {
        reads += 1;
        return Reflect.get(target, key, receiver);
      }
    });
    const result = validateAgainstSchema(7, { $ref: `#/${keyword}/Ticket`, [keyword]: definitions });
    expect(result.valid).toBe(false);
    expect(getters).toBe(1);
    expect(reads).toBe(0);
  });

  it("reads local reference array indices through own descriptors", () => {
    let indexReads = 0;
    const definitions = new Proxy([{ type: "string" }], {
      get(target, key, receiver) {
        if (key === "0") indexReads += 1;
        return Reflect.get(target, key, receiver);
      }
    });
    expect(validateAgainstSchema(7, { $ref: "#/definitions/0", definitions }).valid).toBe(false);
    expect(indexReads).toBe(0);
  });

  it.each<[string, JsonValue[], unknown]>([
    ["type", ["string"], 7],
    ["enum", ["ticket-7"], 7],
    ["required", ["ticketId"], {}],
    ["allOf", [{ type: "string" }], 7],
    ["anyOf", [{ type: "string" }], 7],
    ["oneOf", [{ type: "string" }, {}], "ticket-7"]
  ])("reads %s array entries through descriptors", (keyword, entries, input) => {
    const reads: PropertyKey[] = [];
    const guarded = new Proxy(entries, {
      get(target, key, receiver) {
        if (key === "length" || (typeof key === "string" && /^\d+$/.test(key))) reads.push(key);
        return Reflect.get(target, key, receiver);
      }
    });
    expect(validateAgainstSchema(input, { [keyword]: guarded }).valid).toBe(false);
    expect(reads).toEqual([]);
  });

  it("reads const array values through descriptors", () => {
    let reads = 0;
    const expected = new Proxy(["ticket-7"], {
      get(target, key, receiver) {
        if (key === "length" || key === "0") reads += 1;
        return Reflect.get(target, key, receiver);
      }
    });
    expect(validateAgainstSchema(["ticket-7"], { const: expected }).valid).toBe(true);
    expect(reads).toBe(0);
  });

  it("does not resolve local references through inherited array indices", () => {
    const definitions = new Array<JsonValue>(1);
    Object.setPrototypeOf(definitions, { 0: { type: "string" } });
    expect(validateAgainstSchema(7, { $ref: "#/definitions/0", definitions }).valid).toBe(true);
  });

  it("reads composition certainty keywords through descriptors", () => {
    const reads: PropertyKey[] = [];
    const branch = new Proxy({ type: "string", minLength: 1 }, {
      get(target, key, receiver) {
        reads.push(key);
        return Reflect.get(target, key, receiver);
      }
    });
    expect(validateAgainstSchema("ticket-7", { oneOf: [branch, {}] }).valid).toBe(false);
    expect(reads).toEqual([]);
  });

  it.each(["not", "oneOf"])("%s reuses the checked format when a schema getter changes", (keyword) => {
    let reads = 0;
    const branch = {
      get format() {
        expect(this).toBe(branch);
        return ++reads === 1 ? "vendor-only" : "email";
      }
    };
    const constraint = { [keyword]: keyword === "not" ? branch : [branch, {}] };
    expect(validateAgainstSchema("not-an-email", constraint)).toEqual({ valid: true, errors: [] });
    expect(reads).toBe(1);
  });

  it.each(["not", "oneOf"])("%s reuses property-map getters for composition certainty", (keyword) => {
    let reads = 0;
    const properties = {
      get ticketId() {
        expect(this).toBe(properties);
        return { format: ++reads === 1 ? "vendor-only" : "email" };
      }
    };
    const branch = { properties };
    const constraint = { [keyword]: keyword === "not" ? branch : [branch, {}] };
    expect(validateAgainstSchema({ ticketId: "not-an-email" }, constraint)).toEqual({ valid: true, errors: [] });
    expect(reads).toBe(1);
  });

  it.each(["not", "oneOf"])("%s reuses local-reference getters for composition certainty", (keyword) => {
    let reads = 0;
    const definitions = {
      get Ticket() {
        expect(this).toBe(definitions);
        return { format: ++reads === 1 ? "vendor-only" : "email" };
      }
    };
    const branch = { $ref: "#/$defs/Ticket" };
    const constraint = { $defs: definitions, [keyword]: keyword === "not" ? branch : [branch, {}] };
    expect(validateAgainstSchema("not-an-email", constraint)).toEqual({ valid: true, errors: [] });
    expect(reads).toBe(1);
  });

  it.each(["not", "oneOf"])("%s reads a checked schema getter once per validation, not once forever", (keyword) => {
    let reads = 0;
    const branch = { get format() { reads += 1; return "email"; } };
    const constraint = { [keyword]: keyword === "not" ? branch : [branch, {}] };
    expect(validateAgainstSchema("ticket@example.test", constraint).valid).toBe(false);
    expect(reads).toBe(1);
    expect(validateAgainstSchema("ticket@example.test", constraint).valid).toBe(false);
    expect(reads).toBe(2);
  });

  it.each(["const", "enum"])("reads %s object values through descriptors", (keyword) => {
    let reads = 0;
    const expected = new Proxy({ ticketId: "ticket-7" }, {
      get(target, key, receiver) {
        if (key === "ticketId") reads += 1;
        return Reflect.get(target, key, receiver);
      }
    });
    const constraint = { [keyword]: keyword === "enum" ? [expected] : expected };
    expect(validateAgainstSchema({ ticketId: "ticket-7" }, constraint).valid).toBe(true);
    expect(reads).toBe(0);
  });

  it.each(["const", "enum"])("%s error messages reuse the captured schema value", (keyword) => {
    let reads = 0;
    const expected = { get ticketId() { return ++reads === 1 ? "ticket-7" : "changed"; } };
    const constraint = { [keyword]: keyword === "enum" ? [expected] : expected };
    const result = validateAgainstSchema({ ticketId: "other" }, constraint);
    expect(result.valid).toBe(false);
    expect(result.errors[0]?.message).toContain('"ticket-7"');
    expect(reads).toBe(1);
  });

  it("preserves an own schema-keyword getter's receiver and reads it once", () => {
    let reads = 0;
    const constraint = {
      type: "object", additionalProperties: false,
      get properties() {
        expect(this).toBe(constraint);
        reads += 1;
        return { ticketId: { type: "string" } };
      }
    };
    expect(validateAgainstSchema({ ticketId: "ticket-7" }, constraint).valid).toBe(true);
    expect(reads).toBe(1);
  });

  it("reads declared property schemas through descriptors, including composition checks", () => {
    let propertyReads = 0;
    const properties = new Proxy({ item: { type: "string" } }, {
      get(target, key, receiver) {
        if (key === "item") propertyReads += 1;
        return Reflect.get(target, key, receiver);
      }
    });
    const result = validateAgainstSchema({ item: "widget" }, { oneOf: [
      { type: "object", properties, required: ["item"], additionalProperties: false },
      { type: "string" }
    ] });
    expect(result.valid).toBe(true);
    expect(propertyReads).toBe(0);
  });

  it("preserves an own property-schema getter's receiver and reads it once", () => {
    let reads = 0;
    const properties = {
      get item() {
        expect(this).toBe(properties);
        reads += 1;
        return { type: "string" };
      }
    };
    expect(validateAgainstSchema({ item: "widget" }, { type: "object", properties, additionalProperties: false }).valid).toBe(true);
    expect(reads).toBe(1);
  });

  it.each(["constructor", "toString", "hasOwnProperty", "__proto__"])("validates explicitly declared own property %s", (key) => {
    const declared = { type: "object", properties: { [key]: { type: "string" } }, additionalProperties: false };
    expect(validateAgainstSchema({ [key]: "value" }, declared).valid).toBe(true);
    expect(validateAgainstSchema({ [key]: 7 }, declared)).toEqual({
      valid: false, errors: [{ path: `/${key}`, message: "must be a string" }]
    });
  });

  it("a schema with no type keyword does not over-reject", () => {
    expect(validateAgainstSchema({ anything: 1 }, { properties: {} }).valid).toBe(true);
  });
});

describe("ToolRegistry input validation (opt-in)", () => {
  const greet = tool({
    name: "greet",
    description: "Greet someone by name.",
    inputSchema: { type: "object", properties: { name: { type: "string" } }, required: ["name"] },
    execute: ({ name }) => ({ greeting: `hi ${String(name)}` })
  });
  const ctx = {} as ToolExecutionContext;

  it("with validateInput:true, malformed input returns a repairable failure (never reaches the tool body)", async () => {
    const reg = new ToolRegistry({ validateInput: true }).register(greet);
    const bad = await reg.execute("greet", { callId: "c1" } as never, ctx); // missing required `name`
    expect(bad.ok).toBe(false);
    expect(bad.error).toContain("name is required");
    expect(bad.error).toContain("call the tool again"); // repair hint to the model

    const good = await reg.execute("greet", { name: "Ada", callId: "c2" } as never, ctx);
    expect(good.ok).toBe(true);
    expect(good.content).toEqual({ greeting: "hi Ada" });
  });

  it("uses property descriptors for closed tool inputs and refuses ordinary extra fields before execution", async () => {
    let propertyReads = 0;
    let executions = 0;
    const properties = new Proxy({ name: { type: "string" } }, {
      get(target, key, receiver) {
        if (key === "name") propertyReads += 1;
        return Reflect.get(target, key, receiver);
      }
    });
    const reg = new ToolRegistry({ validateInput: true }).register(tool({
      name: "closed_greet", description: "Greet a named person.",
      inputSchema: { type: "object", properties, required: ["name"], additionalProperties: false },
      execute: () => { executions += 1; return { greeting: "hello" }; }
    }));
    propertyReads = 0;
    const bad = await reg.execute("closed_greet", { name: "Ada", extra: true, callId: "bad" }, ctx);
    expect(bad.ok).toBe(false);
    expect(bad.error).toContain("extra is not an allowed property");
    expect(executions).toBe(0);
    const good = await reg.execute("closed_greet", { name: "Ada", callId: "good" }, ctx);
    expect(good.ok).toBe(true);
    expect(executions).toBe(1);
    expect(propertyReads).toBe(0);
  });

  it.each(["constructor", "toString", "hasOwnProperty", "__proto__"])("rejects undeclared own tool input %s before execution", async (key) => {
    let executions = 0;
    const reg = new ToolRegistry({ validateInput: true }).register(tool({
      name: "closed_ticket", description: "Handle a ticket.", inputSchema: ticketSchema,
      execute: () => { executions += 1; return { handled: true }; }
    }));
    const input = JSON.parse(`{"ticketId":"ticket-7","${key}":"extra","callId":"bad"}`) as JsonObject;
    expect(Object.hasOwn(input, key)).toBe(true);
    const bad = await reg.execute("closed_ticket", input, ctx);
    expect(bad.ok).toBe(false);
    expect(bad.error).toContain(`${key} is not an allowed property`);
    expect(executions).toBe(0);
    const good = await reg.execute("closed_ticket", { ticketId: "ticket-7", callId: "good" }, ctx);
    expect(good.ok).toBe(true);
    expect(executions).toBe(1);
  });

  it("ignores Object.prototype.patternProperties before validation and tool execution", async () => {
    let executions = 0;
    const reg = new ToolRegistry({ validateInput: true }).register(tool({
      name: "closed_ticket", description: "Handle a ticket.", inputSchema: ticketSchema,
      execute: () => { executions += 1; return { handled: true }; }
    }));
    const original = Object.getOwnPropertyDescriptor(Object.prototype, "patternProperties");
    let validation;
    let bad;
    try {
      Object.defineProperty(Object.prototype, "patternProperties", {
        configurable: true, writable: true, value: { "^.*$": {} }
      });
      validation = validateAgainstSchema({ ticketId: "ticket-7", extra: true }, ticketSchema);
      bad = await reg.execute("closed_ticket", { ticketId: "ticket-7", extra: true, callId: "bad" }, ctx);
    } finally {
      if (original === undefined) Reflect.deleteProperty(Object.prototype, "patternProperties");
      else Object.defineProperty(Object.prototype, "patternProperties", original);
    }
    expect(validation).toEqual({ valid: false, errors: [{ path: "/extra", message: "is not an allowed property" }] });
    expect(bad?.ok).toBe(false);
    expect(bad?.error).toContain("extra is not an allowed property");
    expect(executions).toBe(0);
  });

  // Next's ToolRegistry contract (tools-inherited-input.test.ts, Core next since 2004d399): validation and execution use
  // one own-data snapshot; an own accessor is never invoked and is absent from the snapshot.
  function getterInput() {
    const counter = { reads: 0 };
    const input = {
      callId: "ticket-call",
      get ticketId() {
        counter.reads += 1;
        return "ticket-7";
      }
    };
    return { input, counter };
  }

  it.each(["const", "enum"])("%s on a required field does not invoke a receiver-sensitive own getter and rejects it as missing", async (keyword) => {
    let executions = 0;
    const { input, counter } = getterInput();
    const reg = new ToolRegistry({ validateInput: true }).register(tool({
      name: "read_ticket", description: "Read a ticket.",
      inputSchema: {
        type: "object", required: ["ticketId"],
        properties: { callId: { type: "string" }, ticketId: keyword === "enum" ? { enum: ["ticket-7"] } : { const: "ticket-7" } }
      },
      execute: () => {
        executions += 1;
        return { ok: true };
      }
    }));
    const result = await reg.execute("read_ticket", input, ctx);
    expect(counter.reads).toBe(0);
    expect(result?.ok).toBe(false);
    expect(executions).toBe(0);
  });

  it.each(["const", "enum"])("%s on an optional field runs the tool on a snapshot without the getter field and never reads it", async (keyword) => {
    let received: Record<string, unknown> | undefined;
    const { input, counter } = getterInput();
    const reg = new ToolRegistry({ validateInput: true }).register(tool({
      name: "read_ticket", description: "Read a ticket.",
      inputSchema: {
        type: "object",
        properties: { callId: { type: "string" }, ticketId: keyword === "enum" ? { enum: ["ticket-7"] } : { const: "ticket-7" } }
      },
      execute: (snapshot) => {
        received = snapshot as Record<string, unknown>;
        return { ok: true };
      }
    }));
    const result = await reg.execute("read_ticket", input, ctx);
    // Counter first, and Object.is: a failing toBe/not.toBe diagnostic deep-walks `input` and would invoke its getter.
    expect(counter.reads).toBe(0);
    expect(result?.ok).toBe(true);
    expect(received).toBeDefined();
    expect(Object.is(received, input)).toBe(false);
    expect(Object.hasOwn(received!, "ticketId")).toBe(false);
    expect(received!.callId).toBe("ticket-call");
  });

  it("default (no validateInput) is byte-identical: malformed input still reaches the tool", async () => {
    let received: unknown;
    const reg = new ToolRegistry().register(tool({
      name: "echo",
      description: "echo",
      inputSchema: { type: "object", properties: { name: { type: "string" } }, required: ["name"] },
      execute: (input) => { received = input; return { ok: true }; }
    }));
    const r = await reg.execute("echo", { callId: "c" } as never, ctx); // missing required, but no validation
    expect(r.ok).toBe(true);
    expect(received).toBeDefined(); // the tool body ran with the raw input (today's behavior)
  });

  it("preserves the provider call id for unknown tools and keeps a deterministic fallback", async () => {
    const reg = new ToolRegistry();

    const identified = await reg.execute(
      "provider_invented_tool" as never,
      { callId: "provider-call-17" } as never,
      ctx
    );
    expect(identified).toMatchObject({
      id: "provider-call-17",
      name: "provider_invented_tool",
      ok: false,
      error: "Unknown tool: provider_invented_tool"
    });

    const fallback = await reg.execute("provider_invented_tool" as never, {}, ctx);
    expect(fallback.id).toBe("missing_provider_invented_tool");
  });
});
