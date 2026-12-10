/**
 * Tests for the DEFAULT honest empowerment probe plan (`buildDefaultForgeProbePlan`) that drives GOVERNED
 * forge admission. FALSIFIABLE, deterministic, offline — no Docker / LLM / real sandbox.
 *
 * The plan derives probes from the tool's inputSchema + proven code, NEVER a fabricated expected output
 * (only the honest non-emptiness bar), and returns `undefined` when no honest probe can be derived
 * (fail-closed). The end-to-end cases feed the plan into the REAL `createGovernedToolAdmission` + a real
 * promotion ledger to prove it produces measurements the kernel promotes on (good tool) and refuses on
 * (empty/no-op tool).
 */

import { describe, expect, it } from "vitest";
import { buildDefaultForgeProbePlan } from "./forge-probe-plan-default.js";
import { makeForgedToolRecord, InMemoryForgedToolStore } from "./forged-tool-persistence.js";
import { createPromotionLedger } from "./harness-os/runtime/promotion-ledger.js";
import { createGovernedToolAdmission } from "./harness-os/promotion/tool-admission.js";
import type { ToolCapabilityGap } from "./tool-forge.js";

const GAP: ToolCapabilityGap = { capability: "add", reason: "no adder tool exists" };
const NOW = "2026-07-02T00:00:00.000Z";

function candidate(over: Partial<Parameters<typeof makeForgedToolRecord>[0]> = {}): ReturnType<typeof makeForgedToolRecord> {
  return makeForgedToolRecord({
    name: "add",
    description: "adds two numbers",
    inputSchemaProperties: { a: { type: "number" }, b: { type: "number" } },
    code: "function add(input){ return input.a + input.b; }",
    ...over
  });
}

describe("buildDefaultForgeProbePlan — honest, schema-derived, fail-closed", () => {
  it("derives a plan whose WITH port reaches (non-empty) and WITHOUT port does not — a real empowerment gain", async () => {
    const plan = buildDefaultForgeProbePlan(candidate(), GAP);
    expect(plan).toBeDefined();
    expect(plan!.probes.length).toBeGreaterThan(0);
    // WITH the tool: a real (non-empty) output is reachable on the synthesized input (exit 0).
    const withResult = await plan!.executeWith(plan!.probes[0]!.script);
    expect(withResult.exitCode).toBe(0);
    // WITHOUT the tool: nothing reaches (exit 1) — the baseline honestly commands the outcome not at all.
    const withoutResult = await plan!.executeWithout(plan!.probes[0]!.script);
    expect(withoutResult.exitCode).toBe(1);
  });

  it("returns undefined when there is no usable schema (no honest probe derivable)", () => {
    expect(buildDefaultForgeProbePlan(candidate({ inputSchemaProperties: {} }), GAP)).toBeUndefined();
  });

  it("returns undefined for an uncompilable body (nothing honest to measure)", () => {
    expect(buildDefaultForgeProbePlan(candidate({ code: "this is not valid javascript {{{" }), GAP)).toBeUndefined();
  });

  it("returns undefined for a sandbox-runtime body (needs a real sandbox; never faked in-process)", () => {
    expect(
      buildDefaultForgeProbePlan(candidate({ runtime: "sandbox", language: "python", code: "def add(i):\n return i['a']+i['b']" }), GAP)
    ).toBeUndefined();
  });

  it("an empty-output tool's WITH port does NOT reach — the plan will yield zero gain (kernel refuses)", async () => {
    const plan = buildDefaultForgeProbePlan(candidate({ code: "function e(input){ return {}; }" }), GAP);
    expect(plan).toBeDefined();
    // Empty object is empty per isEmptyResult → unreached even WITH the tool → no capability gain.
    expect((await plan!.executeWith(plan!.probes[0]!.script)).exitCode).toBe(1);
  });

  it("measures an ASYNC tool honestly (awaits the body) — a real async result reaches", async () => {
    const plan = buildDefaultForgeProbePlan(
      candidate({ code: "const add = async (input) => input.a + input.b;" }),
      GAP
    );
    expect(plan).toBeDefined();
    expect((await plan!.executeWith(plan!.probes[0]!.script)).exitCode).toBe(0);
  });
});

describe("buildDefaultForgeProbePlan — end-to-end through the REAL governed admission kernel", () => {
  it("a genuinely useful tool PROMOTES (receipt-backed, stored, ledgered)", async () => {
    const store = new InMemoryForgedToolStore();
    const ledger = createPromotionLedger(() => NOW);
    const admit = createGovernedToolAdmission({ ledger, nowIso: () => NOW });
    const cand = candidate();
    const plan = buildDefaultForgeProbePlan(cand, GAP)!;

    const res = await admit({
      candidate: cand,
      forgedByAgentId: "agent-forger-1",
      store,
      probes: plan.probes,
      executeWithout: plan.executeWithout,
      executeWith: plan.executeWith,
      ...(plan.trials !== undefined ? { trials: plan.trials } : {}),
      ...(plan.reliabilityThreshold !== undefined ? { reliabilityThreshold: plan.reliabilityThreshold } : {})
    });

    expect(res.admitted).toBe(true);
    expect(res.decision.decision).toBe("promote");
    expect(store.load()).toHaveLength(1);
    expect(ledger.size()).toBe(1);
  });

  it("a no-op/empty tool is REFUSED (zero empowerment gain), NOT stored, refusal durable", async () => {
    const store = new InMemoryForgedToolStore();
    const ledger = createPromotionLedger(() => NOW);
    const admit = createGovernedToolAdmission({ ledger, nowIso: () => NOW });
    const cand = candidate({ name: "noop", code: "function noop(input){ return {}; }" });
    const plan = buildDefaultForgeProbePlan(cand, GAP)!;

    const res = await admit({
      candidate: cand,
      forgedByAgentId: "agent-forger-1",
      store,
      probes: plan.probes,
      executeWithout: plan.executeWithout,
      executeWith: plan.executeWith
    });

    expect(res.admitted).toBe(false);
    expect(res.decision.decision).toBe("reject");
    expect(store.load()).toHaveLength(0);
    expect(ledger.size()).toBe(1);
    expect(ledger.list()[0]!.decision.decision).toBe("reject");
  });
});
