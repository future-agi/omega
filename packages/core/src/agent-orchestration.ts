import { createHash } from "node:crypto";
import {
  agentReference,
  createAgentCommitment,
  createAgentInteractionEvent,
  createAgentMessage,
  createAgentTask,
  createContextLease,
  type AgentCommitment,
  type AgentEndpoint,
  type AgentInteractionEvent,
  type AgentMessage,
  type AgentReference,
  type AgentTask,
  type ContextLease,
  type ContextLeaseRef,
  type InteractionTrace
} from "./agent-communication.js";
import { nowIso } from "./id.js";
import { ownField } from "./own-fields.js";
import type { AgentSpec, JsonObject, JsonValue, MemoryKind, ToolName } from "./types.js";

export const OMEGA_AGENT_ORCHESTRATION_PLAN_PROTOCOL = "omega-agent-orchestration-plan/v0" as const;
export const OMEGA_AGENT_ORCHESTRATION_RECEIPT_PROTOCOL = "omega-agent-orchestration-receipt/v0" as const;

export type AgentOrchestrationPhase =
  | "orient"
  | "divide"
  | "lease"
  | "delegate"
  | "synchronize"
  | "review"
  | "integrate"
  | "consolidate";

export type AgentOrchestrationParticipantRole =
  | "operator"
  | "integrator"
  | "owner"
  | "reviewer"
  | "researcher"
  | "memory_steward"
  | "critic"
  | "observer";

export type AgentOrchestrationPriority = "low" | "normal" | "high" | "urgent";
export type AgentOrchestrationMergeStrategy = "owner_integrates" | "reviewer_gate" | "quorum_gate" | "operator_gate";
export type AgentOrchestrationLearningMode = "off" | "review_queue" | "consolidation_cycle";
export type AgentOrchestrationLearningCadence = "after_merge" | "nightly" | "weekly" | "manual";
export type AgentOrchestrationReceiptStatus = "ready" | "needs_review" | "blocked";
export type AgentOrchestrationGateStatus = "passed" | "warning" | "blocked" | "skipped";
export type AgentOrchestrationIssueSeverity = "warning" | "blocker";
export type AgentOrchestrationProgressStatus = "completed" | "failed" | "merged";

/**
 * One participant in an orchestration plan. A plain endpoint, reference or agent spec given in
 * `participants` becomes one of these with role `operator` (a human) or `owner`, and `required: true`.
 */
export interface AgentOrchestrationParticipant {
  /** Who the participant is. Work items name owners and reviewers by its `id`. */
  readonly endpoint: AgentReference;
  /** Its role. The first `integrator` or `operator` becomes the plan's initiator when none is given; a `memory_steward` sends the consolidation messages. */
  readonly role: AgentOrchestrationParticipantRole;
  /** When `true`, the receipt is blocked (`missing_required_participant`) unless the trace names this participant as an endpoint. Default here: not required. */
  readonly required?: boolean;
  /** What the participant can do. Recorded on the plan; nothing checks it. */
  readonly capabilities?: readonly string[];
  /** How many work items it may take at once. Recorded on the plan; nothing enforces it. */
  readonly maxParallelWorkItems?: number;
  /** Free-form JSON recorded on the plan. */
  readonly metadata?: JsonObject;
}

/** One unit of work in `createAgentOrchestrationPlan`. The plan turns each into a task, a delegation message and a commitment. */
export interface AgentOrchestrationWorkItemInput {
  /** The work item's id, unique in the plan. Other items' `dependsOn` and progress events name it. */
  readonly id: string;
  /** A short title, used as the delegation message's summary and in the commitment statement. */
  readonly title: string;
  /** What the owner must achieve; it becomes the task's objective. */
  readonly objective: string;
  /** The participant id that does the work. An id that is not a participant blocks the receipt (`unknown_owner`). */
  readonly ownerId: string;
  /** The participant id that reviews it. A reviewer makes review evidence required for this item; an unknown id blocks the receipt. */
  readonly reviewerId?: string;
  /** Work item ids that must complete first. An unknown id, or completing before a dependency, blocks the receipt. */
  readonly dependsOn?: readonly string[];
  /** How to tell the work is done; copied onto the task and the delegation message. */
  readonly successCriteria?: readonly string[];
  /** Evidence refs the work must produce. Each ref missing from the trace (and the receipt's `evidenceRefs`) blocks the receipt. */
  readonly expectedEvidence?: readonly string[];
  /** Context the owner may read. Any context, memory or artifact ref gives the item a context lease (read, cite, write back) held by its owner. */
  readonly contextRefs?: readonly string[];
  /** Memory records the owner may read, leased with `contextRefs`. */
  readonly memoryRefs?: readonly string[];
  /** Artifacts the owner may read, leased with `contextRefs`. */
  readonly artifactRefs?: readonly string[];
  /** The tools the owner may use, copied onto the task. Nothing here enforces them. */
  readonly allowedTools?: readonly ToolName[];
  /** Limits declared for the task, copied onto it. Nothing here enforces them. */
  readonly budget?: AgentTask["budget"];
  /** `low`, `normal`, `high` or `urgent`, recorded on the task; `high` and `urgent` carry over to the delegation message. Default: `normal`. */
  readonly priority?: AgentOrchestrationPriority;
  /** Free-form JSON recorded on the work item. */
  readonly metadata?: JsonObject;
}

export interface AgentOrchestrationWorkItem {
  readonly id: string;
  readonly title: string;
  readonly objective: string;
  readonly owner: AgentReference;
  readonly reviewer?: AgentReference;
  readonly dependsOn: readonly string[];
  readonly successCriteria: readonly string[];
  readonly expectedEvidence: readonly string[];
  readonly contextRefs: readonly string[];
  readonly memoryRefs: readonly string[];
  readonly artifactRefs: readonly string[];
  readonly allowedTools: readonly ToolName[];
  readonly budget?: AgentTask["budget"];
  readonly priority: AgentOrchestrationPriority;
  readonly metadata?: JsonObject;
}

/** What a plan expects to learn from merged work. `createAgentOrchestrationPlan` fills the fields left out. */
export interface AgentOrchestrationLearningLoop {
  /**
   * `off` skips the consolidate gate. `review_queue` makes merged work with no consolidation evidence a
   * warning (`needs_review`); `consolidation_cycle` makes it a blocker. Default: `consolidation_cycle`.
   */
  readonly mode: AgentOrchestrationLearningMode;
  /** When consolidation is meant to happen: `after_merge`, `nightly`, `weekly` or `manual`. Recorded on the consolidate gate; nothing schedules it. Default: `after_merge`. */
  readonly cadence: AgentOrchestrationLearningCadence;
  /** The memory kinds consolidation should produce. An empty list counts as absent. Default: `["episodic", "procedural"]`. */
  readonly memoryKinds: readonly MemoryKind[];
  /** Eval refs to rehearse learned memory against. Recorded on the plan; nothing runs them. */
  readonly rehearsalEvalRefs?: readonly string[];
  /** How long learned memory is kept. Recorded on the plan; nothing applies it. */
  readonly retentionPolicy?: JsonObject;
  /** Free-form JSON recorded on the plan. */
  readonly metadata?: JsonObject;
}

