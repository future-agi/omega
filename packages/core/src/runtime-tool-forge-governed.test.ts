/**
 * Phase 9A — the LIVE forge loop's tool ADOPTION routed through the ONE governed admission path.
 *
 * These pin the seam wiring (`runtime-tool-forge.ts` -> `forge-governed-admission.ts` ->
 * `createGovernedToolAdmission`): when a `governedAdmission` seam is present the adoption decision is the
 * promotion kernel's (executed empowerment probes -> honest receipt -> `decidePromotion` -> durable
 * ledger -> store-on-promote), NOT the loop's inline gate. Falsifiable, deterministic, offline — the
 * codegen body is REAL (the organ's validator executes it) and the probe execute ports are pure stubs
 * (no Docker / LLM / real sandbox), so the empowerment gain vs no-gain is decided by the plan alone.
 */

import { describe, expect, it } from "vitest";
import { RuntimeToolForge, type ToolForgeResult } from "./runtime-tool-forge.js";
import type { ForgeGovernedAdmission, ForgeAdmissionProbePlan } from "./forge-governed-admission.js";
import type { IterativeCodegenPort, IterativeCodegenOutput } from "./tool-forge-loop.js";
import { InMemoryForgedToolStore } from "./forged-tool-persistence.js";
import { createPromotionLedger } from "./harness-os/runtime/promotion-ledger.js";
import { createGovernedToolAdmission } from "./harness-os/promotion/tool-admission.js";
import type { ExecutePort, ExecuteResult } from "./executed-reality-gate.js";

const NOW = "2026-07-02T00:00:00.000Z";
const FORGER_ID = "agent-forger-1";
const INPUT = { capability: "add_numbers", reason: "no adder tool exists", turn: 1 } as const;

/** A codegen port that emits a PARAMETERIZED adder whose out-of-band self-tests genuinely PASS. */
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

/** Pure execute stubs: the outcome is decided by which port is used (WITH vs WITHOUT the tool). */
const reached: ExecutePort = async (): Promise<ExecuteResult> => ({ exitCode: 0, stdout: "", stderr: "", timedOut: false });
const unreached: ExecutePort = async (): Promise<ExecuteResult> => ({ exitCode: 1, stdout: "", stderr: "", timedOut: false });

/** Build a governed-admission seam over a real ledger + kernel, with a caller-supplied probe plan. */
function seamWithPlan(
  ledger: ReturnType<typeof createPromotionLedger>,
  plan: ForgeAdmissionProbePlan
): ForgeGovernedAdmission {
  return {
    admit: createGovernedToolAdmission({ ledger, nowIso: () => NOW }),
    forgedByAgentId: FORGER_ID,
    buildProbePlan: () => plan
  };
}

async function callTool(forge: RuntimeToolForge, name: string, input: Record<string, unknown>): Promise<unknown> {
  const tool = forge.getRegisteredTool(name);
  expect(tool).toBeDefined();
  return tool!.execute(
    { ...input, callId: "c1" } as unknown as Parameters<NonNullable<typeof tool>["execute"]>[0],
    {} as unknown as Parameters<NonNullable<typeof tool>["execute"]>[1]
  );
}

