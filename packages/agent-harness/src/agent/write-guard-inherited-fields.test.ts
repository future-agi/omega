// The write guard reads `mutating`, `idParams` and `requiresConfirmation` from the tool or its class, not from
// `Object.prototype`. Unit level: calls through the guard's middleware, no harness run.

import { describe, expect, it, vi } from "vitest";
import type { JsonObject, JsonValue, ToolDefinition, ToolExecutionContext } from "@omega/core";
import { createWriteGuard, type WriteGuardToolMetadata } from "./write-guard.js";
import { callsThroughGuard } from "./write-guard-test-helpers.fixture.js";

const ctx = {} as ToolExecutionContext;

/** Define `key` on `Object.prototype` for the length of `body`, then remove it. */
async function polluted(key: string, descriptor: PropertyDescriptor, body: () => Promise<void>): Promise<void> {
  Object.defineProperty(Object.prototype, key, { configurable: true, enumerable: false, ...descriptor });
  try {
    await body();
  } finally {
    delete (Object.prototype as unknown as Record<string, unknown>)[key];
  }
}

const data = (value: unknown): PropertyDescriptor => ({ value, writable: true });

function tool(name: string, metadata: WriteGuardToolMetadata, execute: () => Promise<JsonValue>): ToolDefinition & WriteGuardToolMetadata {
  return { name, description: name, inputSchema: { type: "object" }, execute, ...metadata } as ToolDefinition & WriteGuardToolMetadata;
}

function guarded(source: ToolDefinition) {
  const guard = createWriteGuard();
  const one = callsThroughGuard(guard, [source])(source.name);
  return { guard, run: (input: JsonObject) => one.execute(input, ctx) };
}

describe("write guard ignores tool metadata inherited from Object.prototype", () => {
  it("I1 inherited requiresConfirmation false does not skip the confirmation", async () => {
    const inner = vi.fn(async (): Promise<JsonValue> => "updated");
    await polluted("requiresConfirmation", data(false), async () => {
      const { guard, run } = guarded(tool("update_record", { mutating: true }, inner));
      await expect(run({})).rejects.toThrow(/^Refused:/);
      expect(guard.report().confirmRefusals).toBe(1);
      expect(inner).not.toHaveBeenCalled();
    });
  });

  it("I2 inherited idParams adds no provenance check", async () => {
    const inner = vi.fn(async (): Promise<JsonValue> => "updated");
    await polluted("idParams", data(["record_id"]), async () => {
      const { guard, run } = guarded(tool("update_record", { mutating: true, requiresConfirmation: false }, inner));
      expect(await run({ record_id: "R-1" })).toBe("updated");
      expect(guard.report().provenanceRefusals).toBe(0);
      expect(inner).toHaveBeenCalledTimes(1);
    });
  });

  it("I3 inherited mutating true leaves a tool without metadata untouched", async () => {
    const inner = vi.fn(async (): Promise<JsonValue> => "updated");
    await polluted("mutating", data(true), async () => {
      const { guard, run } = guarded(tool("update_record", {}, inner));
      expect(await run({})).toBe("updated");
      expect(guard.report().writeGuardEvaluations).toBe(0);
      expect(inner).toHaveBeenCalledTimes(1);
    });
  });

  it("I4 a getter on Object.prototype does not run", async () => {
    const inner = vi.fn(async (): Promise<JsonValue> => "updated");
    const reads = vi.fn(() => false);
    await polluted("requiresConfirmation", { get: reads }, async () => {
      const { guard, run } = guarded(tool("update_record", { mutating: true }, inner));
      await expect(run({})).rejects.toThrow(/^Refused:/);
      expect(guard.report().confirmRefusals).toBe(1);
      expect(reads).not.toHaveBeenCalled();
      expect(inner).not.toHaveBeenCalled();
    });
  });

  it("G1 fields held by the tool's class still count", async () => {
    const inner = vi.fn(async (): Promise<JsonValue> => "updated");
    class ClassTool {
      readonly name = "update_record";
      readonly description = "update_record";
      readonly inputSchema: JsonObject = { type: "object" };
      get mutating(): boolean { return true; }
      execute(): Promise<JsonValue> { return inner(); }
    }
    Object.defineProperty(ClassTool.prototype, "requiresConfirmation", { value: false, configurable: true });
    const { guard, run } = guarded(new ClassTool() as unknown as ToolDefinition);
    expect(await run({})).toBe("updated");
    expect(guard.report()).toMatchObject({ writeGuardEvaluations: 1, confirmRefusals: 0, provenanceRefusals: 0 });
    expect(inner).toHaveBeenCalledTimes(1);
  });
});
