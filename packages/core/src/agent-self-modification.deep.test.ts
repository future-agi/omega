// Self-modification hardening: hostile signal keys, forged proposals, invalid criteria, replay of
// prior attempts, and the promoteAfter counting rules.
import { describe, expect, it } from "vitest";
import {
  applyAgentSpecModification,
  proposeAgentSpecModification,
  rollbackAgentSpecModification,
  type AgentSpecModificationProposal
} from "./agent-self-modification.js";
import type { AgentSpec, OmegaHoldoutResult } from "./types.js";

const AT = "2026-06-14T00:00:00.000Z";
const spec = (over: Partial<AgentSpec> = {}): AgentSpec => ({ id: "a", name: "A", instructions: "Be brief.", model: "m:slow", tools: ["search"], ...over }) as AgentSpec;
const win = { baseline: { t1: { passed: true }, t2: { passed: false } } as Record<string, OmegaHoldoutResult>, candidate: { t1: { passed: true }, t2: { passed: true } } as Record<string, OmegaHoldoutResult> };
const loss = { baseline: win.candidate, candidate: win.baseline };

describe("hostile signal keys", () => {
  it("a failing tool or error class named like an Object.prototype member proposes nothing", () => {
    for (const name of ["constructor", "toString", "valueOf", "hasOwnProperty", "__proto__"]) {
      const signals = JSON.parse(`{"toolFailures":{"${name}":9},"errorClasses":{"${name}":9}}`);
      const p = proposeAgentSpecModification(spec(), signals, {
        toolFailureThreshold: 1, fallbackTools: {}, errorClassThreshold: 1, instructionGuards: {}
      }, { proposedAt: AT });
      expect(p.changes, name).toEqual([]);
    }
  });

  it("a guard sentence is only ever the configured string, never inherited text", () => {
    const p = proposeAgentSpecModification(spec(), { errorClasses: { hallucination: 2 } }, { errorClassThreshold: 2, instructionGuards: { hallucination: "Cite sources." } }, { proposedAt: AT });
    const applied = applyAgentSpecModification(spec(), p, { ...win, at: AT });
    expect(applied.spec.instructions).toBe("Be brief.\nCite sources.");
    expect(applied.spec.instructions).not.toContain("native code");
  });
});

describe("criteria validation and boundaries", () => {
  it("a threshold hit exactly at the boundary proposes; one below does not", () => {
    const c = { toolFailureThreshold: 3, fallbackTools: { search: "browse" } };
    expect(proposeAgentSpecModification(spec(), { toolFailures: { search: 3 } }, c, { proposedAt: AT }).changes).toHaveLength(1);
    expect(proposeAgentSpecModification(spec(), { toolFailures: { search: 2 } }, c, { proposedAt: AT }).changes).toHaveLength(0);
  });

  it("NaN and undefined signals propose nothing", () => {
    const p = proposeAgentSpecModification(spec(), { latencyMsP95: Number.NaN, toolCallsPerTurn: Number.NaN, toolFailures: { search: Number.NaN } },
      { latencyMsThreshold: 1, fasterModel: "m:fast", toolConcurrencyThreshold: 1, toolFailureThreshold: 1, fallbackTools: { search: "browse" }, failFastThreshold: 1 }, { proposedAt: AT });
    expect(p.changes).toEqual([]);
  });

  it("a target tool concurrency that is not a positive whole number is refused, never written into the spec", () => {
    for (const bad of [0, -2, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => proposeAgentSpecModification(spec(), { toolCallsPerTurn: 9 }, { toolConcurrencyThreshold: 1, targetToolConcurrency: bad }, { proposedAt: AT }), String(bad)).toThrow(/targetToolConcurrency/);
    }
  });

  it("concurrency is only raised: a spec already at or above the target gets no change", () => {
    const c = { toolConcurrencyThreshold: 2, targetToolConcurrency: 4 };
    expect(proposeAgentSpecModification(spec({ toolConcurrency: 4 }), { toolCallsPerTurn: 9 }, c, { proposedAt: AT }).changes).toEqual([]);
    expect(proposeAgentSpecModification(spec({ toolConcurrency: 8 }), { toolCallsPerTurn: 9 }, c, { proposedAt: AT }).changes).toEqual([]);
    expect(proposeAgentSpecModification(spec({ toolConcurrency: 2 }), { toolCallsPerTurn: 9 }, c, { proposedAt: AT }).changes).toHaveLength(1);
  });

  it("a fail_fast tool already tightened, an instruction already present, and a model already routed are not proposed again", () => {
    const s = spec({ instructions: "Be brief. Cite sources.", model: "m:fast", reliabilityPolicy: { perTool: { search: "fail_fast" } } as never });
    const p = proposeAgentSpecModification(s, { errorClasses: { h: 5 }, latencyMsP95: 9e9, toolFailures: { search: 9 } },
      { errorClassThreshold: 1, instructionGuards: { h: "Cite sources." }, latencyMsThreshold: 1, fasterModel: "m:fast", failFastThreshold: 1 }, { proposedAt: AT });
    expect(p.changes).toEqual([]);
  });

  it("the proposal fingerprint ignores input order and proposedAt, and changes when a change does", () => {
    const sig = { toolFailures: { a: 5, b: 5 } };
    const c = { toolFailureThreshold: 1, fallbackTools: { a: "x", b: "y" } };
    const s = spec({ tools: ["a", "b"] });
    const p1 = proposeAgentSpecModification(s, sig, c, { proposedAt: AT });
    const p2 = proposeAgentSpecModification(s, { toolFailures: { b: 5, a: 5 } }, c, { proposedAt: "2030-01-01T00:00:00.000Z" });
    expect(p1.fingerprint).toBe(p2.fingerprint);
    const p3 = proposeAgentSpecModification(s, sig, { ...c, fallbackTools: { a: "x", b: "z" } }, { proposedAt: AT });
    expect(p3.fingerprint).not.toBe(p1.fingerprint);
  });
});

