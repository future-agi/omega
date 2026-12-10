/**
 * Tests for `omega-runtime-tool-forge/v0` — the mid-task tool-forge organ.
 *
 * FALSIFIABLE PROOFS (all deterministic, offline — NO Docker / LLM / real sandbox):
 *  1. HAPPY PATH — a forge whose self-tests GENUINELY pass is adopted (adopted:true, hint set),
 *     and the tool is callable via the loop receipt.
 *  2. NEVER-PASSES — a forge whose self-tests never pass is NOT adopted within maxIterations
 *     (adopted:false, abandonedReason 'max-rounds'); forgesUsed still incremented.
 *  3. BUDGET — the per-run budget caps how many forge() calls actually attempt a forge.
 *  4. DETERMINISM — identical inputs ⇒ identical adopted/forgesUsed/round-count.
 *  5. FAIL-SOFT — a codegen port that THROWS degrades to adopted:false (no throw out of forge()).
 *  6. PURE HELPERS — runForgedTest honours each assertion kind; createForgeEmbedder is deterministic.
 */

import { describe, expect, it } from "vitest";
import {
  RuntimeToolForge,
  OMEGA_RUNTIME_TOOL_FORGE_PROTOCOL,
  runForgedTest,
  createForgeEmbedder,
  makeTestExecutingValidator,
  type ToolForgeResult
} from "./runtime-tool-forge.js";
import type {
  IterativeCodegenPort,
  IterativeCodegenOutput,
  DiagnosePort,
  ForgedTest
} from "./tool-forge-loop.js";
import type { ForgeLoopResult } from "./tool-forge-loop.js";
import { InMemoryForgedToolStore } from "./forged-tool-persistence.js";

// ---------------------------------------------------------------------------
// Deterministic mock ports — code bodies are REAL: the organ's validator executes them.
// ---------------------------------------------------------------------------

/** A codegen port that emits a PARAMETERIZED adder whose self-tests genuinely PASS. */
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

/**
 * A codegen port that emits a PARAMETERIZED function (passes CREATOR-lint) whose self-tests
 * NEVER pass (the implementation returns the wrong value). With a no-op diagnose this
 * deterministically exhausts maxIterations.
 */
const neverPassingCodegen: IterativeCodegenPort = {
  generate: (): IterativeCodegenOutput => ({
    code: `function broken_add(input) { return input.a - input.b; }`,
    description: "Claims to add but subtracts",
    tests: [{ name: "should add", input: { a: 4, b: 1 }, assertion: "equals", expected: 5 }],
    inputSchema: { a: { type: "number" }, b: { type: "number" } }
  })
};

/** A no-op diagnose: re-emit the prior code so a never-passing forge deterministically hits max-rounds. */
const noOpDiagnose: DiagnosePort = (attempt) => ({
  kind: "fix-tool",
  explanation: "no real patch",
  patchedCode: attempt.code,
  patchedTests: attempt.tests as ForgedTest[]
});

/** A codegen port that THROWS (proves fail-soft). */
const throwingCodegen: IterativeCodegenPort = {
  generate: () => {
    throw new Error("codegen exploded");
  }
};

const INPUT = { capability: "add_numbers", reason: "no adder tool exists", turn: 1 } as const;

// ---------------------------------------------------------------------------
// 1. HAPPY PATH
// ---------------------------------------------------------------------------

describe("forged tool name is capped (provider tool-name limit — a long name 400s the whole request)", () => {
  it("a 200-char capability yields a registered tool name <= 64 chars", async () => {
    const forge = new RuntimeToolForge({ codegen: passingCodegen });
    const result = await forge.forge({ capability: "a".repeat(200), reason: "very long capability", turn: 1 });
    expect(result.adopted).toBe(true);
    // The ACTUAL registered tool name (what is sent to the provider) must be within the cap — this is
    // the value that 400'd the whole request in the live full-organ run before the fix.
    const tools = forge.registeredTools();
    expect(tools.length).toBeGreaterThan(0);
    for (const tool of tools) {
      expect(tool.name.length).toBeLessThanOrEqual(64);
    }
  });
});

