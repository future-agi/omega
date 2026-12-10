import { describe, expect, it, vi } from "vitest";
import { createAgentTool, type CreateAgentToolOptions } from "./agent-as-tool.js";
import { supportedAgentToolOutputSchema } from "./agent-as-tool-schema-support.js";
import { agent, createOmega, jsonObjectOutput, runAgent } from "./framework.js";
import { NoopSandbox } from "./sandbox.js";
import { scriptedModel } from "./testing/scripted-model.js";
import { ToolRegistry } from "./tools.js";
import type { JsonObject, JsonValue, RunOutput, ToolDefinition, ToolExecutionContext } from "./types.js";

const inputSchema: JsonObject = { type: "object", properties: {}, additionalProperties: false };
const outputSchema: JsonObject = {
  type: "object", properties: { answer: { type: "number" } }, required: ["answer"], additionalProperties: false
};
const mismatch = "Agent tool output is invalid (output_schema_mismatch).";
const typedMismatch = { name: "AgentToolOutputValidationError", code: "output_schema_mismatch", message: mismatch };
const unsupported = "Agent tool output schema is unsupported (output_schema_unsupported).";
const typedUnsupported = { name: "AgentToolOutputSchemaError", code: "output_schema_unsupported", message: unsupported };

function context(): ToolExecutionContext {
  return {
    runId: "parent-run", traceId: "parent-trace", sessionId: "parent-session",
    agent: { id: "parent", name: "Parent", model: "echo", instructions: "Call the child." },
    sandbox: new NoopSandbox(), remember: async () => { throw new Error("No parent memory writes."); },
    learn: async () => undefined
  };
}

function childOptions(selectOutput: (output: RunOutput) => JsonValue | Promise<JsonValue>) {
  const child = scriptedModel({ id: "child-model", turns: ['{"answer":42}'] });
  return {
    name: "ask_child", description: "Ask the child.",
    agent: agent({ id: "child", name: "Child", model: child.id, tools: [], memory: false }),
    options: { providers: [child], autoTracing: false }, inputSchema, mapInput: () => "Mapped question.", selectOutput
  };
}

async function askParent(tool: ToolDefinition) {
  const parent = scriptedModel({ id: "parent-model", turns: [
    { toolCalls: [{ id: "child-call", name: tool.name, arguments: {} }] }, "Parent continued."
  ] });
  const output = await runAgent({ name: "Parent", model: parent.id, tools: [tool], memory: false }, "Ask child.",
    { providers: [parent], autoTracing: false });
  return { output, parent };
}

