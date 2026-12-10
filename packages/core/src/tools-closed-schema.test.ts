import { describe, expect, it, vi } from "vitest";
import { ToolRegistry } from "./tools.js";
import type { JsonObject, ToolDefinition, ToolExecutionContext } from "./types.js";

const context = {} as ToolExecutionContext;

function registryFor(inputSchema: JsonObject, validateInput = true) {
  const execute = vi.fn((input: JsonObject) => ({ received: input.unexpected ?? null }));
  // Register the full schema directly: the tool helper must not supply properties for us.
  const definition: ToolDefinition = {
    name: "closed",
    description: "Record whether an argument reaches the tool body.",
    inputSchema,
    execute
  };
  return { registry: new ToolRegistry({ validateInput }).register(definition), execute };
}

const closedSchema: JsonObject = { type: "object", additionalProperties: false };
const patternedSchema: JsonObject = {
  type: "object",
  patternProperties: { "^allowed_": { type: "string" } },
  additionalProperties: false
};

describe("ToolRegistry closed schemas without properties", () => {
  it("rejects an undeclared argument with a repairable result before the body runs", async () => {
    const { registry, execute } = registryFor(closedSchema);

    const result = await registry.execute("closed", { unexpected: "MARKER" }, context);

    expect(result).toEqual({
      id: "closed_invalid",
      name: "closed",
      ok: false,
      content: null,
      error: "Invalid input for closed: input.unexpected is not an allowed property. Fix the arguments and call the tool again."
    });
    expect(execute).not.toHaveBeenCalled();
  });

  it("rejects the same input at the runtime preflight boundary and preserves its call id", () => {
    const { registry, execute } = registryFor(closedSchema);

    expect(registry.validateExecution("closed", { callId: "closed-call", unexpected: "MARKER" })).toEqual({
      id: "closed-call",
      name: "closed",
      ok: false,
      content: null,
      error: "Invalid input for closed: input.unexpected is not an allowed property. Fix the arguments and call the tool again."
    });
    expect(execute).not.toHaveBeenCalled();
  });

  it("allows an empty input to reach the body", async () => {
    const { registry, execute } = registryFor(closedSchema);

    expect(await registry.execute("closed", {}, context)).toMatchObject({
      ok: true,
      content: { received: null }
    });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute.mock.calls[0]?.[0]).toEqual({});
  });

  it("does not treat the registry call id as an additional argument", async () => {
    const { registry, execute } = registryFor(closedSchema);

    expect(await registry.execute("closed", { callId: "closed-call" }, context)).toMatchObject({
      id: "closed-call",
      ok: true,
      content: { received: null }
    });
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("allows keys matched by patternProperties when properties is omitted", async () => {
    const { registry, execute } = registryFor(patternedSchema);
    const input = { allowed_name: "MARKER" };

    expect(await registry.execute("closed", input, context)).toMatchObject({ ok: true });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute.mock.calls[0]?.[0]).toEqual(input);
  });

  it("rejects unmatched keys even alongside a pattern-matched key", async () => {
    const { registry, execute } = registryFor(patternedSchema);

    const result = await registry.execute("closed", { allowed_name: "MARKER", unexpected: "MARKER" }, context);

    expect(result).toMatchObject({
      ok: false,
      content: null,
      error: "Invalid input for closed: input.unexpected is not an allowed property. Fix the arguments and call the tool again."
    });
    expect(execute).not.toHaveBeenCalled();
  });

  it("keeps the conservative behavior for an invalid patternProperties pattern", async () => {
    const { registry, execute } = registryFor({
      type: "object",
      patternProperties: { "[": { type: "string" } },
      additionalProperties: false
    });

    expect(await registry.execute("closed", { unexpected: "MARKER" }, context)).toMatchObject({
      ok: true,
      content: { received: "MARKER" }
    });
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("still rejects extras when properties is explicitly empty", async () => {
    const { registry, execute } = registryFor({ ...closedSchema, properties: {} });

    expect(await registry.execute("closed", { unexpected: "MARKER" }, context)).toMatchObject({ ok: false });
    expect(execute).not.toHaveBeenCalled();
  });

  it("keeps schemas open when additionalProperties is omitted", async () => {
    const { registry, execute } = registryFor({ type: "object" });

    expect(await registry.execute("closed", { unexpected: "MARKER" }, context)).toMatchObject({
      ok: true,
      content: { received: "MARKER" }
    });
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("keeps schemas open when additionalProperties is true", async () => {
    const { registry, execute } = registryFor({ type: "object", additionalProperties: true });

    expect(await registry.execute("closed", { unexpected: "MARKER" }, context)).toMatchObject({
      ok: true,
      content: { received: "MARKER" }
    });
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("leaves inputs unchecked when validation is explicitly disabled", async () => {
    const { registry, execute } = registryFor(closedSchema, false);

    expect(await registry.execute("closed", { unexpected: "MARKER" }, context)).toMatchObject({
      ok: true,
      content: { received: "MARKER" }
    });
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("recognizes a closed schema without properties as fully checked inside not", async () => {
    const { registry, execute } = registryFor({ type: "object", not: closedSchema });

    expect(await registry.execute("closed", {}, context)).toMatchObject({
      ok: false,
      error: "Invalid input for closed: input must not match the not schema. Fix the arguments and call the tool again."
    });
    expect(execute).not.toHaveBeenCalled();
  });

  it("allows a nonempty input that does not match the closed schema inside not", async () => {
    const { registry, execute } = registryFor({ type: "object", not: closedSchema });

    expect(await registry.execute("closed", { unexpected: "MARKER" }, context)).toMatchObject({
      ok: true,
      content: { received: "MARKER" }
    });
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("rejects an empty input that matches two fully checked closed oneOf branches", async () => {
    const { registry, execute } = registryFor({ oneOf: [closedSchema, closedSchema] });

    expect(await registry.execute("closed", {}, context)).toMatchObject({
      ok: false,
      error: "Invalid input for closed: input must match exactly one of the oneOf schemas (matched 2). Fix the arguments and call the tool again."
    });
    expect(execute).not.toHaveBeenCalled();
  });

  it("refuses an argument at an exclusive bound before execute", async () => {
    const { registry, execute } = registryFor({
      type: "object",
      properties: { qty: { type: "integer", exclusiveMinimum: 0 } }
    });

    const result = await registry.execute("closed", { qty: 0 }, context);

    expect(result).toMatchObject({ ok: false });
    expect(result.error).toContain("input.qty must be > 0");
    expect(execute).not.toHaveBeenCalled();
  });
});
