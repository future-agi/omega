import { describe, expect, it } from "vitest";
import {
  TERMINAL_BENCH_UNBOUNDED_TURN_SENTINEL,
  resolveTerminalBenchBridgeRuntimePolicy,
  type TerminalBenchBridgeBoundedRuntimeLimits
} from "./bridge-runtime-policy.js";

const bounded: TerminalBenchBridgeBoundedRuntimeLimits = {
  maxTurns: 40,
  verificationRetryMaxTurns: 12,
  proofFinalizationMaxTurns: 4,
  timeoutRecoveryMaxTurns: 3,
  finalizationReserveMs: 180_000,
  codeWorkerAttemptTimeoutMs: 720_000,
  timeoutRecoveryAttemptTimeoutMs: 120_000,
  verificationRetryAttemptTimeoutMs: 240_000,
  toolTimeoutMs: 60_000,
  generatedArtifactReadTimeoutMs: 3_000,
  bridgeInspectTimeoutMs: 15_000,
  bridgeFullTestTimeoutMs: 300_000,
  llmCallTimeoutMs: 240_000,
  maxOutputTokens: 1_024,
  maxCostUsd: 1
};

describe("Terminal-Bench bridge runtime policy", () => {
  it("removes every Omega deadline and configured token/turn/cost limit in official mode", () => {
    const policy = resolveTerminalBenchBridgeRuntimePolicy({ official: true, bounded });

    expect(policy).toMatchObject({
      official: true,
      hasOmegaDeadline: false,
      maxTurns: TERMINAL_BENCH_UNBOUNDED_TURN_SENTINEL,
      verificationRetryMaxTurns: TERMINAL_BENCH_UNBOUNDED_TURN_SENTINEL,
      proofFinalizationMaxTurns: TERMINAL_BENCH_UNBOUNDED_TURN_SENTINEL,
      timeoutRecoveryMaxTurns: TERMINAL_BENCH_UNBOUNDED_TURN_SENTINEL,
      finalizationReserveMs: 0,
      codeWorkerAttemptTimeoutMs: 0,
      timeoutRecoveryAttemptTimeoutMs: 0,
      verificationRetryAttemptTimeoutMs: 0,
      toolTimeoutMs: 0,
      generatedArtifactReadTimeoutMs: 0,
      bridgeInspectTimeoutMs: 0,
      bridgeFullTestTimeoutMs: 0
    });
    expect(policy.turnLimit).toBeUndefined();
    expect(policy.llmCallTimeoutMs).toBeUndefined();
    expect(policy.maxOutputTokens).toBeUndefined();
    expect(policy.maxCostUsd).toBeUndefined();
  });

  it("preserves bounded defaults for non-official runs", () => {
    expect(resolveTerminalBenchBridgeRuntimePolicy({ official: false, bounded })).toEqual({
      official: false,
      hasOmegaDeadline: true,
      turnLimit: 40,
      ...bounded
    });
  });
});
