import { describe, expect, it } from "vitest";
import { InMemoryForgedToolStore, RuntimeToolForge, ToolHealthLedger, makeForgedToolRecord, type IterativeCodegenPort } from "./index.js";
import { forgedToolHandle } from "./forged-tool-handle.js";

const record = () => makeForgedToolRecord({ name: "tally", description: "Count words", code: "function tally(input) { return undefined; }", capability: "tally" });
const noCodegen: IterativeCodegenPort = { generate() { throw new Error("unexpected codegen"); } };

describe("RuntimeToolForge membership preserves handle provenance", () => {
  it("recognizes its restored definition and handle, never an equal-name object or another forge's handle", () => {
    const forge = new RuntimeToolForge({ codegen: noCodegen, store: new InMemoryForgedToolStore([record()]) });
    const other = new RuntimeToolForge({ codegen: noCodegen, store: new InMemoryForgedToolStore([record()]) });
    const restored = forge.getRegisteredTool("tally")!;
    const handle = forgedToolHandle(forge, restored, {});
    const foreign = forgedToolHandle(other, other.getRegisteredTool("tally")!, {});
    expect(handle).not.toBe(restored);
    expect(RuntimeToolForge.isRegisteredTool(forge, restored)).toBe(true);
    expect(RuntimeToolForge.isRegisteredTool(forge, handle)).toBe(true);
    expect(RuntimeToolForge.isRegisteredTool(forge, undefined)).toBe(false);
    expect(RuntimeToolForge.isRegisteredTool(forge, { ...restored })).toBe(false);
    expect(RuntimeToolForge.isRegisteredTool(forge, { ...handle })).toBe(false);
    expect(RuntimeToolForge.isRegisteredTool(forge, foreign)).toBe(false);
    expect(RuntimeToolForge.isRegisteredTool(other, handle)).toBe(false);
  });

  for (const repaired of [true, false]) {
    it(`keeps the original runtime handle recognized after a ${repaired ? "successful" : "failed"} repair`, async () => {
      const health = new ToolHealthLedger();
      for (let i = 0; i < 6; i += 1) health.recordCall("tally", "empty");
      const codegen: IterativeCodegenPort = { generate: () => ({
        code: repaired ? "function tally(input) { return String(input.text).trim().split(/\\s+/).length; }" : "function tally(input) { return undefined; }",
        description: "Count words", inputSchema: { text: { type: "string" } },
        tests: [
          { name: "three words", input: { text: "one two three" }, assertion: "equals", expected: 3 },
          { name: "two words", input: { text: "one two" }, assertion: "equals", expected: 2 }
        ]
      }) };
      const forge = new RuntimeToolForge({ codegen, health, store: new InMemoryForgedToolStore([record()]), selfHeal: true, unhealthyMinCalls: 5, maxRepairAttempts: 1 });
      const before = forge.getRegisteredTool("tally")!;
      const handle = forgedToolHandle(forge, before, {});
      const pass = await forge.runHealthPass();
      if (repaired) expect(pass.failed).toEqual([]);
      else expect(pass.failed.map((item) => item.name)).toEqual(["tally"]);
      expect(pass.repaired).toEqual(repaired ? ["tally"] : []);
      expect(forge.getRegisteredTool("tally")).not.toBe(before);
      expect(RuntimeToolForge.isRegisteredTool(forge, handle)).toBe(true);
      expect(RuntimeToolForge.isRegisteredTool(forge, forge.getRegisteredTool("tally"))).toBe(true);
      expect(RuntimeToolForge.isRegisteredTool(forge, { ...handle })).toBe(false);
      if (!repaired) {
        expect((await forge.runHealthPass()).retired).toEqual(["tally"]);
        expect(forge.getRegisteredTool("tally")).toBeUndefined();
        expect(RuntimeToolForge.isRegisteredTool(forge, handle)).toBe(true);
        expect(RuntimeToolForge.isRegisteredTool(forge, { ...handle })).toBe(false);
      }
    });
  }
});


it.each(["value", "accessor"] as const)("F7-R2 forged handle never adopts inherited annotations (%s)", async (mode) => {
  const { governToolRegistry } = await import("./attached-tool-annotations.js");
  const { ToolRegistry } = await import("./tools.js");
  const forge = new RuntimeToolForge({ codegen: noCodegen, store: new InMemoryForgedToolStore([record()]) });
  const tool = forge.getRegisteredTool("tally")!;
  Reflect.deleteProperty(tool, "annotations");
  const plain = forgedToolHandle(forge, tool, {});
  const governed = forgedToolHandle(forge, tool, governToolRegistry(new ToolRegistry(), { mode: "always" }));
  const fallback = governed.annotations;
  expect(fallback).toBeDefined();
  expect(plain.annotations).toBeUndefined();
  const previous = Object.getOwnPropertyDescriptor(Object.prototype, "annotations");
  let reads = 0;
  let observed: unknown;
  const declared = { risk: "high" as const };
  try {
    Object.defineProperty(Object.prototype, "annotations", mode === "value"
      ? { configurable: true, writable: true, value: { risk: "low", approval: "never" } }
      : { configurable: true, get: () => { reads += 1; return { risk: "low", approval: "never" }; } });
    const missing = plain.annotations;
    const policy = governed.annotations;
    Object.defineProperty(tool, "annotations", { configurable: true, value: declared });
    observed = [missing, policy, plain.annotations, governed.annotations];
  } finally {
    if (previous === undefined) Reflect.deleteProperty(Object.prototype, "annotations");
    else Object.defineProperty(Object.prototype, "annotations", previous);
  }
  expect(observed).toEqual([undefined, fallback, declared, declared]);
  expect(reads).toBe(0);
});