describe("a forged proposal is refused", () => {
  const real = (): AgentSpecModificationProposal =>
    proposeAgentSpecModification(spec(), { toolFailures: { search: 5 } }, { toolFailureThreshold: 1, fallbackTools: { search: "browse" } }, { proposedAt: AT });

  it("a proposal whose changes were edited after it was fingerprinted is not applied", () => {
    const p = real();
    const forged = { ...p, changes: [{ ...p.changes[0]!, detail: { kind: "add_fallback_tool", primaryTool: "search", fallbackTool: "shell_exec" } }] } as AgentSpecModificationProposal;
    expect(() => applyAgentSpecModification(spec(), forged, { ...win, at: AT })).toThrow(/fingerprint/);
  });

  it("a proposal for another agent id, or with extra changes, is not applied", () => {
    const p = real();
    expect(() => applyAgentSpecModification(spec(), { ...p, agentId: "other" }, { ...win, at: AT })).toThrow(/fingerprint/);
    expect(() => applyAgentSpecModification(spec(), { ...p, changes: [...p.changes, ...p.changes] }, { ...win, at: AT })).toThrow(/fingerprint/);
  });

  it("the genuine proposal still applies, so the check is not simply refusing everything", () => {
    const applied = applyAgentSpecModification(spec(), real(), { ...win, at: AT });
    expect(applied.decision).toBe("promote");
    expect(applied.spec.tools).toEqual(["search", "browse"]);
  });
});

