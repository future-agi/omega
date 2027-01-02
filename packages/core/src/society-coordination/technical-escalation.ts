import type { CheckReceipt, RunSettlement } from "../run-settlement/index.js";

export interface AttemptEvidence {
  settlement: RunSettlement;
  costUsd: number;
  attempt: number;
  hasVerifiedTree?: boolean;
}

/** One fresh attempt, never a continuation of the author's transcript. */
export function planSecondAttempt(first: AttemptEvidence, remainingUsd: number) {
  const { settlement, attempt, costUsd } = first;
  if (attempt !== 1 || !(costUsd > 0) || !Number.isFinite(costUsd) || !(remainingUsd > 0)) return undefined;
  if (settlement.status === "deadline" ? first.hasVerifiedTree !== false :
      settlement.status !== "unverified" || !["failed_check", "regression", "scope", "reproduction"].includes(settlement.reason)) {
    return undefined;
  }
  return {
    attempt: 2, freshContext: true, separateWorktree: true,
    maxCostUsd: Math.min(costUsd * 0.6, remainingUsd),
  } as const;
}

export const defaultChain = ["claude-opus-5-6", "gpt-6.3-astra", "grok-4.7"] as const;

export interface ConnectedModel {
  provider: string;
  model: string;
}

/** Capabilities come from the authenticated host rather than inferred model-name prefixes. */
export function resolveEscalationModel(input: {
  first: AttemptEvidence;
  reason: "failed_check" | "regression" | "scope" | "reproduction" | "timeout" | "refused";
  remainingUsd: number;
  current: ConnectedModel;
  allowedProviders: readonly string[];
  connected: readonly ConnectedModel[];
  chain?: readonly string[];
}): ConnectedModel | undefined {
  const { first, reason, current } = input;
  if (reason === "refused" || !planSecondAttempt(first, input.remainingUsd)) return undefined;
  if (first.settlement.status === "deadline" ? reason !== "timeout" :
      first.settlement.status !== "unverified" || first.settlement.reason !== reason) return undefined;
  for (const model of input.chain ?? defaultChain) {
    const candidate = input.connected.find(route => route.model === model && route.provider !== current.provider &&
      input.allowedProviders.includes(route.provider));
    if (candidate) return { provider: candidate.provider, model };
  }
  return undefined;
}

export interface CandidateEvidence {
  verified: boolean;
  newlyFailing: readonly string[];
  criticCounterexamples: number;
  passingTargetedChecks: number;
  /** For scope review only. */
  diffSize?: number | null;
  attempt: number;
}

export function rankCandidates<T extends CandidateEvidence>(candidates: readonly T[]): T[] {
  const clean = (item: T) => item.newlyFailing.length === 0 && item.criticCounterexamples === 0;
  return [...candidates].sort((a, b) =>
    Number(b.verified && clean(b)) - Number(a.verified && clean(a)) ||
    Number(clean(b)) - Number(clean(a)) ||
    b.passingTargetedChecks - a.passingTargetedChecks ||
    a.attempt - b.attempt);
}

export type CriticVerdict =
  | { action: "accept" }
  | { action: "reject"; counterexampleCommand: string; exitCode: number; treeHash: string };

export interface CriticInput {
  request: string;
  diff: string;
  receipts: readonly CheckReceipt[];
}

/** No tool access or author transcript. Only a host-confirmed test failure can veto delivery. */
export async function evaluateCritic(
  input: CriticInput,
  treeHash: string,
  propose: (view: CriticInput) => Promise<string | undefined>,
  runReadOnly: (command: string, treeHash: string) => Promise<{ treeHash: string; exitCode: number; executed: boolean }>,
): Promise<CriticVerdict> {
  const receipts = input.receipts.map(({ command, treeHash, kind, timestampMs, newlyFailing, exitCode }) =>
    ({ command, treeHash, kind, timestampMs, newlyFailing: [...newlyFailing], exitCode }));
  const command = (await propose({ request: input.request, diff: input.diff, receipts }))?.trim();
  if (command && treeHash) {
    const result = await runReadOnly(command, treeHash);
    if (result.executed && result.treeHash === treeHash && Number.isInteger(result.exitCode) &&
        result.exitCode > 0 && result.exitCode < 124) {
      return { action: "reject", counterexampleCommand: command, exitCode: result.exitCode, treeHash };
    }
  }
  return { action: "accept" };
}

export function shouldActivateSwarm(input: { writeAreas: readonly string[]; explicitlyRequested?: boolean }): boolean {
  if (input.explicitlyRequested === true) return true;
  const paths = input.writeAreas.map(path => path.replaceAll("\\", "/").replace(/\/+$/u, ""));
  if (paths.some(path => !path || path.split("/").some(part => !part || part === "." || part === ".."))) return false;
  const roots = [...new Set(paths)].filter(path => !paths.some(parent => path.startsWith(parent + "/")));
  return roots.length >= 2;
}
