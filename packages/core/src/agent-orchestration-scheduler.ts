/**
 * agent-orchestration-scheduler.ts
 *
 * The autonomous orchestration/society scheduler.
 *
 * COMPOSES (does not duplicate) the existing receipt builders:
 *   - createAgentOrchestrationPlan / createAgentOrchestrationReceipt  (agent-orchestration.ts)
 *   - createAgentSocietySessionPlan / createAgentSocietySessionReceipt (agent-society-session.ts)
 *   - InMemoryAgentMailboxStore / acknowledgeDelivery / claimNextDelivery (agent-mailbox.ts)
 *
 * Default-OFF: nothing in an existing run path constructs this scheduler, so
 * the tree is byte-identical to before until an explicit caller wires it in.
 *
 * Deterministic: no Math.random(); the only clock touch is through the injected
 * `clock` function (defaults to `() => new Date().toISOString()` for production,
 * but tests pass a deterministic stub).
 *
 * Fail-closed: dispatch happens ONLY when the orchestration receipt is `ready`.
 * A `blocked` or `needs_review` receipt produces a SchedulerCycleResult whose
 * `status` is `"gated"` and whose `dispatched` array is empty.
 */

import {
  createAgentOrchestrationReceipt,
  createAgentOrchestrationTrace,
  createAgentOrchestrationProgressEvents,
  type AgentOrchestrationPlan,
  type AgentOrchestrationReceipt,
  type AgentOrchestrationReceiptStatus,
} from "./agent-orchestration.js";
import {
  createAgentSocietySessionPlan,
  createAgentSocietySessionReceipt,
  type AgentSocietySessionPlan,
  type AgentSocietySessionReceipt,
} from "./agent-society-session.js";
import {
  InMemoryAgentMailboxStore,
  acknowledgeAgentMailboxDelivery,
  agentMailboxDeliveryToInteractionEvent,
  type AgentMailboxStore,
  type AgentMailboxDelivery,
  type AgentMailboxSession,
  type CreateAgentMailboxAcknowledgementInput,
} from "./agent-mailbox.js";
import type {
  AgentReference,
  AgentSociety,
  InteractionTrace,
} from "./agent-communication.js";
import type { JsonObject } from "./types.js";

// ---------------------------------------------------------------------------
// Protocol constants
// ---------------------------------------------------------------------------

export const OMEGA_AGENT_ORCHESTRATION_SCHEDULER_PROTOCOL =
  "omega-agent-orchestration-scheduler/v0" as const;

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

/**
 * Status of a single scheduler cycle:
 * - `"dispatched"`: the orchestration receipt was `ready`; work items were
 *   dispatched into the mailbox and the decision record was written.
 * - `"gated"`: the receipt was `blocked` or `needs_review`; nothing was
 *   dispatched (fail-closed guarantee).
 * - `"empty"`: the mailbox had no claimable work; the cycle ran but did
 *   nothing additional.
 */
export type SchedulerCycleStatus = "dispatched" | "gated" | "empty";

/** A work-item dispatch record written during one scheduler cycle. */
export interface SchedulerDispatchRecord {
  /** The work-item id from the orchestration plan. */
  readonly workItemId: string;
  /** The mailbox delivery that was created for this work item. */
  readonly deliveryId: string;
  /** The id of the mailbox session used. */
  readonly sessionId: string;
  /** ISO timestamp when the dispatch was recorded. */
  readonly dispatchedAt: string;
  readonly metadata?: JsonObject;
}

/**
 * A decision record that closes a scheduler cycle.
 * Dissent member ids are carried first-class so no minority position
 * is silently dropped.
 */
export interface SchedulerDecisionRecord {
  readonly protocol: typeof OMEGA_AGENT_ORCHESTRATION_SCHEDULER_PROTOCOL;
  readonly decisionId: string;
  /** The orchestration plan this decision is for. */
  readonly planId: string;
  /** Receipt id whose `ready` status authorised this decision. */
  readonly orchestrationReceiptId: string;
  /** Society-session receipt id, if a deliberation was provided. */
  readonly societyReceiptId?: string;
  /** Final status of the gating receipt. */
  readonly receiptStatus: AgentOrchestrationReceiptStatus;
  /**
   * Ids of society members who registered a dissent stance.
   * Sourced directly from the `AgentSocietySessionPlan.dissentMemberIds` so
   * a minority position is never silently dropped.
   */
  readonly dissentMemberIds: readonly string[];
  /** Work items that were dispatched in this cycle. */
  readonly dispatched: readonly SchedulerDispatchRecord[];
  /** Acknowledged delivery ids collected during the collect phase. */
  readonly acknowledged: readonly string[];
  /** ISO timestamp. */
  readonly decidedAt: string;
  /** Free-form rationale surfaced by the society deliberation, if any. */
  readonly rationale?: string;
  readonly metadata?: JsonObject;
}

