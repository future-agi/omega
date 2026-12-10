/**
 * Tests for `omega-forge-tool/v0` — the CALLABLE wrapper that exposes the mid-task tool-forge organ
 * as a `ToolDefinition` the model can invoke.
 *
 * FALSIFIABLE PROOFS (all deterministic, offline — NO Docker / LLM / real sandbox). Each test drives a
 * REAL `RuntimeToolForge` built from MOCK ports whose code bodies the engine genuinely executes:
 *  1. ADOPT      — a capability whose forged self-tests PASS ⇒ execute returns { ok:true, adopted:true, hint set }.
 *  2. NO-ADOPT   — a capability whose forged tests NEVER pass ⇒ { ok:true, adopted:false } within maxIterations.
 *  3. FAIL-CLOSED — an empty capability ⇒ { ok:false } and the engine was NOT called (forgesUsed stays 0).
 *  4. FAIL-SOFT  — a throwing engine ⇒ { ok:false } and execute does NOT throw.
 *  5. GOVERNANCE — the tool's annotations mark it non-readOnly + moderate-risk (mutating / approval-eligible).
 *  6. DETERMINISM — two identical calls on FRESH engines agree on the full result.
 *  7. isAdoptedForge — reads `adopted` off the raw JSON result defensively.
 */

import { describe, expect, it } from "vitest";
import {
  createForgeTool,
  isAdoptedForge,
  OMEGA_FORGE_TOOL_PROTOCOL,
  FORGE_TOOL_NAME
} from "./forge-tool.js";
import { RuntimeToolForge } from "./runtime-tool-forge.js";
import type {
  IterativeCodegenPort,
  IterativeCodegenOutput,
  DiagnosePort,
  ForgedTest
} from "./tool-forge-loop.js";
import type { JsonValue, ToolExecutionContext } from "./types.js";

// ---------------------------------------------------------------------------
// Deterministic mock ports (mirrors runtime-tool-forge.test.ts) — the code bodies are REAL: the
// engine's validator compiles + executes them against the forged tests out-of-band.
// ---------------------------------------------------------------------------

/** Emits a PARAMETERIZED adder whose self-tests genuinely PASS (engine adopts it). */
const passingCodegen: IterativeCodegenPort = {
  generate: (): IterativeCodegenOutput => ({
    code: `function add_numbers(input) { return input.a + input.b; }`,
    description: "Adds two numbers from the input object",
    tests: [
      { name: "adds positives", input: { a: 1, b: 2 }, assertion: "equals", expected: 3 },
      { name: "adds with zero", input: { a: 5, b: 0 }, assertion: "equals", expected: 5 }
    ],
    inputSchema: { a: { type: "number" }, b: { type: "number" } }
  })
};

/** Emits a PARAMETERIZED function (passes CREATOR-lint) whose self-tests NEVER pass. */
const neverPassingCodegen: IterativeCodegenPort = {
  generate: (): IterativeCodegenOutput => ({
    code: `function broken_add(input) { return input.a - input.b; }`,
    description: "Claims to add but subtracts",
    tests: [{ name: "should add", input: { a: 4, b: 1 }, assertion: "equals", expected: 5 }],
    inputSchema: { a: { type: "number" }, b: { type: "number" } }
  })
};

/** A no-op diagnose: re-emit prior code so a never-passing forge deterministically hits max-rounds. */
const noOpDiagnose: DiagnosePort = (attempt) => ({
  kind: "fix-tool",
  explanation: "no real patch",
  patchedCode: attempt.code,
  patchedTests: attempt.tests as ForgedTest[]
});

/** A codegen port that THROWS (proves the wrapper's fail-soft). */
const throwingCodegen: IterativeCodegenPort = {
  generate: () => {
    throw new Error("codegen exploded");
  }
};

/**
 * The tool ignores the context arg, but `ToolDefinition.execute` is typed to receive one. We pass a
 * minimal cast so the call site type-checks; the wrapper never reads it.
 */
const CTX = {} as unknown as ToolExecutionContext;

/** Narrow a raw JsonValue tool result into a readable record for assertions. */
function asRecord(v: JsonValue): {
  ok?: boolean;
  adopted?: boolean;
  forgesUsed?: number;
  hint?: string;
  message?: string;
} {
  expect(typeof v).toBe("object");
  expect(v).not.toBeNull();
  return v as Record<string, never>;
}