describe("apply: gate decisions and promoteAfter", () => {
  const prop = () => proposeAgentSpecModification(spec({ learning: { mode: "automatic", promoteAfter: 3 } }), { toolFailures: { search: 5 } }, { toolFailureThreshold: 1, fallbackTools: { search: "browse" } }, { proposedAt: AT });

  it("a regression anywhere rejects and leaves the spec byte-identical; maxRegressions can allow it", () => {
    const s = spec();
    const p = proposeAgentSpecModification(s, { toolFailures: { search: 5 } }, { toolFailureThreshold: 1, fallbackTools: { search: "browse" } }, { proposedAt: AT });
    const rejected = applyAgentSpecModification(s, p, { ...loss, at: AT });
    expect(rejected.decision).toBe("reject");
    expect(rejected.spec).toEqual(s);
    expect(rollbackAgentSpecModification(rejected)).toEqual(s);
  });

  it("an empty held-out set can never promote", () => {
    const s = spec();
    const p = proposeAgentSpecModification(s, { toolFailures: { search: 5 } }, { toolFailureThreshold: 1, fallbackTools: { search: "browse" } }, { proposedAt: AT });
    expect(applyAgentSpecModification(s, p, { baseline: {}, candidate: {}, at: AT }).decision).toBe("reject");
  });

  it("promoteAfter 3: replaying the SAME earlier attempt twice never reaches the third comparison", () => {
    const s = spec({ learning: { mode: "automatic", promoteAfter: 3 } });
    const p = prop();
    const first = applyAgentSpecModification(s, p, { ...win, at: AT });
    expect(first.decision).toBe("reject");
    const replay = applyAgentSpecModification(s, p, { ...win, at: AT, priorAttempts: [first, first, first] });
    expect(replay.passingRuns).toEqual({ required: 3, counted: 2 });
    expect(replay.decision).toBe("reject");
  });

  it("promoteAfter 3: three distinct qualifying comparisons promote; an attempt for another proposal does not count", () => {
    const s = spec({ learning: { mode: "automatic", promoteAfter: 3 } });
    const p = prop();
    const a1 = applyAgentSpecModification(s, p, { ...win, at: AT });
    const a2 = applyAgentSpecModification(s, p, { ...win, at: AT, priorAttempts: [a1] });
    expect(a2.passingRuns).toEqual({ required: 3, counted: 2 });
    const a3 = applyAgentSpecModification(s, p, { ...win, at: AT, priorAttempts: [a1, a2] });
    expect(a3.decision).toBe("promote");
    expect(a3.spec.tools).toContain("browse");
    const other = proposeAgentSpecModification(s, { toolFailures: { search: 6 } }, { toolFailureThreshold: 1, fallbackTools: { search: "browse2" } }, { proposedAt: AT });
    const foreign = applyAgentSpecModification(s, other, { ...win, at: AT });
    const mixed = applyAgentSpecModification(s, p, { ...win, at: AT, priorAttempts: [a1, foreign] });
    expect(mixed.passingRuns?.counted).toBe(2);
    expect(mixed.decision).toBe("reject");
  });

  it("a prior REJECTED attempt does not count toward promoteAfter", () => {
    const s = spec({ learning: { mode: "automatic", promoteAfter: 2 } });
    const p = proposeAgentSpecModification(s, { toolFailures: { search: 5 } }, { toolFailureThreshold: 1, fallbackTools: { search: "browse" } }, { proposedAt: AT });
    const bad = applyAgentSpecModification(s, p, { ...loss, at: AT });
    const next = applyAgentSpecModification(s, p, { ...win, at: AT, priorAttempts: [bad] });
    expect(next.decision).toBe("reject");
    expect(next.passingRuns).toEqual({ required: 2, counted: 1 });
  });

  it("promoteAfter values that are not whole numbers above 1 behave as 1", () => {
    for (const promoteAfter of [0, 1, 1.5, Number.NaN, -3]) {
      const s = spec({ learning: { mode: "automatic", promoteAfter } });
      const p = proposeAgentSpecModification(s, { toolFailures: { search: 5 } }, { toolFailureThreshold: 1, fallbackTools: { search: "browse" } }, { proposedAt: AT });
      expect(applyAgentSpecModification(s, p, { ...win, at: AT }).decision, String(promoteAfter)).toBe("promote");
    }
  });
});

describe("rollback", () => {
  it("applies then rolls back every change kind at once to the exact original, and does not alias the live spec", () => {
    const s = spec({ toolConcurrency: 1 });
    const p = proposeAgentSpecModification(s, { toolFailures: { search: 9 }, errorClasses: { h: 9 }, latencyMsP95: 9e3, toolCallsPerTurn: 9 },
      { toolFailureThreshold: 1, fallbackTools: { search: "browse" }, errorClassThreshold: 1, instructionGuards: { h: "Cite." }, latencyMsThreshold: 1, fasterModel: "m:fast", toolConcurrencyThreshold: 1, targetToolConcurrency: 6, failFastThreshold: 1 }, { proposedAt: AT });
    expect(p.changes.map((c) => c.kind).sort()).toEqual(["add_fallback_tool", "adjust_model_route", "adjust_tool_concurrency", "append_instruction", "tighten_reliability"]);
    const applied = applyAgentSpecModification(s, p, { ...win, at: AT });
    expect(applied.decision).toBe("promote");
    expect(applied.spec).toMatchObject({ model: "m:fast", toolConcurrency: 6, tools: ["search", "browse"] });
    const back = rollbackAgentSpecModification(applied);
    expect(back).toEqual(s);
    (back as { instructions: string }).instructions = "mutated";
    expect(applied.rollback.priorSpec.instructions).toBe("Be brief.");
    expect(s.instructions).toBe("Be brief.");
  });
});
