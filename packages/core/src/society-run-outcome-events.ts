/**
 * The facts a finished `runSociety` run records in its trace so that both receipts can be rebuilt from the
 * returned trace alone and agree with the run's `status`.
 *
 * - Orchestration progress: each lane that finished completes (or fails) its planned work item, fulfils (or
 *   fails) its commitment, and a done lane is merged with its artifact as evidence. These are what
 *   `createAgentOrchestrationReceipt` checks against the plan.
 * - Society session: each lane that finished is a deliberation contribution from the member that ran it
 *   (`support` when done, `concern` when degraded, `block` when failed), citing the lane's artifact. When the
 *   run completed, each seated member that ran no lane records an `abstain` contribution (present, no stance,
 *   no evidence), and the runtime records its acceptance as a society decision (`approved`, outcome `merged`),
 *   decided by the run's coordinator on those lane outcomes, with every seat counted as a participant. A run
 *   that did not complete records no abstention and no decision, so its session receipt stays blocked with
 *   `missing_decision`.
 *
 * - A rejected plan: when `reviewPlan` rejects, the run ends before dispatch with a trace of its own (the
 *   society's formation and the `plan-review` decision), carried on `SocietyPlanRejectedError`.
 *
 * Nothing here is a message members exchanged: every lane event is tagged `source: "society-runtime"`.
 */
import {
  createAgentDeliberationContribution,
  createAgentInteractionEvent,
  createAgentSocietyDecision,
  type AgentDeliberationStance,
  type AgentEndpoint,
  type AgentInteractionEvent,
  type AgentReference,
  type AgentSociety,
  type AgentSocietyMember,
  type InteractionTrace,
} from "./agent-communication.js";
import { createAgentOrchestrationProgressEvents, type AgentOrchestrationPlan } from "./agent-orchestration.js";
import { societyPlanReviewEventMetadata, type SocietyPlanReviewRecord } from "./society-plan-review.js";
import type { JsonObject } from "./types.js";

/** One lane's final state, as the progress ledger holds it. */
export interface SocietyRunLaneOutcome {
  readonly subtaskId: string;
  readonly objective: string;
  readonly assignee: string;
  readonly state: string;
}

export interface SocietyRunOutcomeEventsInput {
  readonly societyId: string;
  readonly goal: string;
  /** The run's overall status; only `completed` records an acceptance decision. */
  readonly status: "completed" | "partial" | "failed";
  readonly plan: AgentOrchestrationPlan;
  readonly lanes: readonly SocietyRunLaneOutcome[];
  /** The society's members as last formed (required members and quorum come from here). */
  readonly members: readonly AgentSocietyMember[];
  readonly quorum?: number;
  readonly timestamp: string;
  readonly idGen: () => string;
}

const SOURCE = "society-runtime";
const STANCE_BY_STATE: Readonly<Record<string, AgentDeliberationStance>> = {
  done: "support",
  degraded: "concern",
  failed: "block",
};

/** The topic a run's lane contributions and acceptance decision share. */
export function societyRunResultTopicId(societyId: string): string {
  return `${societyId}:result`;
}

function clip(text: string, max: number): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length <= max ? line : `${textStart(line, max - 1)}…`;
}

/** Orchestration progress events: done lanes merge, failed lanes fail, anything else stays open. */
export function societyRunProgressEvents(input: Pick<SocietyRunOutcomeEventsInput, "plan" | "lanes" | "timestamp">): AgentInteractionEvent[] {
  const events: AgentInteractionEvent[] = [];
  for (const lane of input.lanes) {
    const workItem = input.plan.workItems.find((item) => item.id === lane.subtaskId);
    if (workItem === undefined || (lane.state !== "done" && lane.state !== "failed")) continue;
    events.push(...createAgentOrchestrationProgressEvents({
      plan: input.plan,
      workItemId: lane.subtaskId,
      status: lane.state === "done" ? "merged" : "failed",
      timestamp: input.timestamp,
      evidenceRefs: lane.state === "done" ? [...workItem.expectedEvidence, `artifact:${lane.subtaskId}`] : [],
      metadata: { source: SOURCE },
    }));
  }
  return events;
}