/** Result returned by a single `runSchedulerCycle` call. */
export interface SchedulerCycleResult {
  readonly status: SchedulerCycleStatus;
  readonly orchestrationReceipt: AgentOrchestrationReceipt;
  readonly societyReceipt?: AgentSocietySessionReceipt;
  /** Populated only when `status === "dispatched"`. */
  readonly decision?: SchedulerDecisionRecord;
  /** Populated only when `status === "gated"`. */
  readonly gateBlockers: readonly string[];
}

// ---------------------------------------------------------------------------
// Scheduler input / configuration
// ---------------------------------------------------------------------------

export interface AgentOrchestrationSchedulerInput {
  /**
   * The orchestration plan to gate on and dispatch from.
   * Created via `createAgentOrchestrationPlan` (composed, not duplicated).
   */
  readonly plan: AgentOrchestrationPlan;

  /**
   * Optional interaction trace used to build the orchestration receipt.
   * When omitted the scheduler derives a minimal trace from the plan itself
   * via `createAgentOrchestrationTrace`.
   */
  readonly trace?: InteractionTrace;

  /**
   * Optional society used to derive a society-session receipt.
   * When present the plan→dispatch→collect→decide cycle also gates on this
   * society's deliberation receipt; dissent member ids are carried into the
   * decision record.
   */
  readonly society?: AgentSociety;

  /**
   * Optional society-session plan.  When omitted but `society` is provided
   * the scheduler creates a minimal plan via `createAgentSocietySessionPlan`.
   */
  readonly societySessionPlan?: AgentSocietySessionPlan;

  /**
   * Optional pre-built society-session trace (for testing / replay).
   * When omitted the society receipt is built from an EMPTY trace, not from
   * the mailbox deliveries in the store.
   */
  readonly societyTrace?: InteractionTrace;

  /**
   * The mailbox store to use for dispatch and collection.
   * Defaults to a fresh `InMemoryAgentMailboxStore` when not provided.
   */
  readonly mailboxStore?: AgentMailboxStore;

  /**
   * The mailbox session to dispatch into. Without it nothing is dispatched or
   * collected, even when a `mailboxStore` is given: the scheduler never opens
   * a session on the caller's behalf. The session must exist in the store.
   */
  readonly mailboxSession?: AgentMailboxSession;

  /**
   * The agent reference used to claim deliveries during the collect phase.
   * Without it (or without `mailboxSession`) the cycle claims and acknowledges nothing.
   */
  readonly claimer?: AgentReference;

  /**
   * Injected clock — must return a deterministic ISO string in tests.
   * Defaults to `() => new Date().toISOString()`.
   */
  readonly clock?: () => string;

  /** Free-form JSON recorded on the orchestration receipt, the society-session plan and receipt, and the decision record. */
  readonly metadata?: JsonObject;
}

// ---------------------------------------------------------------------------
// Scheduler factory
// ---------------------------------------------------------------------------

export interface AgentOrchestrationScheduler {
  /**
   * Run exactly ONE gated cycle:
   *   1. Build the orchestration receipt (compose `createAgentOrchestrationReceipt`).
   *   2. If receipt.status !== "ready" → return `"gated"` (fail-closed, no dispatch).
   *   3. If a society is present, build the society-session receipt.
   *      If that receipt is `"blocked"` → return `"gated"`.
   *   4. Dispatch: for each work item, append a delivery to the mailbox.
   *   5. Collect: claim + acknowledge pending deliveries.
   *   6. Decide: write a `SchedulerDecisionRecord` carrying dissent member ids.
   */
  runCycle(): Promise<SchedulerCycleResult>;
}

/**
 * Create an `AgentOrchestrationScheduler` that composes the existing receipt
 * builders and the durable mailbox without duplicating any logic.
 *
 * Default-OFF: this function is not called by any existing run path.
 */
export function createAgentOrchestrationScheduler(
  input: AgentOrchestrationSchedulerInput
): AgentOrchestrationScheduler {
  return {
    async runCycle(): Promise<SchedulerCycleResult> {
      return runSchedulerCycle(input);
    },
  };
}

