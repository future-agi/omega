/**
 * Which completion audit a chat assembly runs — one concern: is this a BENCHMARK assembly, whose
 * contract is exact and unattended, or an interactive one, where a person watches the turn and
 * verification should be proportional to the evidence the turn already holds?
 *
 * The benchmark predicate is the one the tool-surface lane introduced for its exact-inventory rule
 * (omega-runtime.ts): Terminal-Bench release is `unboundedTurns`; benchmark hard isolation is a
 * proven hard-isolation workspace or an executed-verifier sandbox. Both the tool surface and the
 * completion audit read it from here, so the two can never disagree about what a benchmark is.
 */

export const CHAT_COMPLETION_AUDIT_ENV = "OMEGA_CHAT_COMPLETION_AUDIT";

/** See `ImplementationCompletionAudit` (tui/turn-progress-guard.ts) for what each posture runs. */
export type ChatCompletionAudit = "proportional" | "full";

export type ChatBenchmarkAssembly = "terminal-bench-release" | "benchmark-hard-isolation";

export function chatBenchmarkAssembly(options: {
  readonly unboundedTurns?: boolean;
  readonly hardIsolationProven?: boolean;
  readonly executedVerifierSandboxFactory?: unknown;
}): ChatBenchmarkAssembly | undefined {
  if (options.unboundedTurns === true) return "terminal-bench-release";
  if (options.hardIsolationProven === true || options.executedVerifierSandboxFactory !== undefined) {
    return "benchmark-hard-isolation";
  }
  return undefined;
}

/**
 * `proportional` only for an interactive assembly whose chat model skeptic is ARMED, and only unless
 * the operator set `OMEGA_CHAT_COMPLETION_AUDIT=always` (the full guard + critic + the skeptic's
 * repair budget on every coding turn) or the caller asked for `full` outright.
 *
 * - A benchmark assembly is always `full`, whatever the environment says.
 * - An assembly with no skeptic (`--lean`, `--organs=lean`, the organ-posture env set to lean) is
 *   `full`: red→green only ever buys speed because the skeptic still reviews the turn's diff, so
 *   where there is no skeptic there is nothing to buy it with.
 * - `requested: "full"` is for a surface where nobody watches the turn and the one-line caveat of a
 *   one-pass skeptic would reach no one (the gateway's DM runner, gateway/chat-turn.ts).
 */
export function resolveChatCompletionAudit(options: {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly benchmark: ChatBenchmarkAssembly | undefined;
  /** The assembly's verifier is the chat model skeptic (`verifierSubstitution.mode === "model-skeptic"`). */
  readonly skepticArmed: boolean;
  readonly requested?: ChatCompletionAudit;
}): ChatCompletionAudit {
  if (options.benchmark !== undefined || !options.skepticArmed || options.requested === "full") return "full";
  return options.env[CHAT_COMPLETION_AUDIT_ENV]?.trim().toLowerCase() === "always" ? "full" : "proportional";
}
