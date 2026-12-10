/**
 * The exit-code contract for `omega model smoke`.
 *
 * The command wrote a receipt whose status could be `warning` — the provider answered, but did not
 * satisfy the smoke contract — and still exited 0. A readiness gate that reads the exit code
 * therefore called a provider ready on the strength of any non-empty response (OMEGA-QA-023).
 */
export const MODEL_SMOKE_EXIT_OK = 0;
export const MODEL_SMOKE_EXIT_NOT_PASSED = 1;

export type ModelSmokeReceiptStatus = "passed" | "warning" | "failed" | string;

export interface ModelSmokeExitVerdict {
  readonly code: number;
  readonly reason: string;
}

export function modelSmokeExitVerdict(input: {
  readonly status: ModelSmokeReceiptStatus;
  readonly providerId: string;
  readonly allowWarning: boolean;
  readonly allowFailed: boolean;
}): ModelSmokeExitVerdict {
  if (input.status === "passed") {
    return { code: MODEL_SMOKE_EXIT_OK, reason: `model provider smoke passed for ${input.providerId}.` };
  }
  if (input.allowWarning || input.allowFailed) {
    return {
      code: MODEL_SMOKE_EXIT_OK,
      reason:
        `model provider smoke for ${input.providerId} was ${input.status}; ` +
        `treated as success because the caller opted in.`
    };
  }
  return {
    code: MODEL_SMOKE_EXIT_NOT_PASSED,
    reason:
      `model provider smoke did not pass for ${input.providerId} (status=${input.status}). ` +
      `Pass --allow-warning-receipt to treat a warning as success.`
  };
}

/** The exit-code table `omega model smoke` documents. Same constants the verdict returns. */
export function modelSmokeExitCodeHelp(): readonly string[] {
  return [
    "Exit codes:",
    `  ${MODEL_SMOKE_EXIT_OK}  the proof receipt passed`,
    `  ${MODEL_SMOKE_EXIT_NOT_PASSED}  the receipt was warning or failed (--allow-warning-receipt / --allow-failed-receipt opt out)`
  ];
}