/** Input to `createAgentOrchestrationPlan`: who takes part, the work, and the gates the receipt checks. */
export interface CreateAgentOrchestrationPlanInput {
  /** The plan's id. Default: `agent-orchestration-` and 16 characters of the plan's fingerprint. */
  readonly planId?: string;
  /** When the plan was made (ISO-8601), stamped on every task, lease, message and commitment. Default: now. */
  readonly createdAt?: string;
  /** What the whole plan is for. Recorded on the plan, its trace and its receipt. */
  readonly objective: string;
  /** A conversation id carried on the delegation messages and the receipt. */
  readonly conversationId?: string;
  /** Who delegates the work and receives the commitments. Default: the first `integrator` or `operator` participant, else the first participant. */
  readonly initiator?: AgentReference | AgentEndpoint | AgentSpec;
  /** Everyone who takes part. At least one; an empty list throws. */
  readonly participants: readonly AgentOrchestrationParticipantInput[];
  /** The work to hand out. At least one; an empty list throws. */
  readonly workItems: readonly AgentOrchestrationWorkItemInput[];
  /**
   * The phases the receipt gates, in order, duplicates dropped. Leaving a phase out removes its gate but
   * not the issues behind it, which still block the receipt; only leaving out `integrate` also drops the
   * merge requirement. Default: all eight (`orient`, `divide`, `lease`, `delegate`, `synchronize`,
   * `review`, `integrate`, `consolidate`).
   */
  readonly phases?: readonly AgentOrchestrationPhase[];
  /**
   * Merge approval strategy:
   * - `owner_integrates`: review required only for work items naming a reviewer.
   * - `reviewer_gate` (default): review approval required for every work item.
   * - `quorum_gate`: requires at least `quorumSize` (default `Math.max(2, Math.floor(reviewerPool / 2) + 1)`) distinct non-owner reviewer approvals per work item.
   * - `operator_gate`: requires explicit approval from an `operator` (or `human`) participant per work item.
   */
  readonly mergeStrategy?: AgentOrchestrationMergeStrategy;
  /** Minimum distinct non-owner approving votes required per work item under `quorum_gate`. */
  readonly quorumSize?: number;
  /** The learning loop; fields left out take their defaults (see `AgentOrchestrationLearningLoop`). */
  readonly learningLoop?: Partial<AgentOrchestrationLearningLoop>;
  /** Plan-level evidence refs, listed on the plan with every work item's `expectedEvidence`. */
  readonly expectedEvidenceRefs?: readonly string[];
  /** Free-form JSON recorded on the plan. */
  readonly metadata?: JsonObject;
}

export type AgentOrchestrationParticipantInput =
  | AgentOrchestrationParticipant
  | AgentEndpoint
  | AgentReference
  | AgentSpec;

export interface AgentOrchestrationPlan {
  readonly protocol: typeof OMEGA_AGENT_ORCHESTRATION_PLAN_PROTOCOL;
  readonly planId: string;
  readonly fingerprint: string;
  readonly createdAt: string;
  readonly objective: string;
  readonly conversationId?: string;
  readonly initiator: AgentReference;
  readonly participants: readonly AgentOrchestrationParticipant[];
  readonly workItems: readonly AgentOrchestrationWorkItem[];
  readonly phases: readonly AgentOrchestrationPhase[];
  readonly mergeStrategy: AgentOrchestrationMergeStrategy;
  readonly quorumSize?: number;
  readonly learningLoop: AgentOrchestrationLearningLoop;
  readonly expectedEvidenceRefs: readonly string[];
  readonly tasks: readonly AgentTask[];
  readonly contextLeases: readonly ContextLease[];
  readonly delegationMessages: readonly AgentMessage[];
  readonly commitments: readonly AgentCommitment[];
  readonly metadata?: JsonObject;
}

/** Input to `createAgentOrchestrationProgressEvents`: one work item's outcome, as trace events for the receipt. */
export interface AgentOrchestrationProgressInput {
  /** The plan the work item belongs to. */
  readonly plan: AgentOrchestrationPlan;
  /** The work item. An id not in the plan throws. */
  readonly workItemId: string;
  /** `completed` or `merged` complete the task and fulfil its commitment; `failed` fails both. `merged` also adds the integrate message. */
  readonly status: AgentOrchestrationProgressStatus;
  /** When it happened (ISO-8601), stamped on every event. Default: now. */
  readonly timestamp?: string;
  /** Evidence the work produced, put on the task, the commitment and the review and merge messages. */
  readonly evidenceRefs?: readonly string[];
  /** Who reviewed it. Default: the work item's reviewer; with neither, no review message is added. */
  readonly reviewedById?: string;
  /** Multiple distinct reviewers casting votes (e.g. for `quorum_gate`). Merged with `reviewedById`. */
  readonly reviewedByIds?: readonly string[];
  /** Review vote decision (`accepted` or `rejected`). Defaults to `rejected` when `status === "failed"`, else `accepted`. */
  readonly reviewDecision?: "accepted" | "rejected";
  /** Operator participant id granting or denying explicit approval (for `operator_gate`). */
  readonly operatorApprovedById?: string;
  /** Operator gate decision (`approved` or `rejected`). Defaults to `approved` when `operatorApprovedById` is set. */
  readonly operatorDecision?: "approved" | "rejected";
  /** Who merged it. Setting it adds the integrate message even when `status` is not `merged`. Default sender: the plan's initiator. */
  readonly mergedById?: string;
  /** Memory records learned from the work. A non-empty list adds a consolidate message, sent by the `memory_steward` participant or the initiator. */
  readonly learnedMemoryRefs?: readonly string[];
  /** Free-form JSON merged into the task-completed event's metadata. */
  readonly metadata?: JsonObject;
}

/** Input to `createAgentOrchestrationReceipt`, which checks a plan's trace against its gates. */
export interface CreateAgentOrchestrationReceiptInput {
  /** The receipt's id. Default: `agent-orchestration-receipt-` and 16 characters of its fingerprint. */
  readonly receiptId?: string;
  /** When the receipt was made (ISO-8601). Default: now. */
  readonly generatedAt?: string;
  /** The plan to check. */
  readonly plan: AgentOrchestrationPlan;
  /** What happened: the plan's trace plus the progress events. Its endpoints decide which participants are present. */
  readonly trace: InteractionTrace;
  /** Evidence refs observed outside the trace. They count toward each work item's `expectedEvidence`. */
  readonly evidenceRefs?: readonly string[];
  /** Free-form JSON recorded on the receipt. */
  readonly metadata?: JsonObject;
}

export interface AgentOrchestrationGate {
  readonly phase: AgentOrchestrationPhase;
  readonly status: AgentOrchestrationGateStatus;
  readonly summary: string;
  readonly evidenceRefs: readonly string[];
  readonly metrics?: JsonObject;
}

export interface AgentOrchestrationIssue {
  readonly code:
    | "missing_required_participant"
    | "unknown_owner"
    | "unknown_reviewer"
    | "dependency_missing"
    | "dependency_unfinished"
    | "context_lease_missing"
    | "delegation_missing"
    | "commitment_missing"
    | "commitment_open"
    | "work_unfinished"
    | "work_failed"
    | "review_missing"
    | "quorum_not_met"
    | "operator_approval_missing"
    | "merge_missing"
    | "learning_consolidation_missing"
    | "expected_evidence_missing";
  readonly severity: AgentOrchestrationIssueSeverity;
  readonly message: string;
  readonly workItemId?: string;
  readonly evidenceRefs?: readonly string[];
  readonly metadata?: JsonObject;
}

export interface AgentOrchestrationMetrics {
  readonly participantCount: number;
  readonly requiredParticipantCount: number;
  readonly workItemCount: number;
  readonly delegatedWorkItems: number;
  readonly completedWorkItems: number;
  readonly failedWorkItems: number;
  readonly reviewedWorkItems: number;
  readonly mergedWorkItems: number;
  readonly consolidatedWorkItems: number;
  readonly contextLeaseCount: number;
  readonly commitmentCount: number;
  readonly fulfilledCommitments: number;
  readonly openCommitments: number;
  readonly dependencyViolations: number;
  readonly expectedEvidenceRefs: number;
  readonly observedEvidenceRefs: number;
}

export interface AgentOrchestrationReceipt {
  readonly protocol: typeof OMEGA_AGENT_ORCHESTRATION_RECEIPT_PROTOCOL;
  readonly receiptId: string;
  readonly planId: string;
  readonly fingerprint: string;
  readonly generatedAt: string;
  readonly status: AgentOrchestrationReceiptStatus;
  readonly objective: string;
  readonly traceId: string;
  readonly conversationId?: string;
  readonly gates: readonly AgentOrchestrationGate[];
  readonly issues: readonly AgentOrchestrationIssue[];
  readonly metrics: AgentOrchestrationMetrics;
  readonly evidenceRefs: readonly string[];
  readonly nextActions: readonly string[];
  readonly metadata?: JsonObject;
}

interface OrchestrationFacts {
  readonly participantIds: Set<string>;
  readonly delegatedWorkIds: Set<string>;
  readonly completedWorkIds: Set<string>;
  readonly failedWorkIds: Set<string>;
  readonly reviewedWorkIds: Set<string>;
  readonly reviewApprovalsByWorkId: Map<string, Set<string>>;
  readonly reviewRejectionsByWorkId: Map<string, Set<string>>;
  readonly operatorApprovedWorkIds: Set<string>;
  readonly operatorRejectedWorkIds: Set<string>;
  readonly mergedWorkIds: Set<string>;
  readonly consolidatedWorkIds: Set<string>;
  readonly leasedWorkIds: Set<string>;
  readonly committedWorkIds: Set<string>;
  readonly fulfilledCommitmentWorkIds: Set<string>;
  readonly openCommitmentWorkIds: Set<string>;
  readonly evidenceRefs: Set<string>;
}