describe("createAgentTool outputSchema", () => {
  it("validates the awaited selected value, returning its identity unchanged without clipping", async () => {
    const selected = Object.freeze({ answer: "x".repeat(12_000), nested: [1, true, null] });
    const selectOutput = vi.fn(async (output: RunOutput) => {
      expect(output.content).toBe('{"answer":42}');
      return selected;
    });
    const options: CreateAgentToolOptions = {
      ...childOptions(selectOutput),
      outputSchema: {
        type: "object", properties: { answer: { type: "string" }, nested: { type: "array" } },
        required: ["answer", "nested"], additionalProperties: false
      }
    };
    await expect(createAgentTool(options).execute({}, context())).resolves.toBe(selected);
    expect(selectOutput).toHaveBeenCalledOnce();
    expect(selected.answer).toHaveLength(12_000);
  });

  it.each([null, 42, "answer", [1, 2]].map((selected) => ({ selected })))("accepts a valid non-object selected value $selected", async ({ selected }) => {
    const tool = createAgentTool({ ...childOptions(async () => selected), outputSchema: { const: selected } });
    await expect(tool.execute({}, context())).resolves.toBe(selected);
  });

  it.each(["standalone", "registered-app"] as const)("rejects invalid post-selection output from a %s child with valid raw JSON", async (target) => {
    const selected = { answer: "private selected value" };
    const options = childOptions(async (output) => {
      expect(JSON.parse(String(output.content))).toEqual({ answer: 42 });
      return selected;
    });
    const tool = target === "standalone" ? createAgentTool({ ...options, outputSchema }) : createAgentTool({
      name: options.name, description: options.description,
      app: createOmega({ providers: options.options.providers, agents: [options.agent], autoTracing: false }), agentId: "child",
      inputSchema, mapInput: options.mapInput, selectOutput: options.selectOutput, outputSchema
    });
    await expect(tool.execute({}, context())).rejects.toMatchObject(typedMismatch);
  });

  it("enforces output validation even when ToolRegistry input validation is disabled", async () => {
    const tool = createAgentTool({ ...childOptions(() => ({ answer: "private value" })), outputSchema });
    const result = await new ToolRegistry({ validateInput: false }).register(tool).execute(tool.name, {}, context());
    expect(result).toMatchObject({ ok: false, content: null, error: mismatch });
  });

  it("returns a normal bounded tool error to the parent and lets its next model turn continue", async () => {
    const tool = createAgentTool({ ...childOptions(() => ({ answer: "private child payload" })), outputSchema });
    const { output, parent } = await askParent(tool);
    expect(output.toolResults).toEqual([expect.objectContaining({ ok: false, content: null, error: mismatch })]);
    expect(output.content).toBe("Parent continued.");
    expect(parent.calls).toBe(2);
    const message = parent.requests[1]?.messages.find((item) => item.role === "tool");
    expect(JSON.parse(String(message?.content))).toEqual({ ok: false, error: mismatch });
    expect(String(message?.content)).not.toContain("private child payload");
  });

  it.each([
    ["const", { type: "object", properties: { "private/schema/path": { const: "private expected constant" } } }],
    ["enum", { type: "object", properties: { "private/schema/path": { enum: ["private allowed value"] } } }],
    ["pattern", { type: "object", properties: { "private/schema/path": { type: "string", pattern: "^private-pattern$" } } }],
    ["required", { type: "object", required: ["private required path"] }],
    ["additionalProperties", { type: "object", additionalProperties: false }]
  ] satisfies Array<[string, JsonObject]>)("does not leak payload, schema values or paths from %s failures", async (_kind, schema) => {
    const selected = { "private/schema/path": "private payload value" };
    const tool = createAgentTool({ ...childOptions(() => selected), outputSchema: schema });
    const result = await new ToolRegistry().register(tool).execute(tool.name, {}, context());
    expect(result).toMatchObject({ ok: false, content: null, error: mismatch });
    expect(result.error).not.toContain("private");
    expect(result.error!.length).toBeLessThan(100);
  });

  it("bounds the error independently of the number and length of validation failures", async () => {
    const selected = Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`private-${i}-${"x".repeat(200)}`, "private payload"]));
    const tool = createAgentTool({ ...childOptions(() => selected), outputSchema: { type: "object", additionalProperties: false } });
    await expect(tool.execute({}, context())).rejects.toMatchObject(typedMismatch);
  });

  it.each([
    ["local reference", { $defs: { answer: { type: "integer", minimum: 1 } }, $ref: "#/$defs/answer" }, 0],
    ["array items", { type: "array", items: { type: "number" } }, ["not a number"]],
    ["composition", { anyOf: [{ type: "string" }, { type: "number" }] }, null]
  ] satisfies Array<[string, JsonObject, JsonValue]>)("uses ordinary input-schema validation for %s", async (_kind, schema, selected) => {
    const tool = createAgentTool({ ...childOptions(() => selected), outputSchema: schema });
    await expect(tool.execute({}, context())).rejects.toMatchObject(typedMismatch);
  });

  it.each(["omitted", "undefined"] as const)("preserves selected identity and ordinary parent success when outputSchema is %s", async (kind) => {
    const selected = { answer: "not a number" };
    const build = () => createAgentTool({ ...childOptions(() => selected), ...(kind === "undefined" ? { outputSchema: undefined } : {}) });
    await expect(build().execute({}, context())).resolves.toBe(selected);
    const { output, parent } = await askParent(build());
    expect(output.toolResults[0]).toMatchObject({ ok: true, content: selected });
    expect(JSON.parse(String(parent.requests[1]?.messages.find((item) => item.role === "tool")?.content))).toEqual(selected);
  });

  it.each(["standalone", "registered-app"] as const)("does not implicitly adopt a %s child's structured output contract", async (target) => {
    const options = childOptions(() => "Selected text outside the child's object contract.");
    const child = agent({ id: "child", name: "Child", model: "child-model", instructions: "Return an answer.",
      tools: [], memory: false, output: jsonObjectOutput({ answer: "number" }) });
    const tool = target === "standalone" ? createAgentTool({ ...options, agent: child }) : createAgentTool({
      name: options.name, description: options.description,
      app: createOmega({ providers: options.options.providers, agents: [child], autoTracing: false }), agentId: "child",
      inputSchema, mapInput: options.mapInput, selectOutput: options.selectOutput
    });
    await expect(tool.execute({}, context())).resolves.toBe("Selected text outside the child's object contract.");
  });

  it("does not treat descriptive annotations.outputSchema as the new enforced option", async () => {
    const selected = { answer: "not a number" };
    const tool = createAgentTool({ ...childOptions(() => selected), annotations: { outputSchema } });
    await expect(tool.execute({}, context())).resolves.toBe(selected);
    expect(tool.annotations?.outputSchema).toBe(outputSchema);
  });

  it("ignores Object.prototype outputSchema without invoking its getter", async () => {
    const selected = { answer: "not a number" };
    const options = childOptions(() => selected);
    const previous = Object.getOwnPropertyDescriptor(Object.prototype, "outputSchema");
    const inherited = vi.fn(() => { throw new Error("Inherited outputSchema must not be read."); });
    let result: JsonValue | undefined;
    try {
      Object.defineProperty(Object.prototype, "outputSchema", { configurable: true, get: inherited });
      result = await createAgentTool(options).execute({}, context());
    } finally {
      if (previous === undefined) Reflect.deleteProperty(Object.prototype, "outputSchema");
      else Object.defineProperty(Object.prototype, "outputSchema", previous);
    }
    expect(result).toBe(selected);
    expect(inherited).not.toHaveBeenCalled();
  });

  it.each(["base", "class getter", "non-enumerable"] as const)("honors a %s outputSchema declaration using descriptor-aware reads", async (kind) => {
    const read = vi.fn(() => outputSchema);
    class Contract {
      #schema = read;
      get outputSchema() { return this.#schema(); }
    }
    const options = childOptions(() => ({ answer: "not a number" }));
    const declared = kind === "base" ? Object.assign(Object.create({ outputSchema }), options)
      : kind === "class getter" ? Object.assign(new Contract(), options)
      : Object.defineProperty(options, "outputSchema", { value: outputSchema });
    await expect(createAgentTool(declared).execute({}, context())).rejects.toMatchObject(typedMismatch);
    if (kind === "class getter") expect(read).toHaveBeenCalledOnce();
  });

  it("refuses schema accessors with a static private configuration error", () => {
    const read = vi.fn(() => { throw new Error("private schema error"); });
    const schema: JsonObject = Object.defineProperty({}, "type", { get: read });
    expect(() => createAgentTool({ ...childOptions(() => ({ answer: 42 })), outputSchema: schema }))
      .toThrow(expect.objectContaining(typedUnsupported));
    expect(read).not.toHaveBeenCalled();
  });

  it.each([
    ["exclusiveMinimum", { type: "number", exclusiveMinimum: 0 }],
    ["unresolved reference", { $ref: "#/$defs/private-missing" }],
    ["non-local reference", { $ref: "urn:private-schema" }],
    ["unsupported format", { type: "string", format: "private-format" }],
    ["nested property", { properties: { privateField: { type: "number", exclusiveMinimum: 0 } } }],
    ["unused definition", { $defs: { privateField: { multipleOf: 2 } } }],
    ["array item", { items: { uniqueItems: true } }],
    ["composition branch", { anyOf: [{}, { minProperties: 1 }] }],
    ["negation", { not: { exclusiveMaximum: 3 } }],
    ["property false schema", { properties: { privateField: false } }],
    ["items false schema", { items: false }],
    ["tuple items", { items: [{ type: "number" }] }],
    ["additional property schema", { additionalProperties: { type: "number" } }],
    ["invalid pattern", { pattern: "[" }],
    ["unknown type", { type: ["number", "private-type"] }],
    ["empty union", { anyOf: [] }],
    ["recursive reference", { $ref: "#" }]
  ] satisfies Array<[string, JsonObject]>)('rejects unsupported %s at creation before any selected value can reach a parent', (_kind, schema) => {
    const selectOutput = vi.fn(() => 0);
    expect(() => createAgentTool({ ...childOptions(selectOutput), outputSchema: schema }))
      .toThrow(expect.objectContaining(typedUnsupported));
    expect(selectOutput).not.toHaveBeenCalled();
    expect(unsupported.length).toBeLessThan(100);
  });

  it("checks supported keywords and local references without inspecting literal data as schemas", async () => {
    const schema: JsonObject = {
      title: "Supported return contract", type: "object",
      $defs: { count: { type: "integer", minimum: 1, maximum: 3 } },
      properties: {
        count: { $ref: "#/$defs/count" },
        labels: { type: "array", minItems: 1, maxItems: 2, items: { type: "string", minLength: 1, maxLength: 4, pattern: "^[a-z]+$" } },
        literal: { const: { exclusiveMinimum: 0 } },
        email: { type: "string", format: "email" },
        choice: { allOf: [{ anyOf: [{ type: "number" }, { type: "string" }] }, { oneOf: [{ const: 1 }, { const: 2 }] }, { not: { const: 3 } }] }
      },
      required: ["count", "labels", "literal", "email", "choice"], additionalProperties: false
    };
    const selected = { count: 2, labels: ["ok"], literal: { exclusiveMinimum: 0 }, email: "a@example.test", choice: 1 };
    await expect(createAgentTool({ ...childOptions(() => selected), outputSchema: schema }).execute({}, context())).resolves.toBe(selected);
    await expect(createAgentTool({ ...childOptions(() => ({ ...selected, count: 0 })), outputSchema: schema }).execute({}, context()))
      .rejects.toMatchObject(typedMismatch);
  });

  it("memoizes frozen shared schema snapshots without expanding a multi-million-node DAG", async () => {
    const leaf: JsonObject = { type: "number" };
    // Fail RED on identity before asking an unmemoized implementation to expand the large DAG.
    const small = supportedAgentToolOutputSchema({ properties: { first: leaf, second: leaf } });
    const smallProperties = small.properties as JsonObject;
    expect(smallProperties.first).toBe(smallProperties.second);
    expect(smallProperties.first).not.toBe(leaf);
    expect(Object.isFrozen(smallProperties.first)).toBe(true);

    let schema = leaf;
    let selected: JsonValue = 42;
    let invalid: JsonValue = "private selected value";
    for (let level = 0; level < 7; level += 1) {
      schema = { type: "object", properties: Object.fromEntries(Array.from({ length: 8 }, (_, index) => [`p${index}`, schema])) };
      selected = { p0: selected };
      invalid = { p0: invalid };
    }
    // Eight shared children at seven levels would otherwise copy over two million leaves.
    let snapshot = supportedAgentToolOutputSchema(schema);
    for (let level = 0; level < 7; level += 1) {
      const properties = snapshot.properties as JsonObject;
      expect(Object.isFrozen(snapshot)).toBe(true);
      expect(Object.isFrozen(properties)).toBe(true);
      for (const child of Object.values(properties)) expect(child).toBe(properties.p0);
      snapshot = properties.p0 as JsonObject;
    }
    expect(snapshot).toEqual(leaf);
    expect(Object.isFrozen(snapshot)).toBe(true);
    await expect(createAgentTool({ ...childOptions(() => selected), outputSchema: schema }).execute({}, context())).resolves.toBe(selected);
    await expect(createAgentTool({ ...childOptions(() => invalid), outputSchema: schema }).execute({}, context())).rejects.toMatchObject(typedMismatch);

    const cyclic: JsonObject = {};
    cyclic.properties = { self: cyclic };
    expect(() => createAgentTool({ ...childOptions(() => 0), outputSchema: cyclic })).toThrow(expect.objectContaining(typedUnsupported));
  });

  it("accepts snapshot depth 64 and rejects depth 65 with the value-free configuration error", () => {
    let schema: JsonObject = {};
    for (let depth = 0; depth < 64; depth += 1) schema = { items: schema };
    const selectOutput = vi.fn(() => "private selected value");
    expect(() => createAgentTool({ ...childOptions(selectOutput), outputSchema: schema })).not.toThrow();
    expect(() => createAgentTool({ ...childOptions(selectOutput), outputSchema: { items: schema } }))
      .toThrow(expect.objectContaining(typedUnsupported));
    expect(selectOutput).not.toHaveBeenCalled();
  });

  it("counts cached subtree height when a shared snapshot is reached along a deeper path", () => {
    const shared: JsonObject = { items: {} };
    let nested = shared;
    for (let depth = 0; depth < 63; depth += 1) nested = { next: nested };
    // The annotation visits shared first; a memo hit must not bypass the later path's depth check.
    const schema: JsonObject = { default: shared, examples: nested };
    expect(() => createAgentTool({ ...childOptions(() => 0), outputSchema: schema }))
      .toThrow(expect.objectContaining(typedUnsupported));
  });

  it("rejects more than 10000 distinct snapshot nodes and bounds wide literal arrays", () => {
    const schema: JsonObject = { $defs: Object.fromEntries(Array.from({ length: 10_001 }, (_, index) => [`private-${index}`, {}])) };
    const selectOutput = vi.fn(() => 0);
    expect(() => createAgentTool({ ...childOptions(selectOutput), outputSchema: schema }))
      .toThrow(expect.objectContaining(typedUnsupported));
    expect(() => createAgentTool({ ...childOptions(selectOutput), outputSchema: { default: Array.from({ length: 9_998 }, () => 0) } })).not.toThrow();
    expect(() => createAgentTool({ ...childOptions(selectOutput), outputSchema: { default: Array.from({ length: 9_999 }, () => 0) } }))
      .toThrow(expect.objectContaining(typedUnsupported));
    expect(selectOutput).not.toHaveBeenCalled();
  });

  it("bounds reference-chain depth even when targets were already checked", () => {
    const build = (links: number): JsonObject => {
      const definitions: JsonObject = { end: { type: "number" } };
      let target = "end";
      for (let index = 0; index < links; index += 1) {
        definitions[`step${index}`] = { $ref: `#/$defs/${target}` };
        target = `step${index}`;
      }
      return { $defs: definitions, $ref: `#/$defs/${target}` };
    };
    expect(() => createAgentTool({ ...childOptions(() => 42), outputSchema: build(63) })).not.toThrow();
    expect(() => createAgentTool({ ...childOptions(() => 42), outputSchema: build(64) }))
      .toThrow(expect.objectContaining(typedUnsupported));
  });

  it("bounds total reference-resolution work even when the snapshot fits the node budget", () => {
    let target: JsonObject = { type: "number" };
    for (let depth = 0; depth < 6; depth += 1) target = { next: target };
    const schema: JsonObject = {
      default: target,
      $defs: Object.fromEntries(Array.from({ length: 1_500 }, (_, index) => [`private-${index}`, { $ref: `#/default${"/next".repeat(6)}` }]))
    };
    expect(() => createAgentTool({ ...childOptions(() => 42), outputSchema: schema }))
      .toThrow(expect.objectContaining(typedUnsupported));
  });

  it.each(["type", "required"] as const)("charges repeated %s array checks against the support budget", (keyword) => {
    const values = Array.from({ length: 100 }, () => keyword === "type" ? "number" : "private-field");
    const schema: JsonObject = {
      $defs: Object.fromEntries(Array.from({ length: 150 }, (_, index) => [`definition${index}`, { [keyword]: values }]))
    };
    expect(() => createAgentTool({ ...childOptions(() => 42), outputSchema: schema }))
      .toThrow(expect.objectContaining(typedUnsupported));
  });

  it("rechecks the snapshot budget after selection without leaking the selected payload", async () => {
    const schema: JsonObject = { type: "string" };
    const tool = createAgentTool({ ...childOptions(() => {
      schema.default = Array.from({ length: 10_001 }, () => "private schema value");
      return "private selected payload";
    }), outputSchema: schema });
    const result = await new ToolRegistry().register(tool).execute(tool.name, {}, context());
    expect(result).toMatchObject({ ok: false, content: null, error: unsupported });
    expect(result.error).not.toContain("private");
  });

  it("rejects dynamic unsupported schemas with a bounded error and no selected payload in the parent turn", async () => {
    const build = () => createAgentTool(Object.defineProperty(childOptions(() => "private selected payload"), "outputSchema", {
      get: () => ({ type: "number", exclusiveMinimum: 0 })
    }));
    await expect(build().execute({}, context())).rejects.toMatchObject(typedUnsupported);
    const { output, parent } = await askParent(build());
    expect(output.toolResults[0]).toMatchObject({ ok: false, content: null, error: unsupported });
    expect(JSON.parse(String(parent.requests[1]?.messages.find((item) => item.role === "tool")?.content)))
      .toEqual({ ok: false, error: unsupported });
  });

  it("refuses a trap-only outputSchema through the masked typed configuration error", async () => {
    const build = () => createAgentTool(new Proxy(childOptions(() => "private selected payload"), {
      get(target, key, receiver) {
        return key === "outputSchema" ? { type: "number" } : Reflect.get(target, key, receiver);
      }
    }));
    await expect(build().execute({}, context())).rejects.toMatchObject(typedUnsupported);
    const { output, parent } = await askParent(build());
    expect(output.toolResults[0]).toMatchObject({ ok: false, content: null, error: unsupported });
    expect(String(parent.requests[1]?.messages.find((item) => item.role === "tool")?.content)).not.toContain("private selected payload");
  });

  it("honors a descriptor-backed outputSchema on transparent proxies", async () => {
    const options = new Proxy({ ...childOptions(() => "not a number"), outputSchema: { type: "number" } }, {});
    await expect(createAgentTool(options).execute({}, context())).rejects.toMatchObject(typedMismatch);
  });

  it("rechecks a static schema changed after tool creation", async () => {
    const schema: JsonObject = { type: "number" };
    const tool = createAgentTool({ ...childOptions(() => 0), outputSchema: schema });
    schema.exclusiveMinimum = 0;
    await expect(tool.execute({}, context())).rejects.toMatchObject(typedUnsupported);
  });

  it("leaves permissive input-schema handling unchanged", async () => {
    // Input schemas are not restricted by the output-only keyword allowlist; keywords skipped by the
    // tool-input validator (such as unevaluatedProperties) remain permissive, while newly enforced
    // keywords such as minProperties are checked at execution time.
    const tool = createAgentTool({ ...childOptions(() => 0), inputSchema: { type: "object", unevaluatedProperties: false } });
    await expect(tool.execute({ extra: 1 }, context())).resolves.toBe(0);
    const bounded = createAgentTool({ ...childOptions(() => 0), inputSchema: { type: "object", minProperties: 1 } });
    await expect(bounded.execute({}, context())).rejects.toThrow("Agent tool input is invalid.");
    await expect(bounded.execute({ ok: 1 }, context())).resolves.toBe(0);
  });

  it("does not let selector exceptions impersonate an output-validation failure or leak details", async () => {
    const tool = createAgentTool({ ...childOptions(() => {
      throw Object.assign(new Error("private selector payload"), { name: typedMismatch.name, code: typedMismatch.code });
    }), outputSchema });
    await expect(tool.execute({}, context())).rejects.toMatchObject({ name: "Error", message: "Agent tool failed." });
  });
});