describe("forge MEMORY — a forged tool survives to the next run via a store", () => {
  it("persists on adopt, and a NEW forge with the same store has it callable from turn 0 (no re-forge)", async () => {
    const store = new InMemoryForgedToolStore();
    const forgeA = new RuntimeToolForge({ codegen: passingCodegen, store, now: () => "2026-06-17T00:00:00.000Z" });
    const result = await forgeA.forge(INPUT);
    expect(result.adopted).toBe(true);
    // The adopted tool's identity + proven code body were saved.
    const saved = store.load();
    expect(saved.some((r) => r.name === "add_numbers")).toBe(true);
    expect(saved.find((r) => r.name === "add_numbers")?.code).toContain("add_numbers");

    // A FRESH forge ("next run") opens the SAME store: the tool is recompiled + registered WITHOUT
    // forging — the agent KEEPS what it built. forgesUsed stays 0; the tool runs its persisted code.
    const forgeB = new RuntimeToolForge({ codegen: passingCodegen, store });
    expect(forgeB.forgesUsed).toBe(0);
    const tool = forgeB.getRegisteredTool("add_numbers");
    expect(tool).toBeDefined();
    const out = await tool!.execute(
      { a: 2, b: 40, callId: "c1" } as unknown as Parameters<NonNullable<typeof tool>["execute"]>[0],
      {} as unknown as Parameters<NonNullable<typeof tool>["execute"]>[1]
    );
    expect(out).toBe(42);
  });

  it("without a store, a forged tool does NOT persist (in-memory only, byte-identical to before)", async () => {
    const forge = new RuntimeToolForge({ codegen: passingCodegen });
    await forge.forge(INPUT);
    const fresh = new RuntimeToolForge({ codegen: passingCodegen });
    expect(fresh.getRegisteredTool("add_numbers")).toBeUndefined();
  });
});