// ---------------------------------------------------------------------------
// Core cycle implementation
// ---------------------------------------------------------------------------

async function runSchedulerCycle(
  input: AgentOrchestrationSchedulerInput
): Promise<SchedulerCycleResult> {
  const clock = input.clock ?? (() => new Date().toISOString());
  const now = clock();

  // ------------------------------------------------------------------
  // Step 1: Build the orchestration receipt (compose, not duplicate).
  // ------------------------------------------------------------------
  const trace = input.trace ?? createAgentOrchestrationTrace(input.plan);
  const orchestrationReceipt = createAgentOrchestrationReceipt({
    plan: input.plan,
    trace,
    generatedAt: now,
    ...(input.metadata !== undefined ? { metadata: input.metadata } : {}),
  });

  // ------------------------------------------------------------------
  // Step 2: Fail-closed gate — only proceed when receipt is "ready".
  // ------------------------------------------------------------------
  if (orchestrationReceipt.status !== "ready") {
    return {
      status: "gated",
      orchestrationReceipt,
      gateBlockers: orchestrationReceiptBlockers(orchestrationReceipt),
    };
  }

  // ------------------------------------------------------------------
  // Step 3: Optional society-session receipt gate.
  // ------------------------------------------------------------------
  let societyReceipt: AgentSocietySessionReceipt | undefined;
  let dissentMemberIds: readonly string[] = [];

  if (input.society !== undefined) {
    const societySessionPlan =
      input.societySessionPlan ??
      createAgentSocietySessionPlan({
        society: input.society,
        topicId: `${input.plan.planId}:session`,
        question: `Resolve orchestration plan: ${input.plan.objective}`,
        objective: input.plan.objective,
        createdAt: now,
        ...(input.metadata !== undefined ? { metadata: input.metadata } : {}),
      });

    // dissentMemberIds come from the plan, never from the receipt gate.
    dissentMemberIds = societySessionPlan.dissentMemberIds;

    const societyTrace =
      input.societyTrace ?? emptyTrace(`society-trace-${societySessionPlan.planId}`, now);

    societyReceipt = createAgentSocietySessionReceipt({
      plan: societySessionPlan,
      trace: societyTrace,
      generatedAt: now,
      now,
      ...(input.metadata !== undefined ? { metadata: input.metadata } : {}),
    });

    if (societyReceipt.status === "blocked") {
      return {
        status: "gated",
        orchestrationReceipt,
        societyReceipt,
        gateBlockers: societyReceiptBlockers(societyReceipt),
      };
    }
  }

  // ------------------------------------------------------------------
  // Step 4: Dispatch — append one delivery per work item.
  // ------------------------------------------------------------------
  const store = input.mailboxStore ?? new InMemoryAgentMailboxStore();
  const session = input.mailboxSession;

  // If no session is provided we operate in mailbox-less dispatch mode:
  // we still record all dispatch records but skip the actual store operations.
  const dispatched: SchedulerDispatchRecord[] = [];

  if (session !== undefined) {
    for (const workItem of input.plan.workItems) {
      const dispatchedAt = clock();

      // Build progress events so they're part of the delivery payload.
      const progressEvents = createAgentOrchestrationProgressEvents({
        plan: input.plan,
        workItemId: workItem.id,
        status: "completed",
        timestamp: dispatchedAt,
        metadata: {
          schedulerProtocol: OMEGA_AGENT_ORCHESTRATION_SCHEDULER_PROTOCOL,
          planId: input.plan.planId,
          workItemId: workItem.id,
        },
      });

      const delegationMsg = input.plan.delegationMessages.find(
        (message) =>
          typeof message.metadata?.workItemId === "string" &&
          message.metadata.workItemId === workItem.id
      );

      if (delegationMsg !== undefined) {
        const delivery = await store.appendDelivery({
          sessionId: session.id,
          message: delegationMsg,
          createdAt: dispatchedAt,
          updatedAt: dispatchedAt,
          requiresAck: true,
          evidenceRefs: progressEvents.map((event) => event.id),
          metadata: {
            schedulerProtocol: OMEGA_AGENT_ORCHESTRATION_SCHEDULER_PROTOCOL,
            planId: input.plan.planId,
            workItemId: workItem.id,
          },
        });

        dispatched.push({
          workItemId: workItem.id,
          deliveryId: delivery.id,
          sessionId: session.id,
          dispatchedAt,
          metadata: {
            planId: input.plan.planId,
            traceId: trace.id,
          },
        });
      }
    }
  }

  // If no session was provided and no work items could be dispatched, treat
  // this as a zero-dispatch dispatched cycle (the receipt was ready, the
  // caller simply didn't wire a mailbox session).
  if (dispatched.length === 0 && session === undefined) {
    // Still a valid "dispatched" outcome — receipt was ready; no-op on mailbox.
  }

  // ------------------------------------------------------------------
  // Step 5: Collect — claim + acknowledge pending deliveries.
  // ------------------------------------------------------------------
  const acknowledged: string[] = [];

  if (session !== undefined && input.claimer !== undefined) {
    // Claim all queued deliveries in the session.
    let delivery: AgentMailboxDelivery | undefined;
    const claimNow = clock();
    // eslint-disable-next-line no-constant-condition
    while (true) {
      delivery = await store.claimNextDelivery(
        { sessionId: session.id, status: "queued" },
        input.claimer,
        { now: claimNow }
      );
      if (delivery === undefined) {
        break;
      }
      // Acknowledge the claimed delivery.
      const ackInput: CreateAgentMailboxAcknowledgementInput = {
        status: "handled",
        by: input.claimer,
        at: clock(),
        summary: `Scheduler cycle acknowledged delivery ${delivery.id}`,
        evidenceRefs: [orchestrationReceipt.receiptId],
        artifactRefs: [],
        metadata: {
          schedulerProtocol: OMEGA_AGENT_ORCHESTRATION_SCHEDULER_PROTOCOL,
          planId: input.plan.planId,
        },
      };
      const acked = await store.acknowledgeDelivery(delivery.id, ackInput);
      acknowledged.push(acked.id);
    }
  }

  // ------------------------------------------------------------------
  // Step 6: Decide — build and return the decision record.
  // ------------------------------------------------------------------
  const decidedAt = clock();
  const decision: SchedulerDecisionRecord = cleanObject({
    protocol: OMEGA_AGENT_ORCHESTRATION_SCHEDULER_PROTOCOL,
    decisionId: `sched-decision-${input.plan.planId}-${decidedAt.replace(/[^0-9T]/g, "")}`,
    planId: input.plan.planId,
    orchestrationReceiptId: orchestrationReceipt.receiptId,
    ...(societyReceipt !== undefined ? { societyReceiptId: societyReceipt.receiptId } : {}),
    receiptStatus: orchestrationReceipt.status,
    // dissent is carried first-class — never silently dropped.
    dissentMemberIds: [...dissentMemberIds],
    dispatched,
    acknowledged,
    decidedAt,
    ...(societyReceipt !== undefined
      ? { rationale: `Society session ${societyReceipt.receiptId} status: ${societyReceipt.status}` }
      : {}),
    ...(input.metadata !== undefined ? { metadata: input.metadata } : {}),
  }) as SchedulerDecisionRecord;

  return {
    status: "dispatched",
    orchestrationReceipt,
    ...(societyReceipt !== undefined ? { societyReceipt } : {}),
    decision,
    gateBlockers: [],
  };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function orchestrationReceiptBlockers(receipt: AgentOrchestrationReceipt): string[] {
  return [
    ...receipt.issues
      .filter((issue) => issue.severity === "blocker")
      .map((issue) => `${issue.code}${issue.workItemId !== undefined ? `:${issue.workItemId}` : ""}`),
    ...receipt.gates
      .filter((gate) => gate.status === "blocked")
      .map((gate) => `gate:${gate.phase}`),
    ...receipt.nextActions,
  ].filter((value, index, array) => array.indexOf(value) === index);
}

function societyReceiptBlockers(receipt: AgentSocietySessionReceipt): string[] {
  return [
    ...receipt.issues
      .filter((issue) => issue.severity === "blocker")
      .map((issue) => issue.code),
    ...receipt.gates
      .filter((gate) => gate.status === "blocked")
      .map((gate) => `gate:${gate.phase}`),
    ...receipt.nextActions,
  ].filter((value, index, array) => array.indexOf(value) === index);
}

/** Minimal empty trace for cases where no event data is available. */
function emptyTrace(id: string, now: string): InteractionTrace {
  return {
    id,
    endpoints: [],
    events: [],
    startedAt: now,
  };
}

function cleanObject<T>(value: T): T {
  return JSON.parse(JSON.stringify(value ?? {})) as T;
}