const DEFAULT_PHASES: readonly AgentOrchestrationPhase[] = [
  "orient",
  "divide",
  "lease",
  "delegate",
  "synchronize",
  "review",
  "integrate",
  "consolidate"
];

export function createAgentOrchestrationPlan(input: CreateAgentOrchestrationPlanInput): AgentOrchestrationPlan {
  if (input.participants.length === 0) {
    throw new Error("Agent orchestration requires at least one participant.");
  }
  if (input.workItems.length === 0) {
    throw new Error("Agent orchestration requires at least one work item.");
  }

  const createdAt = input.createdAt ?? nowIso();
  const participants = input.participants.map(normalizeParticipant);
  const participantMap = new Map(participants.map((participant) => [participant.endpoint.id, participant.endpoint]));
  const initiator = normalizeInitiator(input.initiator, participants);
  const phases = normalizePhases(input.phases);
  const mergeStrategy = input.mergeStrategy ?? "reviewer_gate";
  const quorumSize = input.quorumSize !== undefined ? Math.max(1, Math.floor(input.quorumSize)) : undefined;
  const learningLoop = normalizeLearningLoop(input.learningLoop);
  const workItems = input.workItems.map((workItem) => normalizeWorkItem(workItem, participantMap));
  const expectedEvidenceRefs = uniqueStrings([
    ...(input.expectedEvidenceRefs ?? []),
    ...workItems.flatMap((workItem) => workItem.expectedEvidence)
  ]);
  const planBase = cleanObject({
    protocol: OMEGA_AGENT_ORCHESTRATION_PLAN_PROTOCOL,
    createdAt,
    objective: input.objective,
    conversationId: input.conversationId,
    initiator,
    participants,
    workItems,
    phases,
    mergeStrategy,
    ...(quorumSize !== undefined ? { quorumSize } : {}),
    learningLoop,
    expectedEvidenceRefs,
    metadata: input.metadata
  });
  const baseFingerprint = stableFingerprint(planBase);
  const planId = input.planId ?? `agent-orchestration-${baseFingerprint.slice(0, 16)}`;
  const contextLeases = workItems.flatMap((workItem) => createWorkItemContextLease(planId, createdAt, initiator, workItem));
  const tasks = workItems.map((workItem) => createWorkItemTask(planId, createdAt, initiator, workItem, contextLeases));
  const delegationMessages = workItems.map((workItem) => createWorkItemDelegationMessage(planId, createdAt, input.conversationId, initiator, workItem));
  const commitments = workItems.map((workItem) => createWorkItemCommitment(planId, createdAt, initiator, workItem, tasks));
  const shape = cleanObject({
    ...planBase,
    planId,
    tasks,
    contextLeases,
    delegationMessages,
    commitments
  });
  const fingerprint = stableFingerprint(shape);

  return cleanObject({
    ...shape,
    fingerprint
  }) as unknown as AgentOrchestrationPlan;
}

export function createAgentOrchestrationTrace(plan: AgentOrchestrationPlan): InteractionTrace {
  const events = [
    ...plan.contextLeases.map((contextLease) => createAgentInteractionEvent("agent.context_lease.created", {
      id: `evt_${contextLease.id}`,
      contextLease,
      timestamp: contextLease.createdAt,
      metadata: cleanObject({ protocol: plan.protocol, planId: plan.planId, phase: "lease", workItemId: jsonString(contextLease.metadata, "workItemId") })
    })),
    ...plan.tasks.map((task) => createAgentInteractionEvent("agent.task.delegated", {
      id: `evt_${task.id}`,
      task,
      timestamp: task.createdAt,
      metadata: cleanObject({ protocol: plan.protocol, planId: plan.planId, phase: "delegate", workItemId: jsonString(task.metadata, "workItemId") })
    })),
    ...plan.delegationMessages.map((message) => createAgentInteractionEvent("agent.message.sent", {
      id: `evt_${message.id}`,
      message,
      timestamp: message.timestamp,
      metadata: cleanObject({ protocol: plan.protocol, planId: plan.planId, phase: "delegate", workItemId: jsonString(message.metadata, "workItemId") })
    })),
    ...plan.commitments.map((commitment) => createAgentInteractionEvent("agent.commitment.updated", {
      id: `evt_${commitment.id}`,
      commitment,
      timestamp: commitment.createdAt,
      metadata: cleanObject({ protocol: plan.protocol, planId: plan.planId, phase: "synchronize", workItemId: jsonString(commitment.metadata, "workItemId") })
    }))
  ];

  return cleanObject({
    id: `trace_${plan.planId}`,
    conversationId: plan.conversationId,
    taskId: plan.planId,
    endpoints: plan.participants.map((participant) => endpointFromReference(participant.endpoint)),
    events,
    startedAt: plan.createdAt,
    metadata: {
      protocol: plan.protocol,
      planId: plan.planId,
      objective: plan.objective
    }
  }) as unknown as InteractionTrace;
}