describe("happy path — a forge whose tests pass is adopted", () => {
  it("adopts the tool, sets a hint, and reports forgesUsed=1", async () => {
    const forge = new RuntimeToolForge({ codegen: passingCodegen });
    const result = await forge.forge(INPUT);

    expect(result.adopted).toBe(true);
    expect(result.hint).toBeTypeOf("string");
    expect(result.hint).toContain("add_numbers");
    expect(result.forgesUsed).toBe(1);
    expect(forge.forgesUsed).toBe(1);

    // The underlying loop result registered a callable tool.
    const loop = result.result as ForgeLoopResult;
    expect(loop.applied).toBe(true);
    expect(loop.registeredName).toBe("add_numbers");
    expect(typeof loop.rollback).toBe("function");
  });

  it("adopts in exactly one round when the first forge's tests pass", async () => {
    const forge = new RuntimeToolForge({ codegen: passingCodegen });
    const result = await forge.forge(INPUT);
    const loop = result.result as ForgeLoopResult;
    expect(loop.rounds).toHaveLength(1);
    expect(loop.rounds[0]?.verdict).toBe("pass");
  });

  // THE ANTI-THEATER PROOF: the adopted tool must RUN ITS FORGED CODE, not return a placeholder.
  // This fails on the old provenToolFactory (which returned a hardcoded content:"ok" and threw the
  // forged body away) and passes only because execute now compiles+runs the proven code.
  it("the ADOPTED tool actually RUNS the forged code and returns the COMPUTED result (not 'ok')", async () => {
    const forge = new RuntimeToolForge({ codegen: passingCodegen });
    const result = await forge.forge(INPUT);
    expect(result.adopted).toBe(true);

    // Reach the live, adopted tool and CALL it with fresh inputs the tests never used.
    const tool = forge.getRegisteredTool("add_numbers");
    expect(tool).toBeDefined();
    // execute returns the forged function's RAW output (the registry wraps it into ToolResult.content).
    const out = await tool!.execute(
      { a: 5, b: 7, callId: "c1" } as unknown as Parameters<NonNullable<typeof tool>["execute"]>[0],
      {} as unknown as Parameters<NonNullable<typeof tool>["execute"]>[1]
    );
    // The forged `add_numbers(input){ return input.a + input.b }` must compute 12 — proof it ran the
    // forged body. The old stub would have returned the string "ok".
    expect(out).toBe(12);
    expect(out).not.toBe("ok");

    // And it's genuinely parameterized (different inputs → different computed output).
    const out2 = await tool!.execute(
      { a: 100, b: -1, callId: "c2" } as unknown as Parameters<NonNullable<typeof tool>["execute"]>[0],
      {} as unknown as Parameters<NonNullable<typeof tool>["execute"]>[1]
    );
    expect(out2).toBe(99);
  });

  it("tolerates off-convention codegen: a forged MULTI-ARG function still runs (arity adaptation)", async () => {
    // The model declared `(a, b)` instead of the single-`input` convention. The materializer must
    // adapt by spreading the input object's values, so the tool computes instead of returning NaN.
    const multiArgCodegen: IterativeCodegenPort = {
      generate: () => ({
        code: `function multiply(a, b) { return a * b; }`,
        description: "multiplies two numbers",
        tests: [{ name: "2x3", input: { a: 2, b: 3 }, assertion: "equals", expected: 6 }],
        inputSchema: { a: { type: "number" }, b: { type: "number" } }
      })
    };
    const forge = new RuntimeToolForge({ codegen: multiArgCodegen });
    const result = await forge.forge({ capability: "multiply", reason: "no multiply tool", turn: 1 });
    expect(result.adopted).toBe(true); // its self-test {a:2,b:3}->6 passed via the adaptation
    const tool = forge.getRegisteredTool("multiply");
    const out = await tool!.execute(
      { a: 23, b: 19, callId: "m1" } as unknown as Parameters<NonNullable<typeof tool>["execute"]>[0],
      {} as unknown as Parameters<NonNullable<typeof tool>["execute"]>[1]
    );
    expect(out).toBe(437);
  });

  it("registeredTools() surfaces the adopted tool for the runtime to sync into the live allowlist", async () => {
    const forge = new RuntimeToolForge({ codegen: passingCodegen });
    expect(forge.registeredTools()).toHaveLength(0);
    await forge.forge(INPUT);
    const tools = forge.registeredTools();
    expect(tools.map((t) => t.name)).toContain("add_numbers");
  });
});

// ---------------------------------------------------------------------------
// 2. NEVER-PASSES — not adopted within maxIterations
// ---------------------------------------------------------------------------

