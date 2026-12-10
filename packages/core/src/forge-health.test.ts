/**
 * Tests for the RUNTIME HEALTH LEDGER (Part 2) + the SELF-HEAL loop (Part 3).
 *
 * Part 2: a forged tool's execute path reports each call's outcome (ok/empty/error) to a per-tool ledger,
 * independent of the task oracle's successes/failures. The motivating failure (`return eval(input.code)`
 * returns undefined for most code) shows up as a high empty-rate the ledger can flag.
 *
 * Part 3: when self-heal is on, the forge repairs unhealthy tools (re-forge, admission-gated) and retires
 * the unrepairable ones after K attempts. Retirement persists + is skipped on the next load (reversible).
 *
 * All deterministic, offline — mock codegen, no LLM/Docker.
 */

import { describe, expect, it } from "vitest";
import {
  ToolHealthLedger,
  InMemoryToolHealthStore,
  compileForgedToolDefinition,
  makeForgedToolRecord,
  isUnhealthy,
  isQuarantinedToolHealthRecord,
  emptyRate,
  InMemoryForgedToolStore,
  type ForgedToolRecord
} from "./forged-tool-persistence.js";
import { RuntimeToolForge } from "./runtime-tool-forge.js";
import { createImproveTool } from "./forge-tool.js";
import type { IterativeCodegenPort, IterativeCodegenOutput } from "./tool-forge-loop.js";

// ---------------------------------------------------------------------------
// Part 2 — health ledger classification + queries
// ---------------------------------------------------------------------------

describe("ToolHealthLedger — execution-attributed health, independent of the oracle", () => {
  it("classifies ok/empty/error and computes empty-rate + unhealthy", () => {
    const led = new ToolHealthLedger();
    led.recordCall("t", "ok");
    led.recordCall("t", "empty");
    led.recordCall("t", "empty");
    led.recordCall("t", "error");
    const r = led.get("t");
    expect(r.calls).toBe(4);
    expect(r.emptyCalls).toBe(2);
    expect(r.errorCalls).toBe(1);
    expect(emptyRate(r)).toBeCloseTo(0.5, 6);
    // empty+error = 3/4 = 0.75 > 0.5 over >= 4 calls (minCalls 4) → unhealthy
    expect(isUnhealthy(r, 0.5, 4)).toBe(true);
  });

  it("a healthy tool (mostly ok) is NOT flagged", () => {
    const led = new ToolHealthLedger();
    for (let i = 0; i < 10; i += 1) led.recordCall("good", "ok");
    led.recordCall("good", "empty");
    expect(isUnhealthy(led.get("good"), 0.5, 5)).toBe(false);
    expect(led.unhealthy(0.5, 5).map((r) => r.name)).not.toContain("good");
  });

  it("does not flag below minCalls (avoids reacting to noise)", () => {
    const led = new ToolHealthLedger();
    led.recordCall("x", "empty");
    led.recordCall("x", "empty");
    expect(isUnhealthy(led.get("x"), 0.5, 5)).toBe(false);
  });

  it("ingests empty_result_consumed trips as an independent health input", () => {
    const led = new ToolHealthLedger();
    led.recordEmptyConsumed("t");
    led.recordEmptyConsumed("t");
    expect(led.get("t").emptyConsumedTrips).toBe(2);
  });

  it("empty_result_consumed trips contribute to unhealthy and quarantine decisions", () => {
    const led = new ToolHealthLedger();
    led.recordEmptyConsumed("archived-wrapper");
    led.recordEmptyConsumed("archived-wrapper");
    led.recordEmptyConsumed("archived-wrapper");
    const record = led.get("archived-wrapper");
    expect(isUnhealthy(record, 0.5, 3)).toBe(true);
    expect(isQuarantinedToolHealthRecord(record)).toBe(true);
  });

  it("quarantines repeatedly empty tools before repair attempts", () => {
    const led = new ToolHealthLedger();
    led.recordCall("empty-tool", "empty");
    led.recordCall("empty-tool", "empty");
    led.recordCall("empty-tool", "empty");
    expect(isQuarantinedToolHealthRecord(led.get("empty-tool"))).toBe(true);
  });

  it("persists to and rehydrates from an injected store", () => {
    const store = new InMemoryToolHealthStore();
    const a = new ToolHealthLedger(store);
    a.recordCall("t", "empty");
    a.recordCall("t", "ok");
    // A fresh ledger over the same store sees the accumulated counts.
    const b = new ToolHealthLedger(store);
    expect(b.get("t").calls).toBe(2);
    expect(b.get("t").emptyCalls).toBe(1);
  });
});