describe("Phase 9A — governed adoption: the forge's tool enters the toolkit ONLY through the kernel", () => {
  it("(promote) genuine empowerment gain => receipt-backed promote: tool registered + callable, stored, ledger holds the promote", async () => {
    const store = new InMemoryForgedToolStore();
    const ledger = createPromotionLedger(() => NOW);
    // WITHOUT the tool the outcome is unreachable; WITH it, reachable => +1 reachable, no regression.
    const governedAdmission = seamWithPlan(ledger, {
      probes: [{ id: "add-gain", script: "true" }],
      executeWithout: unreached,
      executeWith: reached
    });
    const forge = new RuntimeToolForge({ codegen: passingCodegen, store, governedAdmission });

    const result: ToolForgeResult = await forge.forge(INPUT);

    expect(result.adopted).toBe(true);
    expect(result.admission?.admitted).toBe(true);
    expect(result.admission?.decision?.decision).toBe("promote");
    expect(result.admission?.reason).toContain("admitted");

    // Anti-theater: the adopted tool is live and RUNS its forged code (not a placeholder).
    expect(await callTool(forge, "add_numbers", { a: 5, b: 7 })).toBe(12);

    // Store-on-promote persisted exactly ONE record (no parallel/double persist), and the DECISION is
    // durable in the ledger (the promote is the adoption decision).
    const saved = store.load();
    expect(saved).toHaveLength(1);
    expect(saved[0]?.name).toBe("add_numbers");
    expect(ledger.size()).toBe(1);
    expect(ledger.list()[0]?.decision.decision).toBe("promote");
  });

  it("(refuse) no empowerment gain => kernel veto: tool NOT registered, nothing stored, refusal durable + reason surfaced", async () => {
    const store = new InMemoryForgedToolStore();
    const ledger = createPromotionLedger(() => NOW);
    // The tool changes nothing — unreachable WITH and WITHOUT => dReachable 0 => the delta check FAILS =>
    // the kernel rejects (no-op tool is capability theater). The forged tests still PASS (inline
    // pre-filters do not block it), proving the VETO is the kernel's, not the loop's.
    const governedAdmission = seamWithPlan(ledger, {
      probes: [{ id: "add-gain", script: "true" }],
      executeWithout: unreached,
      executeWith: unreached
    });
    const forge = new RuntimeToolForge({ codegen: passingCodegen, store, governedAdmission });

    const result = await forge.forge(INPUT);

    expect(result.adopted).toBe(false);
    expect(result.admission?.admitted).toBe(false);
    expect(result.admission?.decision?.decision).toBe("reject");
    expect(result.admission?.reason).toContain("refused");

    // Fail-closed: the loop's live adoption was UNDONE — the tool is not callable and nothing persisted.
    expect(forge.getRegisteredTool("add_numbers")).toBeUndefined();
    expect(forge.registeredTools()).toHaveLength(0);
    expect(store.load()).toHaveLength(0);

    // The refusal is a first-class durable ledger entry (a veto cannot be silently excised).
    expect(ledger.size()).toBe(1);
    expect(ledger.list()[0]?.decision.decision).toBe("reject");
  });

  it("(misconfig) governedAdmission wired without a store => fail closed (no ungoverned fallback)", async () => {
    const ledger = createPromotionLedger(() => NOW);
    const governedAdmission = seamWithPlan(ledger, {
      probes: [{ id: "add-gain", script: "true" }],
      executeWithout: unreached,
      executeWith: reached
    });
    // No `store` — governed admission has nowhere to promote into, so it must refuse rather than adopt.
    const forge = new RuntimeToolForge({ codegen: passingCodegen, governedAdmission });

    const result = await forge.forge(INPUT);

    expect(result.adopted).toBe(false);
    expect(result.admission?.admitted).toBe(false);
    expect(result.admission?.reason).toContain("store");
    expect(forge.getRegisteredTool("add_numbers")).toBeUndefined();
    expect(ledger.size()).toBe(0); // no kernel decision was minted (nothing to promote into)
  });

  it("(standalone unchanged) without the seam, adoption uses the inline path and `admission` stays undefined", async () => {
    const store = new InMemoryForgedToolStore();
    const forge = new RuntimeToolForge({ codegen: passingCodegen, store });

    const result = await forge.forge(INPUT);

    expect(result.adopted).toBe(true);
    expect(result.admission).toBeUndefined(); // the governed path was never consulted
    expect(await callTool(forge, "add_numbers", { a: 2, b: 40 })).toBe(42);
    expect(store.load().some((r) => r.name === "add_numbers")).toBe(true);
  });
});
