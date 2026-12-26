import type { Message, ToolRepetitionDecision, ToolRepetitionNotice } from "@omega/core";

export type ToolRepetitionGuardMode = "off" | "advisory" | "enforce";
export type SourceDiversityContinuationPolicy = "none" | "continue" | "warn";
export type ComputeCoverageAdvisoryPolicy = "none" | "inject" | "covered_by_artifact_notice";

export type ToolRepetitionGuardResponse =
  | Message[]
  | {
      readonly action: "finalize";
      readonly reason?: string;
      readonly finalizationBasis?: "retrieval_deadline";
      readonly messages?: Message[];
    }
  | undefined;

export function resolveToolRepetitionGuardMode(value: string | undefined): ToolRepetitionGuardMode {
  const setting = String(value ?? "").trim().toLowerCase();
  if (["0", "false", "off"].includes(setting)) return "off";
  return setting === "" || setting === "advisory" ? "advisory" : "enforce";
}

const DEFAULT_MAX_TOOL_CALLS_PER_TURN = 32;

/**
 * The most tool calls of one message, only when somebody asked for a limit. A message has no number of its own: it ends
 * with its answer, with Esc, with a budget, or when its steps bring nothing new (`no-progress.ts`).
 *
 * `guard` is `OMEGA_TOOL_REPETITION_GUARD`, `value` is `OMEGA_MAX_TOOL_CALLS_PER_TURN`. A number that is set holds exactly,
 * also when it is set alone; one that cannot be read, or a guard that is switched on without a number, means 32. A guard
 * that is set to off or advisory lifts the number.
 */
export function resolveMaxToolCallsPerTurn(
  guard: string | undefined,
  value: string | undefined,
): number | undefined {
  const isGuardSet = String(guard ?? "").trim().length > 0;
  const isEnforced = resolveToolRepetitionGuardMode(guard) === "enforce";
  if (isGuardSet && !isEnforced) return undefined;
  const setting = String(value ?? "").trim();
  if (setting.length === 0) return isEnforced ? DEFAULT_MAX_TOOL_CALLS_PER_TURN : undefined;
  const parsed = Number(setting);
  if (!Number.isFinite(parsed)) return DEFAULT_MAX_TOOL_CALLS_PER_TURN;
  return Math.min(Number.MAX_SAFE_INTEGER, Math.max(1, Math.floor(parsed)));
}

/** A retrieval deadline is absolute: diversity may be labeled, but cannot reopen tools afterward. */
export function sourceDiversityContinuationPolicy(
  singleSource: boolean,
  retrievalDeadlineReached: boolean,
): SourceDiversityContinuationPolicy {
  if (!singleSource) return "none";
  return retrievalDeadlineReached ? "warn" : "continue";
}

export function isRetrievalDeadlineEnforced(
  mode: ToolRepetitionGuardMode,
  decision: ToolRepetitionDecision | undefined,
): boolean {
  return mode === "enforce"
    && decision?.action === "finalize"
    && decision.finalizationBasis === "retrieval_deadline";
}

/**
 * A research turn with successful material local computation gets one advisory in advisory/enforce
 * modes. The artifact tracker's count-0 notice already contains the same coverage check, so it
 * satisfies the one-shot instead of producing a duplicate. This policy never changes tool
 * availability or finalization.
 */
export function computeCoverageAdvisoryPolicy(
  mode: ToolRepetitionGuardMode,
  materialComputeObserved: boolean,
  researchActivity: boolean,
  advisoryIssued: boolean,
  decision: ToolRepetitionDecision | undefined,
): ComputeCoverageAdvisoryPolicy {
  if (mode === "off" || advisoryIssued) return "none";
  const artifactCountZero = decision?.notices.some((notice) => (
    notice.kind === "post_artifact_compute_convergence" && notice.count === 0
  )) === true;
  if (artifactCountZero) return "covered_by_artifact_notice";
  return materialComputeObserved && researchActivity ? "inject" : "none";
}

/**
 * Suppress a later duplicate count-0 checklist, and the notice of the retrieval deadline where no deadline is enforced: it
 * says that the work is over. Reminders stay as they are.
 */
export function shouldDeliverToolRepetitionNotice(
  computeCoverageAlreadyIssued: boolean,
  notice: ToolRepetitionNotice,
  mode: ToolRepetitionGuardMode,
): boolean {
  if (notice.level === "finalize" && mode !== "enforce") return false;
  return !(
    computeCoverageAlreadyIssued &&
    notice.kind === "post_artifact_compute_convergence" &&
    notice.count === 0
  );
}

/**
 * Whether a model that browses is told to answer now because the context is nearly full. Only where the message has a
 * number of steps: without one the older results make room, and the work goes on.
 */
export function asksForAnswerWhenFull(input: {
  readonly hasStepLimit: boolean;
  readonly alreadyAsked: boolean;
  readonly browserResults: number;
}): boolean {
  return input.hasStepLimit && !input.alreadyAsked && input.browserResults > 0;
}

/** Payload-free operator receipt for each model-facing convergence notice. */
export function toolCallCapStopReceipt(limit: number): string {
  return `Tool-call limit reached (${limit} calls); the turn stopped with partial work. Type /continue to resume with a fresh tool budget.`;
}

export function toolRepetitionVisibleReceipt(notice: ToolRepetitionNotice): string {
  switch (notice.kind) {
    case "post_artifact_compute_convergence":
      return notice.level === "finalize"
        ? `Retrieval deadline: ${notice.count} calls after observed artifact-backed computation; a best-effort exact-format response is now required, with unresolved uncertainty preserved.`
        : notice.count === 0
          ? "Retrieval guard: artifact-backed computation observed without certification; synthesis requested."
          : `Retrieval guard: ${notice.count} calls after observed artifact-backed computation; synthesis requested without a verification claim.`;
    case "search_candidate_backlog":
      return `Search convergence guard: ${notice.count} candidate-bearing searches accumulated without a page read; requesting candidate reuse or reading before more search.`;
    case "search_candidate_stagnation":
      return "Search convergence guard: the latest search added no new candidate URLs; requesting reuse, reading, or an explicit unresolved result before reformulation.";
    case "same_call_stagnation":
      return `Tool repetition guard: the same full tool call produced no observable change ${notice.count} times; finalization or a genuinely different strategy is required.`;
    case "cross_tool_resource_repetition":
      return `Tool repetition guard: one resource was revisited across tools ${notice.count} times; course correction injected.`;
  }
}

/** Keep the controller's mode boundary explicit and independently testable. */
export function toolRepetitionGuardResponse(
  mode: ToolRepetitionGuardMode,
  decision: ToolRepetitionDecision | undefined,
  injectedMessages: Message[],
): ToolRepetitionGuardResponse {
  if (decision?.action === "finalize" && mode === "enforce") {
    return {
      action: "finalize",
      ...(decision.reason !== undefined ? { reason: decision.reason } : {}),
      ...(decision.finalizationBasis !== undefined
        ? { finalizationBasis: decision.finalizationBasis }
        : {}),
      ...(injectedMessages.length > 0 ? { messages: injectedMessages } : {}),
    };
  }
  return injectedMessages.length > 0 ? injectedMessages : undefined;
}