/** Society session events: one contribution per finished lane, plus the acceptance decision on completion. */
export function societyRunSessionEvents(input: SocietyRunOutcomeEventsInput): AgentInteractionEvent[] {
  const topicId = societyRunResultTopicId(input.societyId);
  const events: AgentInteractionEvent[] = [];
  const contributionIds: string[] = [];
  const artifactRefs: string[] = [];
  for (const lane of input.lanes) {
    const stance = STANCE_BY_STATE[lane.state];
    if (stance === undefined) continue;
    const evidenceRefs = lane.state === "failed" ? [] : [`artifact:${lane.subtaskId}`];
    artifactRefs.push(...evidenceRefs);
    const contribution = createAgentDeliberationContribution({
      id: input.idGen(),
      societyId: input.societyId,
      topicId,
      from: { id: lane.assignee },
      stance,
      statement: `Lane ${lane.subtaskId} ${lane.state}: ${clip(lane.objective, 200)}`,
      ...(evidenceRefs.length > 0 ? { evidenceRefs } : {}),
      timestamp: input.timestamp,
      metadata: { source: SOURCE, subtaskId: lane.subtaskId, state: lane.state },
    });
    contributionIds.push(contribution.id);
    events.push(createAgentInteractionEvent("agent.society.deliberation", {
      id: input.idGen(),
      timestamp: input.timestamp,
      deliberation: contribution,
      metadata: { source: SOURCE, societyId: input.societyId, topicId } as JsonObject,
    }));
  }
  if (input.status !== "completed") return events;

  // Every lane finished. A seat whose member ran no lane was given nothing to do: it is recorded present and
  // abstaining (no stance, no evidence), so the session reads it present instead of absent, and the decision
  // counts every seat as a participant, as attendance counts toward a quorum.
  const workers = new Set(input.lanes.map((lane) => lane.assignee));
  const abstained = new Set<string>();
  for (const member of input.members) {
    const memberId = member.endpoint.id;
    if (workers.has(memberId) || abstained.has(memberId)) continue;
    abstained.add(memberId);
    const contribution = createAgentDeliberationContribution({
      id: input.idGen(),
      societyId: input.societyId,
      topicId,
      from: { id: memberId },
      stance: "abstain",
      statement: `Seated as ${member.role}; no lane was assigned to this member.`,
      timestamp: input.timestamp,
      metadata: { source: SOURCE, role: member.role, state: "no_lane" },
    });
    contributionIds.push(contribution.id);
    events.push(createAgentInteractionEvent("agent.society.deliberation", {
      id: input.idGen(),
      timestamp: input.timestamp,
      deliberation: contribution,
      metadata: { source: SOURCE, societyId: input.societyId, topicId } as JsonObject,
    }));
  }
  const participantCount = input.members.length;
  const coordinator: AgentReference = { id: input.plan.initiator.id };
  const decision = createAgentSocietyDecision({
    id: input.idGen(),
    societyId: input.societyId,
    topicId,
    question: `Accept the merged result for: ${clip(input.goal, 200)}`,
    status: "approved",
    rule: "owner_decides",
    outcome: "merged",
    rationale: `Every lane finished (${input.lanes.length}/${input.lanes.length}); the runtime merged their artifacts.` +
      (abstained.size > 0 ? ` ${abstained.size} seated member(s) ran no lane and abstained.` : ""),
    decidedBy: coordinator,
    ...(input.quorum !== undefined ? { quorum: input.quorum } : {}),
    participantCount,
    eligibleCount: input.members.length,
    evidenceRefs: [...artifactRefs, ...contributionIds],
    timestamp: input.timestamp,
    metadata: { source: SOURCE, basis: "lane-outcomes" },
  });
  events.push(createAgentInteractionEvent("agent.society.decision", {
    id: input.idGen(),
    timestamp: input.timestamp,
    decision,
    metadata: { source: SOURCE, societyId: input.societyId, topicId } as JsonObject,
  }));
  return events;
}

export interface SocietyPlanRejectionTraceInput {
  /** A snapshot of the society as formed (the runtime passes a copy, not its live object). */
  readonly society: AgentSociety;
  readonly goal: string;
  /** The rejection as recorded: `decision: "reject"`, no dispatched lanes. */
  readonly rejection: SocietyPlanReviewRecord;
  /** The runtime protocol the trace's metadata names. */
  readonly protocol: string;
  readonly startedAt: string;
  readonly rejectedAt: string;
  readonly idGen: () => string;
}

/**
 * The trace of a run whose plan `reviewPlan` rejected: the society's formation, then the `plan-review` decision.
 * No task was delegated, so no lane appears in it. Each member is an endpoint named by its role.
 */
export function societyPlanRejectionTrace(input: SocietyPlanRejectionTraceInput): InteractionTrace {
  const societyId = input.society.id;
  return {
    id: input.idGen(),
    conversationId: societyId,
    endpoints: input.society.members.map((member): AgentEndpoint => ({
      id: member.endpoint.id,
      kind: "agent",
      agentId: member.endpoint.id,
      name: member.role,
    })),
    events: [
      createAgentInteractionEvent("agent.society.formed", {
        id: input.idGen(),
        society: input.society,
        timestamp: input.rejectedAt,
        metadata: { societyId, goal: input.goal } as JsonObject,
      }),
      createAgentInteractionEvent("agent.society.decision", {
        id: input.idGen(),
        timestamp: input.rejectedAt,
        metadata: societyPlanReviewEventMetadata(input.rejection) as JsonObject,
      }),
    ],
    startedAt: input.startedAt,
    endedAt: input.rejectedAt,
    metadata: { societyId, goal: input.goal, protocol: input.protocol } as JsonObject,
  };
}
import { textStart } from "./society-text-cut.js";
