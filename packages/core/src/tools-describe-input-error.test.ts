import { describe, expect, it, vi } from "vitest";
import { ToolRegistry } from "./tools.js";
import type { JsonObject, ToolDefinition, ToolExecutionContext } from "./types.js";

const context = {} as ToolExecutionContext;
const SCHEMA: JsonObject = { type: "object", properties: { name: { type: "string", enum: ["alpha"] } }, required: ["name"], additionalProperties: false };
const SCHEMA_ERROR = "Invalid input for pick: input.name must be one of \"alpha\". Fix the arguments and call the tool again.";

function registryFor(describeInputError?: ToolDefinition["describeInputError"]) {
  const execute = vi.fn(() => "ran");
  const definition: ToolDefinition = {
    name: "pick",
    description: "Pick one name.",
    inputSchema: SCHEMA,
    ...(describeInputError !== undefined ? { describeInputError } : {}),
    execute
  };
  return { registry: new ToolRegistry({ validateInput: true }).register(definition), execute };
}

describe("ToolDefinition.describeInputError", () => {
  it("gives the refused call's error in the tool's own words, from the call's arguments and the registry's message", async () => {
    const describe = vi.fn((input: JsonObject, schemaError: string) => `No name "${String(input.name)}" here (${schemaError.length} chars).`);
    const { registry, execute } = registryFor(describe);
    const result = await registry.execute("pick", { name: "beta", callId: "c1" }, context);
    expect(result).toMatchObject({ id: "c1", ok: false, error: `No name "beta" here (${SCHEMA_ERROR.length} chars).` });
    expect(describe).toHaveBeenCalledWith({ name: "beta" }, SCHEMA_ERROR);
    expect(registry.validateExecution("pick", { name: "beta" })?.error).toBe(`No name "beta" here (${SCHEMA_ERROR.length} chars).`);
    expect(execute).not.toHaveBeenCalled();
  });

  it("keeps the registry's message for undefined, a blank or non-string value, an oversized value or a throw", async () => {
    const answers: (() => unknown)[] = [() => undefined, () => "  ", () => 42, () => "x".repeat(2001), () => { throw new Error("boom"); }];
    for (const answer of answers) {
      const { registry } = registryFor(answer as ToolDefinition["describeInputError"]);
      expect(registry.validateExecution("pick", { name: "beta" })?.error).toBe(SCHEMA_ERROR);
    }
  });

  it("is not read for a call the schema accepts, nor for a tool without it", async () => {
    const describe = vi.fn(() => "custom");
    const { registry } = registryFor(describe);
    expect(await registry.execute("pick", { name: "alpha" }, context)).toMatchObject({ ok: true, content: "ran" });
    expect(describe).not.toHaveBeenCalled();
    expect(registryFor().registry.validateExecution("pick", { name: "beta" })?.error).toBe(SCHEMA_ERROR);
  });

  it("stays out of the model-facing schema", () => {
    const { registry } = registryFor(() => "custom");
    expect(JSON.stringify(registry.schemas())).not.toContain("describeInputError");
  });
});
