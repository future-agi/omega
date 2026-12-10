/** Bounded observation from a nested runtime. It never replaces canonical managed task status or authority. */
export interface OmegaNestedMemberFinding {
  readonly protocol: "omega-nested-member-finding/v1";
  readonly status: "running" | "completed" | "failed" | "cancelled";
  /** May be empty before the nested runtime returns its ID, including interrupted/failed starts. */
  readonly runId: string;
  readonly agentId: string;
  readonly sessionId: string;
  readonly member: {
    readonly societyId?: string;
    readonly societyMemberId?: string;
    readonly societyMemberRole?: string;
    readonly societySubtaskId?: string;
    readonly societyToolScope?: string;
    readonly delegationId?: string;
  };
  /** Retained text, at most 24000 characters; the original length records truncation. */
  readonly finalMessage: string;
  readonly finalMessageTruncated: boolean;
  readonly finalMessageOriginalLength: number;
  /** At most 100 summaries. Native managed TaskStepResults remain on the canonical record separately. */
  readonly stepResults: readonly {
    readonly name: string;
    readonly ok: boolean;
    readonly text: string;
    readonly truncated: boolean;
    readonly originalLength: number;
  }[];
  readonly stepsOmitted: number;
  readonly durationMs: number;
  readonly toolCount: number;
  readonly truncated: boolean;
  /** Positive host-owned follow-up attempt; it does not re-adjudicate the original criterion. */
  readonly followUpAttempt?: number;
  readonly error?: string;
}