// ---------------------------------------------------------------------------
// 1. ADOPT — passing tests ⇒ adopted:true
// ---------------------------------------------------------------------------

describe("forge_tool — a capability whose tests pass is adopted", () => {
  it("returns { ok:true, adopted:true } with a hint, and the engine spent one forge", async () => {
    const engine = new RuntimeToolForge({ codegen: passingCodegen });
    const tool = createForgeTool({ forge: engine });

    const out = asRecord(
      await tool.execute({ capability: "add_numbers", reason: "no adder tool exists" }, CTX)
    );

    expect(out.ok).toBe(true);
    expect(out.adopted).toBe(true);
    expect(out.forgesUsed).toBe(1);
    expect(typeof out.hint).toBe("string");
    expect(out.message).toContain("add_numbers");
    // The engine's own counter agrees with the reported forgesUsed.
    expect(engine.forgesUsed).toBe(1);
  });

  it("surfaces the tool under the reserved name with the required input schema", () => {
    const tool = createForgeTool({ forge: new RuntimeToolForge({ codegen: passingCodegen }) });
    expect(tool.name).toBe(FORGE_TOOL_NAME);
    expect(tool.name).toBe("forge_tool");
    expect(tool.inputSchema["required"]).toEqual(["capability"]);
    const props = tool.inputSchema["properties"] as Record<string, { type?: string }>;
    expect(props["capability"]?.type).toBe("string");
    expect(props["reason"]?.type).toBe("string");
  });
});

// ---------------------------------------------------------------------------
// 2. NO-ADOPT — tests never pass ⇒ ran but did not adopt
// ---------------------------------------------------------------------------

