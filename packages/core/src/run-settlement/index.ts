import { evaluateReproductionReceipt } from "./change-ledger.js";
export * from "./change-ledger.js";

/** Host observations, never a model's self-assessment. */
export interface CheckReceipt {
  command: string;
  treeHash: string;
  exitCode: number;
  kind: "reproduction" | "targeted" | "regression";
  newlyFailing: string[];
  timestampMs: number;
  /** Completed tests, excluding skips and collection failures. */
  testsExecuted?: number;
}

export type RunSettlement =
  | { status: "answered" }
  | { status: "verified"; deliveredTreeHash: string; receipt: CheckReceipt }
  | { status: "unverified"; reason: "unchecked" | "failed_check" | "regression" | "scope" | "reproduction" }
  | { status: "refused" }
  | { status: "empty" }
  | { status: "deadline" }
  | { status: "failed" };

export interface RunEvidence {
  text?: string;
  toolCalls?: number;
  changed?: boolean;
  declined?: boolean;
  failed?: boolean;
  deadline?: boolean;
  deliveredTreeHash?: string;
  receipts?: readonly CheckReceipt[];
  unresolvedScope?: boolean;
  comparison?: Pick<import("./regression-comparator.js").RegressionComparison, "complete" | "newlyFailing">;
  bugFix?: { baseTreeHash: string; infeasibleReason?: string };
}

export function shouldRetryEmpty(input: RunEvidence, retries: number): boolean {
  return retries === 0 && settleRun(input).status === "empty";
}

/** An edit invalidates all receipts for the old tree. A baseline failure is not a new regression. */
export function settleRun(input: RunEvidence): RunSettlement {
  if (input.declined) return { status: "refused" };
  if (input.failed) return { status: "failed" };
  const hash = input.deliveredTreeHash;
  const checks = hash ? input.receipts?.filter(r => r.treeHash === hash && r.command.trim()) ?? [] : [];
  const regression = Boolean(input.comparison?.newlyFailing.length) || checks.some(r => r.newlyFailing.length > 0);
  const emptyRegression = (r: CheckReceipt) => r.kind === "regression" && r.testsExecuted !== undefined &&
    (!Number.isSafeInteger(r.testsExecuted) || r.testsExecuted <= 0);
  const passed = checks.find(r => !emptyRegression(r) && r.exitCode === 0 && r.newlyFailing.length === 0);
  const failed = checks.some(r => r.kind !== "regression" && r.exitCode !== 0 &&
    !checks.some(next => next.kind === r.kind && next.command === r.command &&
      next.timestampMs > r.timestampMs && next.exitCode === 0));
  const missingReproduction = input.bugFix && !evaluateReproductionReceipt(input.receipts ?? [], {
    ...input.bugFix, finalTreeHash: hash ?? "",
  }).satisfied;
  if (input.comparison?.complete !== false && !missingReproduction && hash && passed && !regression && !failed && !input.unresolvedScope) {
    return { status: "verified", deliveredTreeHash: hash, receipt: passed };
  }
  if (input.deadline) return { status: "deadline" };
  if (regression) return { status: "unverified", reason: "regression" };
  if (input.comparison?.complete === false) return { status: "unverified", reason: "unchecked" };
  if (missingReproduction) return { status: "unverified", reason: "reproduction" };
  if (input.unresolvedScope) return { status: "unverified", reason: "scope" };
  if (!failed && checks.some(emptyRegression)) return { status: "unverified", reason: "unchecked" };
  if (failed || checks.length) return { status: "unverified", reason: "failed_check" };
  if (input.changed) return { status: "unverified", reason: "unchecked" };
  if (input.text?.trim()) return { status: "answered" };
  return input.toolCalls ? { status: "unverified", reason: "unchecked" } : { status: "empty" };
}

export function mapSettlementToExitCode(settlement: RunSettlement, options: { strictExitCodes?: boolean } = {}): number {
  switch (settlement.status) {
    case "answered":
    case "verified": return 0;
    case "failed": return 1;
    case "deadline": return options.strictExitCodes ? 124 : 1;
    case "unverified": return options.strictExitCodes ? 2 : 0;
    case "refused": return options.strictExitCodes ? 3 : 0;
    case "empty": return options.strictExitCodes ? 4 : 0;
  }
}

export * from "./regression-comparator.js";
export * from "./project-runners.js";