export function createAgentOrchestrationProgressEvents(input: AgentOrchestrationProgressInput): readonly AgentInteractionEvent[] {
  const timestamp = input.timestamp ?? nowIso();
  const workItem = input.plan.workItems.find((item) => item.id === input.workItemId);
  if (workItem === undefined) {
    throw new Error(`Unknown orchestration work item: ${input.workItemId}`);
  }
  const task = input.plan.tasks.find((item) => jsonString(item.metadata, "workItemId") === workItem.id);
  if (task === undefined) {
    throw new Error(`No orchestration task found for work item: ${input.workItemId}`);
  }
  const commitment = input.plan.commitments.find((item) => jsonString(item.metadata, "workItemId") === workItem.id);
  const evidenceRefs = uniqueStrings(input.evidenceRefs ?? []);
  const integrator = input.mergedById !== undefined ? resolveParticipant(input.plan, input.mergedById) : input.plan.initiator;
  const taskStatus = input.status === "failed" ? "failed" : "succeeded";
  const events: AgentInteractionEvent[] = [];

  events.push(createAgentInteractionEvent("agent.task.completed", {
    id: `evt_${input.plan.planId}_${sanitizeId(workItem.id)}_${taskStatus}`,
    timestamp,
    task: cleanObject({
      ...task,
      status: taskStatus,
      updatedAt: timestamp,
      metadata: cleanObject({
        ...task.metadata,
        protocol: OMEGA_AGENT_ORCHESTRATION_RECEIPT_PROTOCOL,
        planId: input.plan.planId,
        phase: "synchronize",
        workItemId: workItem.id,
        actualEvidenceRefs: evidenceRefs,
        progressStatus: input.status
      })
    }) as unknown as AgentTask,
    metadata: cleanObject({
      protocol: OMEGA_AGENT_ORCHESTRATION_RECEIPT_PROTOCOL,
      planId: input.plan.planId,
      phase: "synchronize",
      workItemId: workItem.id,
      evidenceRefs,
      progressStatus: input.status,
      ...input.metadata
    })
  }));

  if (commitment !== undefined) {
    events.push(createAgentInteractionEvent("agent.commitment.updated", {
      id: `evt_${input.plan.planId}_${sanitizeId(workItem.id)}_commitment_${input.status}`,
      timestamp,
      commitment: cleanObject({
        ...commitment,
        status: input.status === "failed" ? "failed" : "fulfilled",
        evidenceRefs,
        updatedAt: timestamp,
        metadata: cleanObject({
          ...commitment.metadata,
          protocol: OMEGA_AGENT_ORCHESTRATION_RECEIPT_PROTOCOL,
          planId: input.plan.planId,
          phase: "synchronize",
          workItemId: workItem.id,
          progressStatus: input.status
        })
      }) as unknown as AgentCommitment,
      metadata: {
        protocol: OMEGA_AGENT_ORCHESTRATION_RECEIPT_PROTOCOL,
        planId: input.plan.planId,
        phase: "synchronize",
        workItemId: workItem.id
      }
    }));
  }

  const reviewerIds = uniqueStrings([
    ...(input.reviewedByIds ?? []),
    ...(input.reviewedById !== undefined ? [input.reviewedById] : []),
    ...(input.reviewedById === undefined && (input.reviewedByIds === undefined || input.reviewedByIds.length === 0) && workItem.reviewer !== undefined
      ? [workItem.reviewer.id]
      : [])
  ]);
  const reviewDecision = input.reviewDecision ?? (input.status === "failed" ? "rejected" : "accepted");

  for (const [reviewIdx, revId] of reviewerIds.entries()) {
    const reviewer = resolveParticipant(input.plan, revId);
    const suffix = reviewerIds.length === 1 ? "review" : `review_${sanitizeId(revId)}_${reviewIdx}`;
    const reviewMessage = createAgentMessage(cleanObject({
      id: `msg_${input.plan.planId}_${sanitizeId(workItem.id)}_${suffix}`,
      ...(input.plan.conversationId !== undefined ? { conversationId: input.plan.conversationId } : {}),
      taskId: task.id,
      from: reviewer,
      to: input.plan.initiator,
      intent: "approval",
      content: {
        workItemId: workItem.id,
        status: reviewDecision,
        evidenceRefs
      },
      artifactRefs: evidenceRefs,
      timestamp,
      metadata: {
        protocol: OMEGA_AGENT_ORCHESTRATION_RECEIPT_PROTOCOL,
        planId: input.plan.planId,
        phase: "review",
        workItemId: workItem.id
      }
    }));
    events.push(createAgentInteractionEvent("agent.message.sent", {
      id: `evt_${reviewMessage.id}`,
      timestamp,
      message: reviewMessage,
      metadata: {
        protocol: OMEGA_AGENT_ORCHESTRATION_RECEIPT_PROTOCOL,
        planId: input.plan.planId,
        phase: "review",
        workItemId: workItem.id
      }
    }));
  }

  if (input.operatorApprovedById !== undefined) {
    const operator = resolveParticipant(input.plan, input.operatorApprovedById);
    const operatorDecision = input.operatorDecision ?? "approved";
    const opMessage = createAgentMessage(cleanObject({
      id: `msg_${input.plan.planId}_${sanitizeId(workItem.id)}_operator_approval_${sanitizeId(operator.id)}`,
      ...(input.plan.conversationId !== undefined ? { conversationId: input.plan.conversationId } : {}),
      taskId: task.id,
      from: operator,
      to: input.plan.initiator,
      intent: "approval",
      content: {
        workItemId: workItem.id,
        status: operatorDecision,
        operatorApproval: true,
        evidenceRefs
      },
      artifactRefs: evidenceRefs,
      timestamp,
      metadata: {
        protocol: OMEGA_AGENT_ORCHESTRATION_RECEIPT_PROTOCOL,
        planId: input.plan.planId,
        phase: "review",
        operatorApproval: true,
        workItemId: workItem.id
      }
    }));
    events.push(createAgentInteractionEvent("agent.message.sent", {
      id: `evt_${opMessage.id}`,
      timestamp,
      message: opMessage,
      metadata: {
        protocol: OMEGA_AGENT_ORCHESTRATION_RECEIPT_PROTOCOL,
        planId: input.plan.planId,
        phase: "review",
        operatorApproval: true,
        workItemId: workItem.id
      }
    }));
  }

  if (input.status === "merged" || input.mergedById !== undefined) {
    const mergeMessage = createAgentMessage(cleanObject({
      id: `msg_${input.plan.planId}_${sanitizeId(workItem.id)}_integrate`,
      ...(input.plan.conversationId !== undefined ? { conversationId: input.plan.conversationId } : {}),
      taskId: task.id,
      from: integrator,
      to: input.plan.initiator,
      intent: "status",
      content: {
        workItemId: workItem.id,
        merged: true,
        evidenceRefs
      },
      artifactRefs: evidenceRefs,
      timestamp,
      metadata: {
        protocol: OMEGA_AGENT_ORCHESTRATION_RECEIPT_PROTOCOL,
        planId: input.plan.planId,
        phase: "integrate",
        workItemId: workItem.id
      }
    }));
    events.push(createAgentInteractionEvent("agent.message.sent", {
      id: `evt_${mergeMessage.id}`,
      timestamp,
      message: mergeMessage,
      metadata: {
        protocol: OMEGA_AGENT_ORCHESTRATION_RECEIPT_PROTOCOL,
        planId: input.plan.planId,
        phase: "integrate",
        workItemId: workItem.id
      }
    }));
  }

  if (input.learnedMemoryRefs !== undefined && input.learnedMemoryRefs.length > 0) {
    const steward = input.plan.participants.find((participant) => participant.role === "memory_steward")?.endpoint ?? input.plan.initiator;
    const learningMessage = createAgentMessage(cleanObject({
      id: `msg_${input.plan.planId}_${sanitizeId(workItem.id)}_consolidate`,
      ...(input.plan.conversationId !== undefined ? { conversationId: input.plan.conversationId } : {}),
      taskId: task.id,
      from: steward,
      to: input.plan.initiator,
      intent: "event",
      content: {
        workItemId: workItem.id,
        consolidated: true,
        learnedMemoryRefs: uniqueStrings(input.learnedMemoryRefs)
      },
      memoryRefs: uniqueStrings(input.learnedMemoryRefs),
      timestamp,
      metadata: {
        protocol: OMEGA_AGENT_ORCHESTRATION_RECEIPT_PROTOCOL,
        planId: input.plan.planId,
        phase: "consolidate",
        workItemId: workItem.id
      }
    }));
    events.push(createAgentInteractionEvent("agent.message.sent", {
      id: `evt_${learningMessage.id}`,
      timestamp,
      message: learningMessage,
      metadata: {
        protocol: OMEGA_AGENT_ORCHESTRATION_RECEIPT_PROTOCOL,
        planId: input.plan.planId,
        phase: "consolidate",
        workItemId: workItem.id
      }
    }));
  }

  return events;
}

export function createAgentOrchestrationReceipt(input: CreateAgentOrchestrationReceiptInput): AgentOrchestrationReceipt {
  const generatedAt = input.generatedAt ?? nowIso();
  const facts = collectOrchestrationFacts(input.plan, input.trace, input.evidenceRefs ?? []);
  const issues = collectOrchestrationIssues(input.plan, facts);
  const gates = input.plan.phases.map((phase) => createOrchestrationGate(phase, input.plan, facts, issues));
  const blockerCount = issues.filter((issue) => issue.severity === "blocker").length;
  const warningCount = issues.filter((issue) => issue.severity === "warning").length + gates.filter((gate) => gate.status === "warning").length;
  const status: AgentOrchestrationReceiptStatus = blockerCount > 0 || gates.some((gate) => gate.status === "blocked")
    ? "blocked"
    : warningCount > 0
      ? "needs_review"
      : "ready";
  const metrics = orchestrationMetrics(input.plan, facts, issues);
  const evidenceRefs = uniqueStrings([...facts.evidenceRefs]);
  const shape = cleanObject({
    protocol: OMEGA_AGENT_ORCHESTRATION_RECEIPT_PROTOCOL,
    planId: input.plan.planId,
    generatedAt,
    status,
    objective: input.plan.objective,
    traceId: input.trace.id,
    conversationId: input.plan.conversationId ?? input.trace.conversationId,
    gates,
    issues,
    metrics,
    evidenceRefs,
    nextActions: orchestrationNextActions(issues, gates),
    metadata: input.metadata
  });
  const fingerprint = stableFingerprint(shape);

  return cleanObject({
    ...shape,
    receiptId: input.receiptId ?? `agent-orchestration-receipt-${fingerprint.slice(0, 16)}`,
    fingerprint
  }) as unknown as AgentOrchestrationReceipt;
}

export function agentOrchestrationPlanToJson(plan: AgentOrchestrationPlan): JsonObject {
  return cleanObject(plan);
}

export function agentOrchestrationReceiptToJson(receipt: AgentOrchestrationReceipt): JsonObject {
  return cleanObject(receipt);
}

export function summarizeAgentOrchestrationPlan(plan: AgentOrchestrationPlan): JsonObject {
  return cleanObject({
    protocol: plan.protocol,
    planId: plan.planId,
    objective: plan.objective,
    participants: plan.participants.length,
    workItems: plan.workItems.length,
    phases: plan.phases,
    mergeStrategy: plan.mergeStrategy,
    learningMode: plan.learningLoop.mode,
    tasks: plan.tasks.length,
    contextLeases: plan.contextLeases.length,
    commitments: plan.commitments.length,
    expectedEvidenceRefs: plan.expectedEvidenceRefs.length
  });
}