describe("forge_tool — a forge whose tests never pass runs but does not adopt", () => {
  it("returns { ok:true, adopted:false } within maxIterations, no hint", async () => {
    const engine = new RuntimeToolForge({
      codegen: neverPassingCodegen,
      diagnose: noOpDiagnose,
      maxIterations: 3
    });
    const tool = createForgeTool({ forge: engine });

    const out = asRecord(
      await tool.execute({ capability: "broken_add", reason: "still no adder" }, CTX)
    );

    // It RAN (ok:true) but did NOT adopt.
    expect(out.ok).toBe(true);
    expect(out.adopted).toBe(false);
    expect(out.hint).toBeUndefined();
    // A forge was attempted, so the budget was consumed.
    expect(out.forgesUsed).toBe(1);
    expect(out.message).toContain("did not adopt");
    expect(isAdoptedForge(asJson(out))).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 3. FAIL-CLOSED — empty capability does NOT call the engine
// ---------------------------------------------------------------------------

describe("forge_tool — fail-closed on an empty capability", () => {
  it("returns { ok:false } and never touches the engine (forgesUsed stays 0)", async () => {
    const engine = new RuntimeToolForge({ codegen: passingCodegen });
    const tool = createForgeTool({ forge: engine });

    const out = asRecord(await tool.execute({ capability: "   ", reason: "blank" }, CTX));

    expect(out.ok).toBe(false);
    expect(out.adopted).toBe(false);
    expect(out.message).toBe("forge_tool: 'capability' is required");
    // The engine was NOT called — its budget is untouched.
    expect(out.forgesUsed).toBe(0);
    expect(engine.forgesUsed).toBe(0);
  });

  it("also fail-closes when capability is missing entirely", async () => {
    const engine = new RuntimeToolForge({ codegen: passingCodegen });
    const tool = createForgeTool({ forge: engine });
    // No `capability` key at all.
    const out = asRecord(await tool.execute({ reason: "oops" } as never, CTX));
    expect(out.ok).toBe(false);
    expect(engine.forgesUsed).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// 4. FAIL-SOFT — a throwing engine never throws out of execute
// ---------------------------------------------------------------------------

describe("forge_tool — fail-soft when the engine errors", () => {
  it("returns { ok:false } with a 'forge_tool failed' message instead of throwing", async () => {
    // Patch the engine's forge() to throw (the wrapper must catch it). The underlying engine is itself
    // fail-soft, so we override it to PROVE the wrapper's own try/catch, not the engine's.
    const engine = new RuntimeToolForge({ codegen: throwingCodegen });
    (engine as unknown as { forge: () => Promise<never> }).forge = async () => {
      throw new Error("engine blew up");
    };
    const tool = createForgeTool({ forge: engine });

    const out = asRecord(
      await tool.execute({ capability: "anything", reason: "x" }, CTX)
    );

    expect(out.ok).toBe(false);
    expect(out.adopted).toBe(false);
    expect(out.hint).toBeUndefined();
    expect(out.message).toContain("forge_tool failed");
    expect(out.message).toContain("engine blew up");
  });
});

// ---------------------------------------------------------------------------
// 5. GOVERNANCE — the tool is non-readOnly + moderate-risk (mutating / approval-eligible)
// ---------------------------------------------------------------------------

describe("forge_tool — governance annotations", () => {
  it("is marked non-readOnly with moderate risk and a title (forging writes + tests code)", () => {
    const tool = createForgeTool({ forge: new RuntimeToolForge({ codegen: passingCodegen }) });
    expect(tool.annotations?.readOnly).toBe(false);
    // "medium" is the codebase's canonical ToolRiskLevel for moderate risk (low|medium|high|critical).
    expect(tool.annotations?.risk).toBe("medium");
    expect(tool.annotations?.title).toBe("Forge a tool");
  });
});

// ---------------------------------------------------------------------------
// 6. DETERMINISM — two identical calls on fresh engines agree
// ---------------------------------------------------------------------------

describe("forge_tool — determinism", () => {
  it("two identical calls on fresh engines produce identical results", async () => {
    const run = async (): Promise<JsonValue> => {
      const tool = createForgeTool({ forge: new RuntimeToolForge({ codegen: passingCodegen }) });
      return tool.execute({ capability: "add_numbers", reason: "no adder tool exists" }, CTX);
    };
    const a = asRecord(await run());
    const b = asRecord(await run());

    expect({ ok: a.ok, adopted: a.adopted, forgesUsed: a.forgesUsed, message: a.message }).toEqual({
      ok: b.ok,
      adopted: b.adopted,
      forgesUsed: b.forgesUsed,
      message: b.message
    });
    expect(a.hint).toBe(b.hint);
    expect(a.adopted).toBe(true);
  });

  it("the never-adopt path is also deterministic", async () => {
    const run = async (): Promise<JsonValue> => {
      const tool = createForgeTool({
        forge: new RuntimeToolForge({ codegen: neverPassingCodegen, diagnose: noOpDiagnose, maxIterations: 2 })
      });
      return tool.execute({ capability: "broken_add", reason: "x" }, CTX);
    };
    const a = asRecord(await run());
    const b = asRecord(await run());
    expect(a.adopted).toBe(false);
    expect(a.adopted).toBe(b.adopted);
    expect(a.forgesUsed).toBe(b.forgesUsed);
  });
});

// ---------------------------------------------------------------------------
// 7. isAdoptedForge helper
// ---------------------------------------------------------------------------

describe("isAdoptedForge — defensive read of the raw result", () => {
  it("is true only when adopted === true on an object result", () => {
    expect(isAdoptedForge({ adopted: true, ok: true } as JsonValue)).toBe(true);
    expect(isAdoptedForge({ adopted: false, ok: true } as JsonValue)).toBe(false);
    expect(isAdoptedForge({ ok: true } as JsonValue)).toBe(false);
    // Non-object / wrong shapes never count as adopted.
    expect(isAdoptedForge(null)).toBe(false);
    expect(isAdoptedForge("adopted" as JsonValue)).toBe(false);
    expect(isAdoptedForge([{ adopted: true }] as unknown as JsonValue)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// protocol constant
// ---------------------------------------------------------------------------

describe("protocol constant", () => {
  it("exposes the expected protocol id", () => {
    expect(OMEGA_FORGE_TOOL_PROTOCOL).toBe("omega-forge-tool/v0");
  });
});

/** Re-serialize a narrowed record back into a JsonValue for isAdoptedForge probing. */
function asJson(rec: { ok?: boolean; adopted?: boolean; forgesUsed?: number; hint?: string; message?: string }): JsonValue {
  return rec as JsonValue;
}
