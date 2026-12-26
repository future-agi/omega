/**
 * The Terminal-Bench release child process is the sole execution surface permitted to remove
 * interactive safety deadlines. Keep this contract in one module so TUI, provider setup, and
 * code-worker runtime cannot independently broaden it.
 */
export const TERMINAL_BENCH_RELEASE_GATE_ENV = "TUI_SIM_TERMINAL_BENCH_RELEASE_GATE" as const;
export const TERMINAL_BENCH_LLM_TIMEOUT_ENV = "OMEGA_TB_LLM_CALL_TIMEOUT_MS" as const;
export const TERMINAL_BENCH_MAX_TURNS_ENV = "OMEGA_TB_MAX_TURNS" as const;
export const TERMINAL_BENCH_TOOL_TIMEOUT_ENV = "OMEGA_TB_TOOL_TIMEOUT_MS" as const;

export interface TerminalBenchReleasePolicy {
  readonly releaseGate: boolean;
  /** A true runtime mode, not a numeric stand-in for an absent turn cap. */
  readonly unboundedTurns: boolean;
  /** Undefined means no provider operation deadline wrapper must be installed. */
  readonly providerOperationDeadlineMs: number | undefined;
  readonly providerOperationDeadline: "none" | "300000ms";
  /** `0` is the terminal-tool contract's explicit no-deadline value. */
  readonly terminalToolTimeoutMs: 0 | 60_000;
}

/**
 * Normal CLI/TUI operation keeps the five-minute provider deadline (of silence, for a streamed answer). Only the exact gate sentinel
 * activates the release capability. The OMEGA_TB_* variables also predate this gate and remain
 * ordinary benchmark tuning input when the sentinel is absent; none of them can independently
 * remove a runtime limit.
 */
export function resolveTerminalBenchReleasePolicy(
  env: NodeJS.ProcessEnv = process.env
): TerminalBenchReleasePolicy {
  const gate = env[TERMINAL_BENCH_RELEASE_GATE_ENV];
  const timeout = env[TERMINAL_BENCH_LLM_TIMEOUT_ENV];
  const maxTurns = env[TERMINAL_BENCH_MAX_TURNS_ENV];
  const toolTimeout = env[TERMINAL_BENCH_TOOL_TIMEOUT_ENV];
  if (gate !== "1") {
    return {
      releaseGate: false,
      unboundedTurns: false,
      providerOperationDeadlineMs: 300_000,
      providerOperationDeadline: "300000ms",
      terminalToolTimeoutMs: 60_000
    };
  }
  if (timeout !== "0") {
    throw new Error(
      `${TERMINAL_BENCH_RELEASE_GATE_ENV}=1 requires ${TERMINAL_BENCH_LLM_TIMEOUT_ENV}=0.`
    );
  }
  if (maxTurns !== "unbounded") {
    throw new Error(
      `${TERMINAL_BENCH_RELEASE_GATE_ENV}=1 requires ${TERMINAL_BENCH_MAX_TURNS_ENV}=unbounded.`
    );
  }
  if (toolTimeout !== "0") {
    throw new Error(
      `${TERMINAL_BENCH_RELEASE_GATE_ENV}=1 requires ${TERMINAL_BENCH_TOOL_TIMEOUT_ENV}=0.`
    );
  }
  return {
    releaseGate: true,
    unboundedTurns: true,
    providerOperationDeadlineMs: undefined,
    providerOperationDeadline: "none",
    terminalToolTimeoutMs: 0
  };
}