export function summarizeAgentOrchestrationReceipt(receipt: AgentOrchestrationReceipt): JsonObject {
  return cleanObject({
    protocol: receipt.protocol,
    receiptId: receipt.receiptId,
    planId: receipt.planId,
    status: receipt.status,
    traceId: receipt.traceId,
    workItems: receipt.metrics.workItemCount,
    completedWorkItems: receipt.metrics.completedWorkItems,
    reviewedWorkItems: receipt.metrics.reviewedWorkItems,
    mergedWorkItems: receipt.metrics.mergedWorkItems,
    consolidatedWorkItems: receipt.metrics.consolidatedWorkItems,
    issues: receipt.issues.length,
    blockers: receipt.issues.filter((issue) => issue.severity === "blocker").length,
    warnings: receipt.issues.filter((issue) => issue.severity === "warning").length,
    nextActions: receipt.nextActions
  });
}

function normalizeParticipant(input: AgentOrchestrationParticipantInput): AgentOrchestrationParticipant {
  if ("endpoint" in input && isJsonObject(input.endpoint)) {
    return cleanObject({
      endpoint: agentReference(input.endpoint as AgentReference),
      role: input.role,
      required: input.required,
      capabilities: input.capabilities !== undefined ? [...input.capabilities] : undefined,
      maxParallelWorkItems: input.maxParallelWorkItems,
      metadata: input.metadata
    }) as unknown as AgentOrchestrationParticipant;
  }
  const reference = participantReference(input as AgentReference | AgentEndpoint | AgentSpec);
  return cleanObject({
    endpoint: reference,
    role: reference.kind === "human" ? "operator" : "owner",
    required: true
  }) as unknown as AgentOrchestrationParticipant;
}

function participantReference(input: AgentReference | AgentEndpoint | AgentSpec): AgentReference {
  if ("instructions" in input && "model" in input) {
    return cleanObject({
      id: input.id,
      kind: "agent",
      agentId: input.id,
      name: input.name
    }) as unknown as AgentReference;
  }
  return agentReference(input as AgentReference | AgentEndpoint);
}

function normalizeInitiator(
  input: AgentReference | AgentEndpoint | AgentSpec | undefined,
  participants: readonly AgentOrchestrationParticipant[]
): AgentReference {
  if (input !== undefined) {
    return participantReference(input);
  }
  const preferred = participants.find((participant) => participant.role === "integrator" || participant.role === "operator") ?? participants[0]!;
  return preferred.endpoint;
}

function normalizeWorkItem(
  input: AgentOrchestrationWorkItemInput,
  participantMap: ReadonlyMap<string, AgentReference>
): AgentOrchestrationWorkItem {
  const owner = participantMap.get(input.ownerId) ?? { id: input.ownerId, kind: "agent" as const, agentId: input.ownerId };
  const reviewer = input.reviewerId !== undefined
    ? participantMap.get(input.reviewerId) ?? { id: input.reviewerId, kind: "agent" as const, agentId: input.reviewerId }
    : undefined;
  return cleanObject({
    id: input.id,
    title: input.title,
    objective: input.objective,
    owner,
    reviewer,
    dependsOn: uniqueStrings(input.dependsOn ?? []),
    successCriteria: uniqueStrings(input.successCriteria ?? []),
    expectedEvidence: uniqueStrings(input.expectedEvidence ?? []),
    contextRefs: uniqueStrings(input.contextRefs ?? []),
    memoryRefs: uniqueStrings(input.memoryRefs ?? []),
    artifactRefs: uniqueStrings(input.artifactRefs ?? []),
    allowedTools: uniqueStrings(input.allowedTools ?? []),
    budget: input.budget,
    priority: input.priority ?? "normal",
    metadata: input.metadata
  }) as unknown as AgentOrchestrationWorkItem;
}

function normalizePhases(input: readonly AgentOrchestrationPhase[] | undefined): readonly AgentOrchestrationPhase[] {
  const values = input !== undefined && input.length > 0 ? input : DEFAULT_PHASES;
  const seen = new Set<AgentOrchestrationPhase>();
  const result: AgentOrchestrationPhase[] = [];
  for (const phase of values) {
    if (!seen.has(phase)) {
      seen.add(phase);
      result.push(phase);
    }
  }
  return result;
}

function normalizeLearningLoop(input: Partial<AgentOrchestrationLearningLoop> | undefined): AgentOrchestrationLearningLoop {
  return cleanObject({
    mode: input?.mode ?? "consolidation_cycle",
    cadence: input?.cadence ?? "after_merge",
    memoryKinds: input?.memoryKinds !== undefined && input.memoryKinds.length > 0 ? [...input.memoryKinds] : ["episodic", "procedural"],
    rehearsalEvalRefs: input?.rehearsalEvalRefs !== undefined ? uniqueStrings(input.rehearsalEvalRefs) : undefined,
    retentionPolicy: input?.retentionPolicy,
    metadata: input?.metadata
  }) as unknown as AgentOrchestrationLearningLoop;
}

function createWorkItemContextLease(
  planId: string,
  createdAt: string,
  initiator: AgentReference,
  workItem: AgentOrchestrationWorkItem
): ContextLease[] {
  const refs: ContextLeaseRef[] = [
    ...workItem.contextRefs.map((id) => ({ kind: "context" as const, id })),
    ...workItem.memoryRefs.map((id) => ({ kind: "memory" as const, id })),
    ...workItem.artifactRefs.map((id) => ({ kind: "artifact" as const, id }))
  ];
  if (refs.length === 0) {
    return [];
  }
  return [createContextLease({
    id: `lease_${sanitizeId(planId)}_${sanitizeId(workItem.id)}`,
    issuer: initiator,
    holder: workItem.owner,
    refs,
    permissions: ["read", "cite", "write_back"],
    scope: `orchestration:${planId}:${workItem.id}`,
    createdAt,
    metadata: {
      protocol: OMEGA_AGENT_ORCHESTRATION_PLAN_PROTOCOL,
      planId,
      workItemId: workItem.id,
      phase: "lease"
    }
  })];
}

function createWorkItemTask(
  planId: string,
  createdAt: string,
  initiator: AgentReference,
  workItem: AgentOrchestrationWorkItem,
  leases: readonly ContextLease[]
): AgentTask {
  const contextLeaseIds = leases
    .filter((lease) => jsonString(lease.metadata, "workItemId") === workItem.id)
    .map((lease) => lease.id);
  return createAgentTask(cleanObject({
    id: `task_${sanitizeId(planId)}_${sanitizeId(workItem.id)}`,
    from: initiator,
    to: workItem.owner,
    objective: workItem.objective,
    status: "accepted",
    successCriteria: [...workItem.successCriteria],
    ...(workItem.allowedTools.length > 0 ? { allowedTools: [...workItem.allowedTools] } : {}),
    ...(workItem.budget !== undefined ? { budget: workItem.budget } : {}),
    expectedEvidence: [...workItem.expectedEvidence],
    ...(contextLeaseIds.length > 0 ? { contextLeaseIds } : {}),
    createdAt,
    updatedAt: createdAt,
    metadata: {
      protocol: OMEGA_AGENT_ORCHESTRATION_PLAN_PROTOCOL,
      planId,
      workItemId: workItem.id,
      phase: "delegate",
      title: workItem.title,
      priority: workItem.priority,
      dependsOn: [...workItem.dependsOn]
    }
  }));
}

function createWorkItemDelegationMessage(
  planId: string,
  createdAt: string,
  conversationId: string | undefined,
  initiator: AgentReference,
  workItem: AgentOrchestrationWorkItem
): AgentMessage {
  return createAgentMessage(cleanObject({
    id: `msg_${sanitizeId(planId)}_${sanitizeId(workItem.id)}_delegate`,
    ...(conversationId !== undefined ? { conversationId } : {}),
    taskId: `task_${sanitizeId(planId)}_${sanitizeId(workItem.id)}`,
    from: initiator,
    to: workItem.owner,
    intent: "delegation",
    priority: workItem.priority === "urgent" ? "urgent" : workItem.priority === "high" ? "high" : "normal",
    content: {
      workItemId: workItem.id,
      title: workItem.title,
      objective: workItem.objective,
      successCriteria: [...workItem.successCriteria],
      dependsOn: [...workItem.dependsOn],
      expectedEvidence: [...workItem.expectedEvidence]
    },
    contentSummary: workItem.title,
    ...(workItem.contextRefs.length > 0 ? { contextRefs: [...workItem.contextRefs] } : {}),
    ...(workItem.memoryRefs.length > 0 ? { memoryRefs: [...workItem.memoryRefs] } : {}),
    ...(workItem.artifactRefs.length > 0 ? { artifactRefs: [...workItem.artifactRefs] } : {}),
    timestamp: createdAt,
    metadata: {
      protocol: OMEGA_AGENT_ORCHESTRATION_PLAN_PROTOCOL,
      planId,
      workItemId: workItem.id,
      phase: "delegate"
    }
  }));
}

