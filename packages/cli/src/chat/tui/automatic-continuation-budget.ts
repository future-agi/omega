export const SUBMITTED_TURN_POST_ANSWER_AUDIT_BUDGET_PROTOCOL =
  "omega-tui-submitted-turn-post-answer-audit-budget/v1";
export const SUBMITTED_TURN_POST_ANSWER_AUDIT_MAX_MODEL_CALLS = 2;
/** Hard ceiling for the serialized context of one post-answer audit call. */
export const SUBMITTED_TURN_POST_ANSWER_AUDIT_MAX_CONTEXT_CHARS = 54_000;
/** Hard cumulative ceiling across both admitted post-answer audit calls. */
export const SUBMITTED_TURN_POST_ANSWER_AUDIT_MAX_TOTAL_CONTEXT_CHARS =
  SUBMITTED_TURN_POST_ANSWER_AUDIT_MAX_CONTEXT_CHARS
  * SUBMITTED_TURN_POST_ANSWER_AUDIT_MAX_MODEL_CALLS;
/** Compatibility knob: its public spelling predates the narrower post-answer-audit name. */
export const SUBMITTED_TURN_POST_ANSWER_AUDIT_MAX_MODEL_CALLS_ENV =
  "OMEGA_TUI_MAX_AUTOMATIC_CONTINUATIONS";

export interface SubmittedTurnPostAnswerAuditBudgetSnapshot {
  readonly protocol: typeof SUBMITTED_TURN_POST_ANSWER_AUDIT_BUDGET_PROTOCOL;
  readonly modelCalls: number;
  readonly maxModelCalls: number;
  readonly contextChars: number;
  /** Per-call serialized-context ceiling; retained under its original public field name. */
  readonly maxContextChars: number;
  readonly maxTotalContextChars: number;
  readonly denied: number;
}

export interface SubmittedTurnPostAnswerAuditBudgetAdmission {
  readonly admitted: boolean;
  readonly contextChars: number;
  readonly reason?: "model-call-limit" | "context-char-limit";
  readonly snapshot: SubmittedTurnPostAnswerAuditBudgetSnapshot;
}

export interface SubmittedTurnPostAnswerAuditBudget {
  admit(
    context: unknown,
    options?: { readonly reserveContextChars?: number },
  ): SubmittedTurnPostAnswerAuditBudgetAdmission;
  snapshot(): SubmittedTurnPostAnswerAuditBudgetSnapshot;
}

/**
 * Operators may reduce or disable automatic passes, but cannot raise the hard product ceiling.
 * Invalid values retain the safe default instead of accidentally disabling a correctness guard.
 */
export function resolveSubmittedTurnPostAnswerAuditMaxModelCalls(
  env: NodeJS.ProcessEnv = process.env,
): number {
  const raw = String(env[SUBMITTED_TURN_POST_ANSWER_AUDIT_MAX_MODEL_CALLS_ENV] ?? "").trim();
  if (raw.length === 0) return SUBMITTED_TURN_POST_ANSWER_AUDIT_MAX_MODEL_CALLS;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    return SUBMITTED_TURN_POST_ANSWER_AUDIT_MAX_MODEL_CALLS;
  }
  return Math.min(parsed, SUBMITTED_TURN_POST_ANSWER_AUDIT_MAX_MODEL_CALLS);
}

function serializedContextChars(context: unknown): number {
  try {
    return JSON.stringify(context)?.length ?? 0;
  } catch {
    return Number.MAX_SAFE_INTEGER;
  }
}

/**
 * One monotonic budget lives for the post-answer audit phase of one submitted TUI turn. It does not
 * meter provider-recovery passes, and an explicit `/continue` is a separate submitted turn with its
 * own budget. Admission occurs before dispatch, so a failed audit call still consumes its slot.
 */
export function createSubmittedTurnPostAnswerAuditBudget(options: {
  readonly maxModelCalls?: number;
  /** Legacy/operator lowering knob, now applied as the per-call ceiling. */
  readonly maxContextChars?: number;
  readonly maxTotalContextChars?: number;
} = {}): SubmittedTurnPostAnswerAuditBudget {
  const maxModelCalls = Math.min(
    SUBMITTED_TURN_POST_ANSWER_AUDIT_MAX_MODEL_CALLS,
    Math.max(0, Number.isSafeInteger(options.maxModelCalls)
      ? options.maxModelCalls!
      : SUBMITTED_TURN_POST_ANSWER_AUDIT_MAX_MODEL_CALLS),
  );
  const maxContextChars = Math.min(
    SUBMITTED_TURN_POST_ANSWER_AUDIT_MAX_CONTEXT_CHARS,
    Math.max(0, Number.isSafeInteger(options.maxContextChars)
      ? options.maxContextChars!
      : SUBMITTED_TURN_POST_ANSWER_AUDIT_MAX_CONTEXT_CHARS),
  );
  const defaultTotalContextChars = Math.min(
    SUBMITTED_TURN_POST_ANSWER_AUDIT_MAX_TOTAL_CONTEXT_CHARS,
    maxContextChars * SUBMITTED_TURN_POST_ANSWER_AUDIT_MAX_MODEL_CALLS,
  );
  const maxTotalContextChars = Math.min(
    defaultTotalContextChars,
    Math.max(0, Number.isSafeInteger(options.maxTotalContextChars)
      ? options.maxTotalContextChars!
      : defaultTotalContextChars),
  );
  let modelCalls = 0;
  let contextChars = 0;
  let denied = 0;

  const snapshot = (): SubmittedTurnPostAnswerAuditBudgetSnapshot => ({
    protocol: SUBMITTED_TURN_POST_ANSWER_AUDIT_BUDGET_PROTOCOL,
    modelCalls,
    maxModelCalls,
    contextChars,
    maxContextChars,
    maxTotalContextChars,
    denied,
  });

  return {
    admit(context, admissionOptions = {}): SubmittedTurnPostAnswerAuditBudgetAdmission {
      const nextContextChars = serializedContextChars(context);
      const requestedReserve = admissionOptions.reserveContextChars;
      const invalidReserve = requestedReserve !== undefined
        && (!Number.isSafeInteger(requestedReserve) || requestedReserve < 0);
      // A reserve describes one future call, so an operator-lowered per-call ceiling lowers the
      // useful reservation too. Invalid runtime values fail closed through the same context limit.
      const reserveContextChars = invalidReserve
        ? Number.MAX_SAFE_INTEGER
        : Math.min(requestedReserve ?? 0, maxContextChars);
      const reason = modelCalls >= maxModelCalls
        ? "model-call-limit" as const
        : nextContextChars > maxContextChars
          || contextChars + nextContextChars > maxTotalContextChars
          || contextChars + nextContextChars + reserveContextChars > maxTotalContextChars
          ? "context-char-limit" as const
          : undefined;
      if (reason !== undefined) {
        denied += 1;
        return { admitted: false, contextChars: nextContextChars, reason, snapshot: snapshot() };
      }
      modelCalls += 1;
      contextChars += nextContextChars;
      return { admitted: true, contextChars: nextContextChars, snapshot: snapshot() };
    },
    snapshot,
  };
}

export function submittedTurnPostAnswerAuditBudgetExhaustedReceipt(
  snapshot: SubmittedTurnPostAnswerAuditBudgetSnapshot,
): string {
  return `Post-answer audit budget exhausted for this submitted turn after ${snapshot.modelCalls} model call(s) and ${snapshot.contextChars} bounded context character(s). Later automatic audits were skipped; completed work and the current draft were preserved.`;
}