describe("never-passing forge is NOT adopted within maxIterations", () => {
  it("abandons with max-rounds after maxIterations failing rounds", async () => {
    const forge = new RuntimeToolForge({
      codegen: neverPassingCodegen,
      diagnose: noOpDiagnose,
      maxIterations: 3
    });
    const result = await forge.forge(INPUT);

    expect(result.adopted).toBe(false);
    expect(result.hint).toBeUndefined();
    // Budget was still consumed (a forge was attempted).
    expect(result.forgesUsed).toBe(1);

    const loop = result.result as ForgeLoopResult;
    expect(loop.applied).toBe(false);
    expect(loop.abandonedReason).toBe("max-rounds");
    // Exactly maxIterations rounds, all failing.
    expect(loop.rounds).toHaveLength(3);
    expect(loop.rounds.every((r) => r.verdict === "fail")).toBe(true);
    // No tool registered.
    expect(loop.registeredName).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// 3. BUDGET — per-run cap on forge() calls
// ---------------------------------------------------------------------------

describe("per-run budget caps forge() calls", () => {
  it("attempts at most maxForgesPerRun forges, then returns budget-exhausted no-ops", async () => {
    const forge = new RuntimeToolForge({ codegen: passingCodegen, maxForgesPerRun: 2 });

    // Distinct capabilities so each adoption registers a different tool name (no duplicate-name block).
    const r1 = await forge.forge({ capability: "cap_one", reason: "gap one", turn: 1 });
    const r2 = await forge.forge({ capability: "cap_two", reason: "gap two", turn: 2 });
    const r3 = await forge.forge({ capability: "cap_three", reason: "gap three", turn: 3 });

    expect(r1.adopted).toBe(true);
    expect(r2.adopted).toBe(true);
    // Third call is over budget — no forge attempted.
    expect(r3.adopted).toBe(false);
    expect(forge.forgesUsed).toBe(2);
    expect(r3.forgesUsed).toBe(2);
    expect((r3.result as { abandonedReason?: string }).abandonedReason).toBe("forge-budget-exhausted");
  });

  it("does not consume budget for an empty capability", async () => {
    const forge = new RuntimeToolForge({ codegen: passingCodegen, maxForgesPerRun: 3 });
    const result = await forge.forge({ capability: "   ", reason: "blank", turn: 1 });

    expect(result.adopted).toBe(false);
    expect(result.forgesUsed).toBe(0);
    expect((result.result as { abandonedReason?: string }).abandonedReason).toBe("empty-capability");
  });
});

// ---------------------------------------------------------------------------
// 4. DETERMINISM
// ---------------------------------------------------------------------------

describe("determinism — identical inputs produce identical outcomes", () => {
  it("two fresh organs with identical inputs agree on adopted/forgesUsed/round-count", async () => {
    const summarize = (r: ToolForgeResult) => {
      const loop = r.result as ForgeLoopResult;
      return {
        adopted: r.adopted,
        forgesUsed: r.forgesUsed,
        roundCount: loop.rounds.length,
        registeredName: loop.registeredName,
        abandonedReason: loop.abandonedReason
      };
    };

    const forgeA = new RuntimeToolForge({ codegen: passingCodegen });
    const forgeB = new RuntimeToolForge({ codegen: passingCodegen });
    const a = summarize(await forgeA.forge(INPUT));
    const b = summarize(await forgeB.forge(INPUT));

    expect(a).toEqual(b);
    expect(a.adopted).toBe(true);
  });

  it("the never-passing path is also deterministic", async () => {
    const mk = () => new RuntimeToolForge({ codegen: neverPassingCodegen, diagnose: noOpDiagnose, maxIterations: 2 });
    const a = await mk().forge(INPUT);
    const b = await mk().forge(INPUT);
    expect((a.result as ForgeLoopResult).rounds.length).toBe((b.result as ForgeLoopResult).rounds.length);
    expect(a.adopted).toBe(b.adopted);
    expect(a.adopted).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 5. FAIL-SOFT
// ---------------------------------------------------------------------------

describe("fail-soft — a throwing codegen never throws out of forge()", () => {
  it("returns adopted:false with a forge-error result instead of throwing", async () => {
    const forge = new RuntimeToolForge({ codegen: throwingCodegen });
    const result = await forge.forge(INPUT);

    expect(result.adopted).toBe(false);
    expect(result.hint).toBeUndefined();
    expect((result.result as { abandonedReason?: string }).abandonedReason).toBe("forge-error");
    expect((result.result as { error?: string }).error).toContain("codegen exploded");
    // Budget WAS consumed (the forge was attempted before the throw).
    expect(result.forgesUsed).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// 6. PURE HELPERS
// ---------------------------------------------------------------------------

describe("runForgedTest — honours each assertion kind", () => {
  const adder = (input: { a?: number; b?: number }) => (input.a ?? 0) + (input.b ?? 0);
  const thrower = () => {
    throw new Error("boom");
  };

  it("equals passes on a matching deep value and fails on a mismatch", () => {
    expect(runForgedTest(adder as (i: never) => unknown, { name: "ok", input: { a: 2, b: 3 }, assertion: "equals", expected: 5 })).toBe(true);
    expect(runForgedTest(adder as (i: never) => unknown, { name: "no", input: { a: 2, b: 3 }, assertion: "equals", expected: 6 })).toBe(false);
  });

  it("equals tolerates floating-point rounding, and only rounding", () => {
    // A live forge run (Gemini on Vertex AI) wrote a correct percentile tool whose own test expected
    // 9.55; JavaScript computes 9.549999999999999, and an exact comparison refused the tool.
    const percentile = (input: { numbers?: number[]; p?: number }) => {
      const sorted = [...(input.numbers ?? [])].sort((a, b) => a - b);
      const index = ((input.p ?? 0) / 100) * (sorted.length - 1);
      const low = Math.floor(index);
      const high = Math.ceil(index);
      return sorted[low]! + (index - low) * (sorted[high]! - sorted[low]!);
    };
    const ten = { numbers: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10], p: 95 };
    expect(percentile(ten)).not.toBe(9.55);
    expect(runForgedTest(percentile as (i: never) => unknown, { name: "p95", input: ten, assertion: "equals", expected: 9.55 })).toBe(true);
    const wrapped = (input: never) => ({ values: [percentile(input), 1] });
    expect(runForgedTest(wrapped, { name: "deep", input: ten as never, assertion: "equals", expected: { values: [9.55, 1] } })).toBe(true);
    // A real difference still fails, however small next to the value.
    expect(runForgedTest(percentile as (i: never) => unknown, { name: "off", input: ten, assertion: "equals", expected: 9.5 })).toBe(false);
    expect(runForgedTest((() => 1_000_001) as (i: never) => unknown, { name: "int", input: {}, assertion: "equals", expected: 1_000_000 })).toBe(false);
    expect(runForgedTest((() => "9.55") as (i: never) => unknown, { name: "type", input: {}, assertion: "equals", expected: 9.55 })).toBe(false);
    // Below 1 the tolerance is an absolute 1e-9, so 0.1 + 0.2 - 0.3 passes for 0, and so do two
    // different values both under 1e-9. Above 1 it scales with the larger value.
    expect(runForgedTest((() => 0.1 + 0.2 - 0.3) as (i: never) => unknown, { name: "zero", input: {}, assertion: "equals", expected: 0 })).toBe(true);
    expect(runForgedTest((() => 1e-12) as (i: never) => unknown, { name: "tiny", input: {}, assertion: "equals", expected: 5e-10 })).toBe(true);
    expect(runForgedTest((() => 1e-6) as (i: never) => unknown, { name: "small", input: {}, assertion: "equals", expected: 2e-6 })).toBe(false);
    expect(runForgedTest((() => 1e12 + 100) as (i: never) => unknown, { name: "large", input: {}, assertion: "equals", expected: 1e12 })).toBe(true);
  });

  it("throws passes only when the implementation throws", () => {
    expect(runForgedTest(thrower as (i: never) => unknown, { name: "throws", input: {}, assertion: "throws", expected: null })).toBe(true);
    expect(runForgedTest(adder as (i: never) => unknown, { name: "no-throw", input: { a: 1, b: 1 }, assertion: "throws", expected: null })).toBe(false);
  });

  it("matches passes on a substring of the stringified result", () => {
    const greet = (input: { name?: string }) => `Hello, ${input.name}!`;
    expect(runForgedTest(greet as (i: never) => unknown, { name: "match", input: { name: "Ada" }, assertion: "matches", expected: "Ada" })).toBe(true);
    expect(runForgedTest(greet as (i: never) => unknown, { name: "no-match", input: { name: "Ada" }, assertion: "matches", expected: "Bob" })).toBe(false);
  });
});

describe("createForgeEmbedder — deterministic embedding", () => {
  it("produces byte-identical vectors for identical text and differs for different text", () => {
    const e = createForgeEmbedder();
    const v1 = e.embed("parse_csv") as number[];
    const v2 = e.embed("parse_csv") as number[];
    const v3 = e.embed("totally_different") as number[];
    expect(v1).toEqual(v2);
    expect(v1).not.toEqual(v3);
    // Unit-normalized (or zero for empty input).
    const mag = Math.sqrt(v1.reduce((s, x) => s + x * x, 0));
    expect(mag).toBeCloseTo(1, 6);
  });
});

describe("makeTestExecutingValidator — genuine out-of-band test gate", () => {
  it("reports failed test names for an implementation that fails its own tests", () => {
    const validator = makeTestExecutingValidator();
    const result = validator(
      {
        proposedName: "broken",
        proposedDescription: "broken tool",
        metadata: {
          code: "function broken(input) { return input.a - input.b; }",
          tests: [{ name: "should add", input: { a: 4, b: 1 }, assertion: "equals", expected: 5 }] as unknown as never
        }
      } as never,
      undefined as never
    );
    // SandboxToolValidator may be sync here.
    const r = result as { ok: boolean; detail?: { failedTests?: string[] } };
    expect(r.ok).toBe(false);
    expect(r.detail?.failedTests).toContain("should add");
  });

  it("returns ok:true when every forged test passes", () => {
    const validator = makeTestExecutingValidator();
    const result = validator(
      {
        proposedName: "adder",
        proposedDescription: "adder tool",
        metadata: {
          code: "function adder(input) { return input.a + input.b; }",
          tests: [{ name: "adds", input: { a: 4, b: 1 }, assertion: "equals", expected: 5 }] as unknown as never
        }
      } as never,
      undefined as never
    );
    expect((result as { ok: boolean }).ok).toBe(true);
  });
});

describe("protocol constant", () => {
  it("exposes the expected protocol id", () => {
    expect(OMEGA_RUNTIME_TOOL_FORGE_PROTOCOL).toBe("omega-runtime-tool-forge/v0");
  });
});

// ---------------------------------------------------------------------------
// 7. G1 — the DIAGNOSE port actually drives a multi-round revise (NOT a no-op)
// ---------------------------------------------------------------------------

describe("G1 — a real diagnose port runs the multi-round revise→retest loop", () => {
  /**
   * Round 1 emits a body whose self-test FAILS (subtracts instead of adds). A real diagnose port
   * supplies a corrected `patchedCode` that PASSES. The loop must call the diagnose port and feed the
   * patch into round 2, which adopts. With the default NOOP diagnose (no port injected) the same forge
   * would re-emit the failing code every round and NEVER adopt — this is the exact dead-path the G1
   * wiring fix unblocks (the live forge previously passed no diagnose → NOOP_DIAGNOSE).
   */
  const failingThenFixableCodegen: IterativeCodegenPort = {
    generate: (): IterativeCodegenOutput => ({
      code: `function add_numbers(input) { return input.a - input.b; }`, // WRONG on round 1
      description: "Adds two numbers from the input object",
      tests: [{ name: "adds", input: { a: 4, b: 1 }, assertion: "equals", expected: 5 }],
      inputSchema: { a: { type: "number" }, b: { type: "number" } }
    })
  };

  it("calls the diagnose port and adopts via the patched code (vs NOOP which never adopts)", async () => {
    let diagnoseCalls = 0;
    const fixingDiagnose: DiagnosePort = (attempt) => {
      diagnoseCalls += 1;
      return {
        kind: "fix-tool",
        explanation: "subtraction is wrong; use addition",
        patchedCode: `function add_numbers(input) { return input.a + input.b; }`, // CORRECT
        patchedTests: attempt.tests as ForgedTest[]
      };
    };

    const withDiagnose = new RuntimeToolForge({ codegen: failingThenFixableCodegen, diagnose: fixingDiagnose, maxIterations: 4 });
    const adopted = await withDiagnose.forge(INPUT);
    expect(diagnoseCalls).toBeGreaterThanOrEqual(1); // the multi-round loop fired
    expect(adopted.adopted).toBe(true); // the patched code passed and was adopted
    expect((adopted.result as ForgeLoopResult).rounds.length).toBeGreaterThanOrEqual(2); // round 1 fail + round 2 pass

    // CONTROL: the identical codegen with the DEFAULT (no-op) diagnose never adopts — proving the port
    // (not the codegen) is what closes the loop. This is the live regression G1 fixes.
    const noDiagnose = new RuntimeToolForge({ codegen: failingThenFixableCodegen, maxIterations: 4 });
    const notAdopted = await noDiagnose.forge(INPUT);
    expect(notAdopted.adopted).toBe(false);
    expect((notAdopted.result as ForgeLoopResult).abandonedReason).toBe("max-rounds");
  });
});

// ---------------------------------------------------------------------------
// 8. G2 — ONE persistent, seeded SkillLibrary primes retrieval across calls + runs
// ---------------------------------------------------------------------------

describe("G2 — the SkillLibrary is persistent (reused across forge calls) and seeded from the store", () => {
  /**
   * A codegen that RECORDS the retrieved peer skills it is handed each call. Previously every forge()
   * built a FRESH empty library, so retrieval always returned [] and the end-of-loop append was thrown
   * away. With the persistent library, a skill proven on call #1 must be retrievable on call #2.
   */
  const makeRecordingCodegen = (sink: string[][]): IterativeCodegenPort => ({
    generate: (_gap, retrievedSkills): IterativeCodegenOutput => {
      sink.push(retrievedSkills.map((s) => s.toolName));
      return {
        code: `function parse_csv(input) { return String(input.text ?? "").split(","); }`,
        description: "Splits input.text on commas",
        tests: [{ name: "splits", input: { text: "a,b" }, assertion: "equals", expected: ["a", "b"] }],
        inputSchema: { text: { type: "string" } }
      };
    }
  });

  it("a skill proven on the first forge() is retrieved on a later forge() in the SAME organ", async () => {
    const retrievals: string[][] = [];
    const forge = new RuntimeToolForge({ codegen: makeRecordingCodegen(retrievals) });

    const first = await forge.forge({ capability: "parse_csv", reason: "need a csv splitter", turn: 1 });
    expect(first.adopted).toBe(true);
    expect(retrievals[0]).toEqual([]); // first call: cold library (nothing forged yet)

    // Second forge for a DIFFERENT capability so the budget/registry allow another attempt; the codegen
    // is primed with the proven peer from call #1 — proving the library persisted the appended skill.
    const second = await forge.forge({ capability: "parse_tsv", reason: "need a tsv splitter too", turn: 2 });
    expect(second.adopted).toBe(true);
    expect(retrievals[1]).toContain("parse_csv"); // the previously-forged skill primed this call
  });

  it("a tool persisted on a PRIOR run seeds the SkillLibrary of a NEW organ (retrieval-priming from disk)", async () => {
    const store = new InMemoryForgedToolStore();
    // Run A: forge + persist a tool to the store.
    const recA: string[][] = [];
    const forgeA = new RuntimeToolForge({ codegen: makeRecordingCodegen(recA), store, now: () => "2026-06-17T00:00:00.000Z" });
    expect((await forgeA.forge({ capability: "parse_csv", reason: "need a csv splitter", turn: 1 })).adopted).toBe(true);

    // Run B ("next run"): a NEW organ over the SAME store. Its FIRST forge for a fresh capability must
    // already be primed with the disk-seeded peer — previously impossible (fresh empty library per call).
    const recB: string[][] = [];
    const forgeB = new RuntimeToolForge({ codegen: makeRecordingCodegen(recB), store });
    expect((await forgeB.forge({ capability: "parse_tsv", reason: "need a tsv splitter", turn: 1 })).adopted).toBe(true);
    expect(recB[0]).toContain("parse_csv"); // seeded from disk → retrieved on turn 1 of a fresh run
  });
});