function createWorkItemCommitment(
  planId: string,
  createdAt: string,
  initiator: AgentReference,
  workItem: AgentOrchestrationWorkItem,
  tasks: readonly AgentTask[]
): AgentCommitment {
  const task = tasks.find((item) => jsonString(item.metadata, "workItemId") === workItem.id);
  return createAgentCommitment(cleanObject({
    id: `commitment_${sanitizeId(planId)}_${sanitizeId(workItem.id)}`,
    ...(task?.id !== undefined ? { taskId: task.id } : {}),
    from: workItem.owner,
    to: initiator,
    statement: `Deliver ${workItem.title} with reviewable evidence.`,
    status: "accepted",
    dependencies: [...workItem.dependsOn],
    createdAt,
    updatedAt: createdAt,
    metadata: {
      protocol: OMEGA_AGENT_ORCHESTRATION_PLAN_PROTOCOL,
      planId,
      workItemId: workItem.id,
      phase: "synchronize"
    }
  }));
}

function collectOrchestrationFacts(
  plan: AgentOrchestrationPlan,
  trace: InteractionTrace,
  extraEvidenceRefs: readonly string[]
): OrchestrationFacts {
  const facts: OrchestrationFacts = {
    participantIds: new Set(trace.endpoints.map((endpoint) => endpoint.id)),
    delegatedWorkIds: new Set(),
    completedWorkIds: new Set(),
    failedWorkIds: new Set(),
    reviewedWorkIds: new Set(),
    reviewApprovalsByWorkId: new Map(),
    reviewRejectionsByWorkId: new Map(),
    operatorApprovedWorkIds: new Set(),
    operatorRejectedWorkIds: new Set(),
    mergedWorkIds: new Set(),
    consolidatedWorkIds: new Set(),
    leasedWorkIds: new Set(),
    committedWorkIds: new Set(),
    fulfilledCommitmentWorkIds: new Set(),
    openCommitmentWorkIds: new Set(),
    evidenceRefs: new Set(extraEvidenceRefs)
  };
  const operatorParticipantIds = new Set(
    plan.participants
      .filter((participant) => participant.role === "operator" || participant.endpoint.kind === "human")
      .map((participant) => participant.endpoint.id)
  );
  const quorumEligibleParticipantIds = new Set(
    plan.participants
      .filter(
        (participant) =>
          participant.role === "reviewer"
          || participant.role === "critic"
          || participant.role === "operator"
          || participant.role === "integrator"
      )
      .map((participant) => participant.endpoint.id)
  );
  const workItemOwnerById = new Map(plan.workItems.map((workItem) => [workItem.id, workItem.owner.id]));

  for (const event of trace.events) {
    addEvidenceRefs(facts.evidenceRefs, event.metadata);
    const workItemId = eventWorkItemId(event);
    if (event.contextLease !== undefined) {
      addEvidenceRefs(facts.evidenceRefs, event.contextLease.metadata);
      if (workItemId !== undefined || jsonString(event.contextLease.metadata, "workItemId") !== undefined) {
        facts.leasedWorkIds.add(workItemId ?? jsonString(event.contextLease.metadata, "workItemId")!);
      }
    }
    if (event.task !== undefined) {
      addEvidenceRefs(facts.evidenceRefs, event.task.metadata);
      if (workItemId !== undefined) {
        if (event.kind === "agent.task.delegated") {
          facts.delegatedWorkIds.add(workItemId);
        }
        if (event.kind === "agent.task.completed" && event.task.status === "succeeded") {
          facts.completedWorkIds.add(workItemId);
        }
        if (event.kind === "agent.task.completed" && ["failed", "cancelled", "timed_out"].includes(event.task.status)) {
          facts.failedWorkIds.add(workItemId);
        }
      }
    }
    if (event.message !== undefined) {
      for (const ref of [
        ...(event.message.contextRefs ?? []),
        ...(event.message.memoryRefs ?? []),
        ...(event.message.artifactRefs ?? []),
        ...(event.message.traceRefs ?? [])
      ]) {
        facts.evidenceRefs.add(ref);
      }
      addEvidenceRefs(facts.evidenceRefs, event.message.metadata);
      const msgPhase = jsonString(event.message.metadata, "phase");
      const msgContentObj =
        event.message.content !== null && typeof event.message.content === "object" && !Array.isArray(event.message.content)
          ? (event.message.content as JsonObject)
          : undefined;
      const decisionStatus = msgContentObj !== undefined ? ownField(msgContentObj, "status") : undefined;
      const isRejected = decisionStatus === "rejected" || decisionStatus === "denied";
      const isOperatorSender =
        operatorParticipantIds.has(event.message.from.id) || event.message.from.kind === "human";
      const isOperatorApprovalFlag =
        event.message.metadata?.operatorApproval === true || msgContentObj?.operatorApproval === true || msgPhase === "operator_approval";

      if (workItemId !== undefined && (msgPhase === "review" || msgPhase === "operator_approval")) {
        const senderId = event.message.from.id;
        const ownerId = workItemOwnerById.get(workItemId);
        if (!isRejected) {
          if (quorumEligibleParticipantIds.has(senderId)) {
            facts.reviewedWorkIds.add(workItemId);
            if (senderId !== ownerId) {
              const voters = facts.reviewApprovalsByWorkId.get(workItemId) ?? new Set<string>();
              voters.add(senderId);
              facts.reviewApprovalsByWorkId.set(workItemId, voters);
            }
          } else if (plan.mergeStrategy !== "quorum_gate") {
            facts.reviewedWorkIds.add(workItemId);
          }
          if (isOperatorSender && (event.message.intent === "approval" || isOperatorApprovalFlag)) {
            facts.operatorApprovedWorkIds.add(workItemId);
          }
        } else {
          const rejectors = facts.reviewRejectionsByWorkId.get(workItemId) ?? new Set<string>();
          rejectors.add(senderId);
          facts.reviewRejectionsByWorkId.set(workItemId, rejectors);
          if (isOperatorSender) {
            facts.operatorRejectedWorkIds.add(workItemId);
          }
        }
      }
      if (workItemId !== undefined && msgPhase === "integrate") {
        facts.mergedWorkIds.add(workItemId);
      }
      if (workItemId !== undefined && msgPhase === "consolidate") {
        facts.consolidatedWorkIds.add(workItemId);
      }
    }
    if (event.commitment !== undefined) {
      addEvidenceRefs(facts.evidenceRefs, event.commitment.metadata);
      for (const ref of event.commitment.evidenceRefs ?? []) {
        facts.evidenceRefs.add(ref);
      }
      if (workItemId !== undefined) {
        facts.committedWorkIds.add(workItemId);
        if (event.commitment.status === "fulfilled") {
          facts.fulfilledCommitmentWorkIds.add(workItemId);
        }
        if (["proposed", "accepted", "active", "revised", "blocked"].includes(event.commitment.status)) {
          facts.openCommitmentWorkIds.add(workItemId);
        }
      }
    }
  }

  for (const workItem of plan.workItems) {
    if (plan.contextLeases.some((lease) => jsonString(lease.metadata, "workItemId") === workItem.id)) {
      facts.leasedWorkIds.add(workItem.id);
    }
  }

  return facts;
}

