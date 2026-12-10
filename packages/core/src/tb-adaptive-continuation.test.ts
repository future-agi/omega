import { describe, expect, it } from "vitest";
import {
  OMEGA_TB_ADAPTIVE_CONTINUATION_PROTOCOL,
  decideAdaptiveContinuation,
  type AdaptiveContinuationInput
} from "./tb-adaptive-continuation.js";

// Defaults: a healthy cap-stop with no progress signals; override per case.
function input(over: Partial<AdaptiveContinuationInput>): AdaptiveContinuationInput {
  return {
    capExhausted: true,
    containerLost: false,
    integrityViolations: 0,
    continuationsUsed: 0,
    maxContinuations: 2,
    deliverableChanged: false,
    missingProofFieldsDelta: 0,
    newlyPassingCommand: false,
    recentCommandShas: [],
    recentCommandExitCodes: [],
    ...over
  };
}

// 88 distinct successful command hashes — the winning-avg-corewars shape.
function variedSuccessful(n: number): { shas: string[]; codes: number[] } {
  const shas: string[] = [];
  const codes: number[] = [];
  for (let i = 0; i < n; i += 1) {
    shas.push(`sha-${i}`);
    codes.push(0);
  }
  return { shas, codes };
}

describe("decideAdaptiveContinuation", () => {
  it("EXTENDS the winning-avg-corewars shape: varied successful work cut off at the cap", () => {
    const { shas, codes } = variedSuccessful(88);
    const d = decideAdaptiveContinuation(input({ recentCommandShas: shas, recentCommandExitCodes: codes }));
    expect(d.extend).toBe(true);
    expect(d.commandDiversity).toBeGreaterThan(0.9);
    expect(d.successRate).toBeGreaterThan(0.9);
    expect(d.reason).toMatch(/actively progressing|productive/i);
  });

  it("does NOT extend a dead sandbox (gpt2-codegolf shape: containerLost)", () => {
    const { shas, codes } = variedSuccessful(40);
    const d = decideAdaptiveContinuation(input({ containerLost: true, recentCommandShas: shas, recentCommandExitCodes: codes }));
    expect(d.extend).toBe(false);
    expect(d.reason).toMatch(/sandbox|container/i);
  });

  it("does NOT extend when it was not a budget stop (verification passed / fatal error)", () => {
    const d = decideAdaptiveContinuation(input({ capExhausted: false }));
    expect(d.extend).toBe(false);
    expect(d.reason).toMatch(/not a budget stop/i);
  });

  it("does NOT extend on integrity violations", () => {
    const { shas, codes } = variedSuccessful(40);
    const d = decideAdaptiveContinuation(input({ integrityViolations: 2, recentCommandShas: shas, recentCommandExitCodes: codes }));
    expect(d.extend).toBe(false);
    expect(d.reason).toMatch(/integrity/i);
  });

  it("respects the continuation ceiling (bounded extra compute)", () => {
    const { shas, codes } = variedSuccessful(88);
    const d = decideAdaptiveContinuation(
      input({ continuationsUsed: 2, maxContinuations: 2, recentCommandShas: shas, recentCommandExitCodes: codes })
    );
    expect(d.extend).toBe(false);
    expect(d.reason).toMatch(/ceiling/i);
  });

  it("feature OFF when maxContinuations<=0 (byte-identical default at the bridge)", () => {
    const { shas, codes } = variedSuccessful(88);
    const d = decideAdaptiveContinuation(input({ maxContinuations: 0, recentCommandShas: shas, recentCommandExitCodes: codes }));
    expect(d.extend).toBe(false);
    expect(d.reason).toMatch(/disabled/i);
  });

  it("does NOT extend a spinning agent (identical trailing commands, no progress)", () => {
    const d = decideAdaptiveContinuation(
      input({ recentCommandShas: ["x", "x", "x", "x"], recentCommandExitCodes: [0, 0, 0, 0], deliverableChanged: false, missingProofFieldsDelta: 0 })
    );
    expect(d.extend).toBe(false);
    expect(d.reason).toMatch(/spinning/i);
  });

  it("REGRESSION: high-diversity productive work with an identical TAIL is NOT spinning (winning-avg-corewars)", () => {
    // 88 unique successful commands then the agent re-runs its verifier 3× at the end.
    // Diversity stays high (~0.97) → must NOT be flagged as spinning → must extend.
    const { shas, codes } = variedSuccessful(88);
    shas.push("verify", "verify", "verify");
    codes.push(0, 0, 0);
    const d = decideAdaptiveContinuation(input({ recentCommandShas: shas, recentCommandExitCodes: codes }));
    expect(d.commandDiversity).toBeGreaterThan(0.5);
    expect(d.reason).not.toMatch(/spinning/i);
    expect(d.extend).toBe(true);
  });

  it("EXTENDS on a changed deliverable even without high command volume", () => {
    const d = decideAdaptiveContinuation(input({ deliverableChanged: true, recentCommandShas: ["a", "b"], recentCommandExitCodes: [0, 0] }));
    expect(d.extend).toBe(true);
    expect(d.reason).toMatch(/deliverable/i);
  });

  it("EXTENDS when converging on the proof gate (fewer missing fields)", () => {
    const d = decideAdaptiveContinuation(input({ missingProofFieldsDelta: -2, recentCommandShas: ["a", "b"], recentCommandExitCodes: [0, 1] }));
    expect(d.extend).toBe(true);
    expect(d.reason).toMatch(/gate|converging/i);
  });

  it("treadmill guard: no state change since the last grant ⇒ no extend", () => {
    const { shas, codes } = variedSuccessful(88);
    const d = decideAdaptiveContinuation(
      input({ continuationsUsed: 1, recentCommandShas: shas, recentCommandExitCodes: codes, currentFingerprint: "fp1", prevContinuationFingerprint: "fp1" })
    );
    expect(d.extend).toBe(false);
    expect(d.reason).toMatch(/treadmill|no state change/i);
  });

  it("low-diversity (repetitive) work below thresholds ⇒ no extend (not productive)", () => {
    // 10 commands but only 2 distinct, mixed success — not 'actively progressing'.
    const shas = ["a", "b", "a", "b", "a", "b", "a", "b", "a", "b"];
    const codes = [0, 1, 0, 1, 0, 1, 0, 1, 0, 1];
    const d = decideAdaptiveContinuation(input({ recentCommandShas: shas, recentCommandExitCodes: codes }));
    expect(d.extend).toBe(false);
    expect(d.reason).toMatch(/no measurable progress/i);
  });

  it("determinism: structurally-equal inputs ⇒ toEqual-equal outputs", () => {
    const { shas, codes } = variedSuccessful(20);
    const a = decideAdaptiveContinuation(input({ recentCommandShas: shas, recentCommandExitCodes: codes }));
    const b = decideAdaptiveContinuation(input({ recentCommandShas: [...shas], recentCommandExitCodes: [...codes] }));
    expect(a).toEqual(b);
    expect(a.protocol).toBe(OMEGA_TB_ADAPTIVE_CONTINUATION_PROTOCOL);
  });
});