describe("compileForgedToolDefinition — execute path records health", () => {
  it("records an empty result for a tool that returns undefined", async () => {
    const led = new ToolHealthLedger();
    const rec = makeForgedToolRecord({
      name: "shim",
      description: "returns undefined",
      code: "function shim(input){ return undefined; }"
    });
    const tool = compileForgedToolDefinition(rec, led)!;
    await tool.execute({ x: 1 } as never, {} as never);
    expect(led.get("shim").emptyCalls).toBe(1);
    expect(led.get("shim").calls).toBe(1);
  });

  it("records ok for a real value and error for a throwing body (0 is NOT empty)", async () => {
    const led = new ToolHealthLedger();
    const zero = compileForgedToolDefinition(
      makeForgedToolRecord({ name: "z", description: "", code: "function z(input){ return 0; }" }),
      led
    )!;
    await zero.execute({} as never, {} as never);
    expect(led.get("z").emptyCalls).toBe(0); // 0 is a real value
    expect(led.get("z").calls).toBe(1);

    const boom = compileForgedToolDefinition(
      makeForgedToolRecord({ name: "boom", description: "", code: "function boom(input){ throw new Error('x'); }" }),
      led
    )!;
    await boom.execute({} as never, {} as never);
    expect(led.get("boom").errorCalls).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// Part 3 — self-heal: repair + retire, gated by selfHeal
// ---------------------------------------------------------------------------

/** Codegen that returns a tool whose body is configurable per construction (for repair scenarios). Its one test can
 *  fail: the result must hold the string "a" (each repair body that works echoes `input.x`); a `matches` test with an
 *  empty `expected` cannot fail, and the forge refuses it (ForgeNoTestsError source `cannot-fail`). */
const codegenReturning = (code: string, schema: Record<string, unknown> = { x: { type: "string" } }): IterativeCodegenPort => ({
  generate: (): IterativeCodegenOutput => ({
    code,
    description: "test tool",
    tests: [{ name: "echoes x", input: { x: "a" }, assertion: "matches", expected: '"a' }],
    inputSchema: schema as never
  })
});

describe("self-heal is GATED — default OFF does nothing", () => {
  it("runHealthPass is a no-op without selfHeal", async () => {
    const store = new InMemoryForgedToolStore([
      makeForgedToolRecord({ name: "bad", description: "", code: "function bad(input){ return undefined; }" })
    ]);
    const led = new ToolHealthLedger();
    for (let i = 0; i < 6; i += 1) led.recordCall("bad", "empty"); // clearly unhealthy
    const forge = new RuntimeToolForge({ codegen: codegenReturning("function f(input){ return 1; }"), store, health: led /* selfHeal omitted */ });
    const pass = await forge.runHealthPass();
    expect(pass.repaired).toEqual([]);
    expect(pass.retired).toEqual([]);
    // The bad tool is still registered + not retired on disk.
    expect(store.load().find((r) => r.name === "bad")?.retired).toBeUndefined();
  });
});

describe("self-heal ON — repairs a fixable tool", () => {
  it("re-forges an unhealthy tool with a passing repair body and adopts it", async () => {
    const store = new InMemoryForgedToolStore([
      makeForgedToolRecord({ name: "fixme", description: "", code: "function fixme(input){ return undefined; }", capability: "do x" })
    ]);
    const led = new ToolHealthLedger();
    for (let i = 0; i < 6; i += 1) led.recordCall("fixme", "empty");
    // The repair codegen emits a GOOD body that returns a non-empty value (passes admission + probe).
    const repairGood = codegenReturning("function fixme(input){ return { value: String(input.x) + '!' }; }");
    const forge = new RuntimeToolForge({ codegen: repairGood, store, health: led, selfHeal: true, unhealthyMinCalls: 5 });
    const pass = await forge.runHealthPass();
    expect(pass.repaired).toContain("fixme");
    // The persisted code is the repaired one (version bumped), not retired.
    const saved = store.load().find((r) => r.name === "fixme")!;
    expect(saved.code).toContain("value");
    expect(saved.retired).not.toBe(true);
    expect(saved.version).toBeGreaterThan(1);
  });
});

describe("self-heal ON — retires an UNFIXABLE tool after K attempts", () => {
  it("re-forge that keeps failing leads to retirement; retired tool is not re-registered on next load", async () => {
    const store = new InMemoryForgedToolStore([
      makeForgedToolRecord({ name: "doomed", description: "", code: "function doomed(input){ return undefined; }", capability: "do y" })
    ]);
    const led = new ToolHealthLedger();
    for (let i = 0; i < 6; i += 1) led.recordCall("doomed", "empty");
    // The repair codegen ALSO emits a useless body → admission rejects it → repair never adopts.
    const repairBad = codegenReturning("function doomed(input){ return undefined; }");
    const forge = new RuntimeToolForge({
      codegen: repairBad,
      store,
      health: led,
      selfHeal: true,
      unhealthyMinCalls: 5,
      maxRepairAttempts: 2
    });

    // Pass 1 + 2: two failed repair attempts (repairAttempts -> 1, then 2). Pass 3: budget exhausted → retire.
    await forge.runHealthPass();
    await forge.runHealthPass();
    const third = await forge.runHealthPass();
    expect(third.retired).toContain("doomed");

    const saved = store.load().find((r) => r.name === "doomed")!;
    expect(saved.retired).toBe(true);

    // A FRESH forge over the same store does NOT re-register the retired tool.
    const fresh = new RuntimeToolForge({ codegen: repairBad, store, health: new ToolHealthLedger() });
    expect(fresh.getRegisteredTool("doomed")).toBeUndefined();
  });
});

describe("improve_tool meta-tool — mirrors createForgeTool, fail-closed", () => {
  it("runs a self-heal pass and reports the outcome without throwing", async () => {
    const store = new InMemoryForgedToolStore([
      makeForgedToolRecord({ name: "fixme2", description: "", code: "function fixme2(input){ return undefined; }", capability: "z" })
    ]);
    const led = new ToolHealthLedger();
    for (let i = 0; i < 6; i += 1) led.recordCall("fixme2", "empty");
    const forge = new RuntimeToolForge({
      codegen: codegenReturning("function fixme2(input){ return { ok: String(input.x) }; }"),
      store,
      health: led,
      selfHeal: true,
      unhealthyMinCalls: 5
    });
    const tool = createImproveTool({ forge });
    const out = (await tool.execute({} as never, {} as never)) as { ok: boolean; repaired: string[] };
    expect(out.ok).toBe(true);
    expect(out.repaired).toContain("fixme2");
  });

  it("reports unhealthy set when self-heal is OFF (no mutation)", async () => {
    const led = new ToolHealthLedger();
    for (let i = 0; i < 6; i += 1) led.recordCall("bad3", "empty");
    const store = new InMemoryForgedToolStore([
      makeForgedToolRecord({ name: "bad3", description: "", code: "function bad3(input){ return undefined; }" })
    ]);
    const forge = new RuntimeToolForge({ codegen: codegenReturning("function f(input){ return 1; }"), store, health: led, unhealthyMinCalls: 5 });
    const tool = createImproveTool({ forge });
    const out = (await tool.execute({} as never, {} as never)) as { ok: boolean; unhealthy: string[]; repaired: string[] };
    expect(out.ok).toBe(true);
    expect(out.unhealthy).toContain("bad3");
    expect(out.repaired).toEqual([]);
  });
});