function collectOrchestrationIssues(plan: AgentOrchestrationPlan, facts: OrchestrationFacts): AgentOrchestrationIssue[] {
  const participantIds = new Set(plan.participants.map((participant) => participant.endpoint.id));
  const workItemIds = new Set(plan.workItems.map((workItem) => workItem.id));
  const issues: AgentOrchestrationIssue[] = [];

  for (const participant of plan.participants) {
    if (participant.required === true && !facts.participantIds.has(participant.endpoint.id)) {
      issues.push({
        code: "missing_required_participant",
        severity: "blocker",
        message: `Required participant ${participant.endpoint.id} is not present in the interaction trace.`
      });
    }
  }

  for (const workItem of plan.workItems) {
    if (!participantIds.has(workItem.owner.id)) {
      issues.push({
        code: "unknown_owner",
        severity: "blocker",
        workItemId: workItem.id,
        message: `Work item ${workItem.id} is assigned to unknown owner ${workItem.owner.id}.`
      });
    }
    if (workItem.reviewer !== undefined && !participantIds.has(workItem.reviewer.id)) {
      issues.push({
        code: "unknown_reviewer",
        severity: "blocker",
        workItemId: workItem.id,
        message: `Work item ${workItem.id} is assigned to unknown reviewer ${workItem.reviewer.id}.`
      });
    }
    for (const dependency of workItem.dependsOn) {
      if (!workItemIds.has(dependency)) {
        issues.push({
          code: "dependency_missing",
          severity: "blocker",
          workItemId: workItem.id,
          message: `Work item ${workItem.id} depends on unknown work item ${dependency}.`
        });
      } else if (facts.completedWorkIds.has(workItem.id) && !facts.completedWorkIds.has(dependency)) {
        issues.push({
          code: "dependency_unfinished",
          severity: "blocker",
          workItemId: workItem.id,
          message: `Work item ${workItem.id} completed before dependency ${dependency} completed.`
        });
      }
    }
    if (workItemHasRefs(workItem) && !facts.leasedWorkIds.has(workItem.id)) {
      issues.push({
        code: "context_lease_missing",
        severity: "blocker",
        workItemId: workItem.id,
        message: `Work item ${workItem.id} has context, memory, or artifact refs but no context lease evidence.`
      });
    }
    if (!facts.delegatedWorkIds.has(workItem.id)) {
      issues.push({
        code: "delegation_missing",
        severity: "blocker",
        workItemId: workItem.id,
        message: `Work item ${workItem.id} has no delegation event.`
      });
    }
    if (!facts.committedWorkIds.has(workItem.id)) {
      issues.push({
        code: "commitment_missing",
        severity: "blocker",
        workItemId: workItem.id,
        message: `Work item ${workItem.id} has no commitment evidence.`
      });
    }
    if (facts.openCommitmentWorkIds.has(workItem.id) && !facts.fulfilledCommitmentWorkIds.has(workItem.id)) {
      issues.push({
        code: "commitment_open",
        severity: "blocker",
        workItemId: workItem.id,
        message: `Work item ${workItem.id} still has an open commitment.`
      });
    }
    if (facts.failedWorkIds.has(workItem.id)) {
      issues.push({
        code: "work_failed",
        severity: "blocker",
        workItemId: workItem.id,
        message: `Work item ${workItem.id} failed.`
      });
    }
    if (!facts.completedWorkIds.has(workItem.id)) {
      issues.push({
        code: "work_unfinished",
        severity: "blocker",
        workItemId: workItem.id,
        message: `Work item ${workItem.id} has not completed.`
      });
    }
    if (requiresReview(plan, workItem) && !facts.reviewedWorkIds.has(workItem.id)) {
      issues.push({
        code: "review_missing",
        severity: "blocker",
        workItemId: workItem.id,
        message: `Work item ${workItem.id} needs review evidence before integration.`
      });
    }
    if (plan.mergeStrategy === "quorum_gate") {
      const requiredQuorum = requiredQuorumForWorkItem(plan, workItem);
      const approvals = facts.reviewApprovalsByWorkId.get(workItem.id)?.size ?? 0;
      if (approvals < requiredQuorum) {
        issues.push({
          code: "quorum_not_met",
          severity: "blocker",
          workItemId: workItem.id,
          message: `Work item ${workItem.id} has ${approvals}/${requiredQuorum} distinct non-owner reviewer approval(s) required for quorum_gate.`,
          metadata: { approvals, requiredQuorum }
        });
      }
    }
    if (plan.mergeStrategy === "operator_gate") {
      const approved = facts.operatorApprovedWorkIds.has(workItem.id) && !facts.operatorRejectedWorkIds.has(workItem.id);
      if (!approved) {
        issues.push({
          code: "operator_approval_missing",
          severity: "blocker",
          workItemId: workItem.id,
          message: facts.operatorRejectedWorkIds.has(workItem.id)
            ? `Work item ${workItem.id} was rejected by an operator under operator_gate.`
            : `Work item ${workItem.id} requires explicit operator approval under operator_gate.`
        });
      }
    }
    if (plan.phases.includes("integrate") && !facts.mergedWorkIds.has(workItem.id)) {
      issues.push({
        code: "merge_missing",
        severity: "blocker",
        workItemId: workItem.id,
        message: `Work item ${workItem.id} has not been integrated into the shared plan output.`
      });
    }
    if (plan.learningLoop.mode !== "off" && facts.mergedWorkIds.has(workItem.id) && !facts.consolidatedWorkIds.has(workItem.id)) {
      issues.push({
        code: "learning_consolidation_missing",
        severity: plan.learningLoop.mode === "consolidation_cycle" ? "blocker" : "warning",
        workItemId: workItem.id,
        message: `Work item ${workItem.id} has no learning consolidation evidence.`
      });
    }
    for (const expected of workItem.expectedEvidence) {
      if (!facts.evidenceRefs.has(expected)) {
        issues.push({
          code: "expected_evidence_missing",
          severity: "blocker",
          workItemId: workItem.id,
          evidenceRefs: [expected],
          message: `Work item ${workItem.id} is missing expected evidence ref ${expected}.`
        });
      }
    }
  }

  return issues;
}

function createOrchestrationGate(
  phase: AgentOrchestrationPhase,
  plan: AgentOrchestrationPlan,
  facts: OrchestrationFacts,
  issues: readonly AgentOrchestrationIssue[]
): AgentOrchestrationGate {
  const workItemIds = plan.workItems.map((workItem) => workItem.id);
  const workItemCount = Math.max(workItemIds.length, 1);
  switch (phase) {
    case "orient": {
      const blocked = issues.some((issue) => issue.code === "missing_required_participant");
      return gate(phase, blocked ? "blocked" : "passed", blocked ? "Required participants are missing." : "Required participants are present.", [...facts.participantIds], {
        participants: facts.participantIds.size,
        requiredParticipants: plan.participants.filter((participant) => participant.required === true).length
      });
    }
    case "divide": {
      const blockers = issues.filter((issue) => issue.code === "unknown_owner" || issue.code === "unknown_reviewer" || issue.code === "dependency_missing");
      return gate(phase, blockers.length > 0 ? "blocked" : "passed", blockers.length > 0 ? "Work ownership or dependency graph is incomplete." : "Work ownership and dependencies are explicit.", workItemIds, {
        workItems: plan.workItems.length,
        dependencies: plan.workItems.reduce((total, workItem) => total + workItem.dependsOn.length, 0)
      });
    }
    case "lease": {
      const missing = issues.filter((issue) => issue.code === "context_lease_missing");
      const needed = plan.workItems.filter(workItemHasRefs).length;
      return gate(phase, missing.length > 0 ? "blocked" : "passed", missing.length > 0 ? "Context lease evidence is missing." : "Context, memory, and artifact refs are leased.", plan.contextLeases.map((lease) => lease.id), {
        needed,
        observed: facts.leasedWorkIds.size
      });
    }
    case "delegate": {
      const missing = issues.filter((issue) => issue.code === "delegation_missing");
      return gate(phase, missing.length > 0 ? "blocked" : "passed", missing.length > 0 ? "Delegation evidence is missing." : "All work items have delegation events.", [...facts.delegatedWorkIds], {
        delegated: facts.delegatedWorkIds.size,
        required: workItemCount
      });
    }
    case "synchronize": {
      const blockers = issues.filter((issue) => issue.code === "commitment_missing" || issue.code === "commitment_open" || issue.code === "work_unfinished" || issue.code === "work_failed" || issue.code === "dependency_unfinished");
      return gate(phase, blockers.length > 0 ? "blocked" : "passed", blockers.length > 0 ? "Work, commitments, or dependencies are not synchronized." : "Work is complete and commitments are closed.", [...facts.completedWorkIds], {
        completed: facts.completedWorkIds.size,
        failed: facts.failedWorkIds.size,
        openCommitments: facts.openCommitmentWorkIds.size
      });
    }
    case "review": {
      const blockers = issues.filter(
        (issue) =>
          issue.code === "review_missing"
          || issue.code === "quorum_not_met"
          || issue.code === "operator_approval_missing"
      );
      const needsReview = plan.workItems.filter((workItem) => requiresReview(plan, workItem)).length;
      const summary = blockers.some((issue) => issue.code === "quorum_not_met")
        ? "Quorum approval count is not met."
        : blockers.some((issue) => issue.code === "operator_approval_missing")
          ? "Explicit operator approval is missing."
          : blockers.length > 0
            ? "Review evidence is missing."
            : "Review evidence covers required work.";
      return gate(phase, blockers.length > 0 ? "blocked" : "passed", summary, [...facts.reviewedWorkIds], {
        reviewed: facts.reviewedWorkIds.size,
        required: needsReview,
        mergeStrategy: plan.mergeStrategy,
        ...(plan.mergeStrategy === "quorum_gate"
          ? { requiredQuorum: plan.quorumSize ?? defaultQuorumSize(plan) }
          : {}),
        ...(plan.mergeStrategy === "operator_gate"
          ? { operatorApproved: facts.operatorApprovedWorkIds.size }
          : {})
      });
    }
    case "integrate": {
      const blockers = issues.filter(
        (issue) =>
          issue.code === "merge_missing"
          || issue.code === "quorum_not_met"
          || issue.code === "operator_approval_missing"
      );
      const summary = blockers.some((issue) => issue.code === "quorum_not_met")
        ? "Integration is blocked until quorum approvals are met."
        : blockers.some((issue) => issue.code === "operator_approval_missing")
          ? "Integration is blocked awaiting explicit operator approval."
          : blockers.length > 0
            ? "Integrated output evidence is missing."
            : "Completed work is integrated.";
      return gate(phase, blockers.length > 0 ? "blocked" : "passed", summary, [...facts.mergedWorkIds], {
        merged: facts.mergedWorkIds.size,
        required: workItemCount
      });
    }
    case "consolidate": {
      if (plan.learningLoop.mode === "off") {
        return gate(phase, "skipped", "Learning consolidation is disabled for this plan.", [], {});
      }
      const missing = issues.filter((issue) => issue.code === "learning_consolidation_missing");
      return gate(phase, missing.length > 0 ? (plan.learningLoop.mode === "consolidation_cycle" ? "blocked" : "warning") : "passed", missing.length > 0 ? "Learning consolidation evidence is missing." : "Merged work has memory consolidation evidence.", [...facts.consolidatedWorkIds], {
        consolidated: facts.consolidatedWorkIds.size,
        mode: plan.learningLoop.mode,
        cadence: plan.learningLoop.cadence
      });
    }
  }
}

