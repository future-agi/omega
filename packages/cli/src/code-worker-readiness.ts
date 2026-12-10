import {
  type AgentMailboxSnapshot,
  type OmegaCodeAgentSessionStatus,
  type OmegaInteractiveWorkerSession,
  type OmegaInteractiveWorkerSessionEval
} from "@omega/core";

export function codeWorkerBriefStatus(input: {
  readonly latestSession: OmegaInteractiveWorkerSession | undefined;
  readonly latestEval: OmegaInteractiveWorkerSessionEval | undefined;
  readonly mailbox: AgentMailboxSnapshot | undefined;
}): OmegaCodeAgentSessionStatus {
  if (input.latestSession === undefined) {
    return "not_started";
  }
  if (input.latestSession.status === "blocked" || input.latestSession.status === "failed") {
    return "needs_attention";
  }
  if (input.latestEval?.status === "failed") {
    return "needs_attention";
  }
  if ((input.mailbox?.summary.pendingCount ?? 0) > 0 || input.latestSession.metrics.unresolvedWorkerAsks > 0) {
    return "needs_response";
  }
  if (input.latestEval === undefined) {
    return "needs_eval";
  }
  return input.latestEval.status === "warning" ? "needs_attention" : "ready";
}

export function codeWorkerReadinessCheckExitCode(args: readonly string[], status: OmegaCodeAgentSessionStatus): number {
  return args.includes("--check") && status !== "ready" ? 1 : 0;
}

export function codeWorkerBriefBlockers(
  status: OmegaCodeAgentSessionStatus,
  latestEval: OmegaInteractiveWorkerSessionEval | undefined,
  mailbox: AgentMailboxSnapshot | undefined,
  latestSession: OmegaInteractiveWorkerSession | undefined
): string[] {
  const blockers: string[] = [];
  if (status === "not_started") {
    blockers.push("No interactive code-worker session exists yet.");
  }
  if (status === "needs_eval") {
    blockers.push("Latest interactive code-worker session has not been evaluated.");
  }
  if (latestEval?.status === "failed") {
    blockers.push("Latest interactive session eval failed.");
  }
  if (latestEval?.status === "warning") {
    blockers.push("Latest interactive session eval has warnings that need review.");
  }
  if ((mailbox?.summary.pendingCount ?? 0) > 0) {
    const pendingCount = mailbox!.summary.pendingCount;
    blockers.push(`Mailbox has ${pendingCount} pending ${pendingCount === 1 ? "delivery" : "deliveries"}.`);
  }
  const unresolvedWorkerAsks = latestSession?.metrics.unresolvedWorkerAsks ?? 0;
  if (unresolvedWorkerAsks > 0) {
    blockers.push(`Latest interactive code-worker session has ${unresolvedWorkerAsks} unresolved worker supervisor ask${unresolvedWorkerAsks === 1 ? "" : "s"}.`);
  }
  return uniqueText(blockers);
}

function uniqueText(values: readonly string[]): string[] {
  return Array.from(new Set(values));
}
