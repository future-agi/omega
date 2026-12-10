export const TERMINAL_BENCH_UNBOUNDED_TURN_SENTINEL = Number.MAX_SAFE_INTEGER;

export interface TerminalBenchBridgeBoundedRuntimeLimits {
  readonly maxTurns: number;
  readonly verificationRetryMaxTurns: number;
  readonly proofFinalizationMaxTurns: number;
  readonly timeoutRecoveryMaxTurns: number;
  readonly finalizationReserveMs: number;
  readonly codeWorkerAttemptTimeoutMs: number;
  readonly timeoutRecoveryAttemptTimeoutMs: number;
  readonly verificationRetryAttemptTimeoutMs: number;
  readonly toolTimeoutMs: number;
  readonly generatedArtifactReadTimeoutMs: number;
  readonly bridgeInspectTimeoutMs: number;
  readonly bridgeFullTestTimeoutMs: number;
  readonly llmCallTimeoutMs?: number;
  readonly maxOutputTokens?: number;
  readonly maxCostUsd?: number;
}

export interface TerminalBenchBridgeRuntimePolicy
  extends Omit<TerminalBenchBridgeBoundedRuntimeLimits, "llmCallTimeoutMs" | "maxOutputTokens" | "maxCostUsd"> {
  readonly official: boolean;
  readonly hasOmegaDeadline: boolean;
  readonly turnLimit?: number;
  readonly llmCallTimeoutMs?: number;
  readonly maxOutputTokens?: number;
  readonly maxCostUsd?: number;
}

/**
 * Harbor owns official task and verifier deadlines. Omega limits remain available
 * for local/non-official runs, but an official adapter invocation ignores them.
 */
export function resolveTerminalBenchBridgeRuntimePolicy(input: {
  readonly official: boolean;
  readonly bounded: TerminalBenchBridgeBoundedRuntimeLimits;
}): TerminalBenchBridgeRuntimePolicy {
  if (!input.official) {
    return {
      official: false,
      hasOmegaDeadline: input.bounded.codeWorkerAttemptTimeoutMs > 0,
      turnLimit: input.bounded.maxTurns,
      ...input.bounded
    };
  }

  return {
    official: true,
    hasOmegaDeadline: false,
    // OmegaRuntime currently requires a finite numeric loop bound. This sentinel
    // represents the absence of an operator-configured turn budget in official mode.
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
  };
}