function gate(
  phase: AgentOrchestrationPhase,
  status: AgentOrchestrationGateStatus,
  summary: string,
  evidenceRefs: readonly string[],
  metrics: JsonObject
): AgentOrchestrationGate {
  return cleanObject({
    phase,
    status,
    summary,
    evidenceRefs: uniqueStrings(evidenceRefs),
    metrics
  }) as unknown as AgentOrchestrationGate;
}

function orchestrationMetrics(
  plan: AgentOrchestrationPlan,
  facts: OrchestrationFacts,
  issues: readonly AgentOrchestrationIssue[]
): AgentOrchestrationMetrics {
  return {
    participantCount: plan.participants.length,
    requiredParticipantCount: plan.participants.filter((participant) => participant.required === true).length,
    workItemCount: plan.workItems.length,
    delegatedWorkItems: facts.delegatedWorkIds.size,
    completedWorkItems: facts.completedWorkIds.size,
    failedWorkItems: facts.failedWorkIds.size,
    reviewedWorkItems: facts.reviewedWorkIds.size,
    mergedWorkItems: facts.mergedWorkIds.size,
    consolidatedWorkItems: facts.consolidatedWorkIds.size,
    contextLeaseCount: facts.leasedWorkIds.size,
    commitmentCount: facts.committedWorkIds.size,
    fulfilledCommitments: facts.fulfilledCommitmentWorkIds.size,
    openCommitments: [...facts.openCommitmentWorkIds].filter((workItemId) => !facts.fulfilledCommitmentWorkIds.has(workItemId)).length,
    dependencyViolations: issues.filter((issue) => issue.code === "dependency_missing" || issue.code === "dependency_unfinished").length,
    expectedEvidenceRefs: plan.expectedEvidenceRefs.length,
    observedEvidenceRefs: facts.evidenceRefs.size
  };
}

function orchestrationNextActions(
  issues: readonly AgentOrchestrationIssue[],
  gates: readonly AgentOrchestrationGate[]
): readonly string[] {
  return uniqueStrings([
    ...issues.slice(0, 10).map((issue) => `${issue.severity}:${issue.code}${issue.workItemId !== undefined ? `:${issue.workItemId}` : ""}`),
    ...gates.filter((gate) => gate.status === "blocked" || gate.status === "warning").map((gate) => `repair:${gate.phase}:${gate.summary}`)
  ]);
}

function requiresReview(plan: AgentOrchestrationPlan, workItem: AgentOrchestrationWorkItem): boolean {
  return workItem.reviewer !== undefined || plan.mergeStrategy === "reviewer_gate" || plan.mergeStrategy === "quorum_gate";
}

function defaultQuorumSize(plan: AgentOrchestrationPlan): number {
  const reviewerPool = plan.participants.filter(
    (participant) =>
      participant.role === "reviewer"
      || participant.role === "critic"
      || participant.role === "operator"
      || participant.role === "integrator"
  ).length;
  return Math.max(2, Math.floor(reviewerPool / 2) + 1);
}

function requiredQuorumForWorkItem(plan: AgentOrchestrationPlan, workItem: AgentOrchestrationWorkItem): number {
  if (plan.quorumSize !== undefined) {
    return Math.max(1, Math.floor(plan.quorumSize));
  }
  const eligible = plan.participants.filter(
    (participant) =>
      participant.endpoint.id !== workItem.owner.id
      && (participant.role === "reviewer"
        || participant.role === "critic"
        || participant.role === "operator"
        || participant.role === "integrator")
  ).length;
  return Math.max(2, Math.floor(eligible / 2) + 1);
}

function workItemHasRefs(workItem: AgentOrchestrationWorkItem): boolean {
  return workItem.contextRefs.length + workItem.memoryRefs.length + workItem.artifactRefs.length > 0;
}

function resolveParticipant(plan: AgentOrchestrationPlan, id: string): AgentReference {
  return plan.participants.find((participant) => participant.endpoint.id === id)?.endpoint ?? { id, kind: "agent", agentId: id };
}

function endpointFromReference(reference: AgentReference): AgentEndpoint {
  return cleanObject({
    id: reference.id,
    kind: reference.kind ?? "agent",
    agentId: reference.agentId,
    name: reference.name
  }) as unknown as AgentEndpoint;
}

function eventWorkItemId(event: AgentInteractionEvent): string | undefined {
  return jsonString(event.metadata, "workItemId") ??
    jsonString(event.task?.metadata, "workItemId") ??
    jsonString(event.message?.metadata, "workItemId") ??
    jsonString(event.commitment?.metadata, "workItemId") ??
    jsonString(event.contextLease?.metadata, "workItemId");
}

function addEvidenceRefs(target: Set<string>, metadata: JsonObject | undefined): void {
  for (const ref of jsonStringArray(metadata, "evidenceRefs")) {
    target.add(ref);
  }
  for (const ref of jsonStringArray(metadata, "actualEvidenceRefs")) {
    target.add(ref);
  }
}

function jsonString(value: JsonObject | undefined, key: string): string | undefined {
  const item = value?.[key];
  return typeof item === "string" && item.length > 0 ? item : undefined;
}

function jsonStringArray(value: JsonObject | undefined, key: string): string[] {
  const item = value?.[key];
  return Array.isArray(item) ? item.filter((entry): entry is string => typeof entry === "string" && entry.length > 0) : [];
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function uniqueStrings(values: readonly string[]): string[] {
  return [...new Set(values.filter(Boolean))].sort();
}

function sanitizeId(value: string): string {
  return value.trim().replace(/[^a-zA-Z0-9_.:-]+/g, "_").replace(/^_+|_+$/g, "") || "item";
}

function stableFingerprint(value: JsonValue): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function cleanObject<T = JsonObject>(value: unknown): T {
  return JSON.parse(JSON.stringify(value ?? {})) as T;
}
