/**
 * 5A - The OS-level `SocietyEvent` schema (`omega-society-event/v0`) every society
 * subsystem emits, plus its validated builder. Events are exhaustively validated
 * with typed error codes and, once recorded in a ledger, carry a monotonic sequence.
 *
 * @module harness-os/society/events
 */

import { createAgentProcessRef, type AgentProcessRef, type AgentProcessRefInput } from "../../harness-os-contracts.js";
import { createId, nowIso as defaultNowIso } from "../../id.js";
import type { JsonObject } from "../../types.js";
import { OMEGA_SOCIETY_EVENT_PROTOCOL, SOCIETY_SCHEDULER_SCHEMA_VERSION } from "./constants.js";
import { SocietySchedulerError } from "./errors.js";
import { cleanObject, normalizeRefList, optionalText, requireText, uniqueStrings } from "./helpers.js";
import {
  createCommitmentReceipt,
  createHandoffReceipt,
  type CommitmentReceipt,
  type CommitmentReceiptInput,
  type HandoffReceipt,
  type HandoffReceiptInput,
} from "./receipts.js";

/** The six OS-level society event kinds. This set is frozen; additive detail rides on payload/schemaVersion. */
export type SocietyEventKind =
  | "message" // agent-to-agent communication (projection of a mesh message)
  | "commitment" // an agent commits to (or fulfils) a work item with expected evidence
  | "handoff" // work + state transferred from one process to another
  | "dissent" // recorded contradiction, dropped work, or commitment breach
  | "integration" // synthesis of multiple contributions into a deliverable
  | "schedule"; // a scheduler roster/assignment lifecycle mutation

/** Discriminator on `schedule`-kind events. Only actions the scheduler actually emits are listed. */
export type SocietyScheduleAction =
  | "spawn"
  | "admit"
  | "assign"
  | "accept"
  | "start"
  | "complete"
  | "scale_down"
  | "set_capacity"
  | "pause"
  | "resume";

const SOCIETY_EVENT_KINDS: readonly SocietyEventKind[] = [
  "message",
  "commitment",
  "handoff",
  "dissent",
  "integration",
  "schedule",
];

/** Input to {@link createSocietyEvent}. Optional fields are attached only when present. */
export interface SocietyEventInput {
  readonly protocol?: typeof OMEGA_SOCIETY_EVENT_PROTOCOL;
  readonly schemaVersion?: typeof SOCIETY_SCHEDULER_SCHEMA_VERSION;
  readonly id?: string;
  /** Monotonic ledger position. Set by the scheduler when the event is recorded; absent for standalone events. */
  readonly seq?: number;
  readonly kind: SocietyEventKind;
  readonly societyId: string;
  readonly sender: AgentProcessRefInput;
  readonly recipients?: readonly AgentProcessRefInput[];
  readonly summary: string;
  readonly scheduleAction?: SocietyScheduleAction;
  readonly commitment?: CommitmentReceiptInput;
  readonly handoff?: HandoffReceiptInput;
  readonly groundTruthReceiptRefs?: readonly string[];
  readonly payload?: JsonObject;
  readonly causedByEventId?: string;
  readonly at?: string;
  readonly metadata?: JsonObject;
}

/** A validated OS-level society event. Immutable; a ledger-recorded event additionally carries `seq`. */
export interface SocietyEvent
  extends Required<
    Pick<SocietyEventInput, "protocol" | "schemaVersion" | "id" | "kind" | "societyId" | "summary" | "at">
  > {
  readonly seq?: number;
  readonly sender: AgentProcessRef;
  readonly recipients?: readonly AgentProcessRef[];
  readonly scheduleAction?: SocietyScheduleAction;
  readonly commitment?: CommitmentReceipt;
  readonly handoff?: HandoffReceipt;
  readonly groundTruthReceiptRefs?: readonly string[];
  readonly payload?: JsonObject;
  readonly causedByEventId?: string;
  readonly metadata?: JsonObject;
}

/**
 * Build a validated society event.
 *
 * @throws {SocietySchedulerError} `INVALID_EVENT_KIND` when `kind` is not one of the six frozen kinds.
 * @throws {SocietySchedulerError} `MISSING_FIELD` when `societyId`, `summary`, or `sender.id` is blank.
 * @throws {SocietySchedulerError} `INVALID_ARGUMENT` when `seq` is provided but not a non-negative integer.
 */
export function createSocietyEvent(input: SocietyEventInput): SocietyEvent {
  if (!SOCIETY_EVENT_KINDS.includes(input.kind)) {
    throw new SocietySchedulerError(
      "INVALID_EVENT_KIND",
      `SocietyEvent kind must be one of: ${SOCIETY_EVENT_KINDS.join(", ")}.`,
      { kind: String(input.kind) },
    );
  }
  requireText(input.societyId, "societyId");
  requireText(input.summary, "summary");
  if (input.sender === undefined || optionalText(input.sender.id) === undefined) {
    throw new SocietySchedulerError("MISSING_FIELD", "SocietyEvent sender.id is required.", { field: "sender.id" });
  }
  if (input.seq !== undefined && (!Number.isInteger(input.seq) || input.seq < 0)) {
    throw new SocietySchedulerError("INVALID_ARGUMENT", "SocietyEvent seq must be a non-negative integer.", {
      seq: input.seq,
    });
  }
  const recipients = normalizeRefList(input.recipients);
  return cleanObject({
    protocol: input.protocol ?? OMEGA_SOCIETY_EVENT_PROTOCOL,
    schemaVersion: input.schemaVersion ?? SOCIETY_SCHEDULER_SCHEMA_VERSION,
    id: optionalText(input.id) ?? createId("sev"),
    seq: input.seq,
    kind: input.kind,
    societyId: input.societyId.trim(),
    sender: createAgentProcessRef(input.sender),
    ...(recipients !== undefined ? { recipients } : {}),
    summary: input.summary.trim(),
    scheduleAction: input.scheduleAction,
    ...(input.commitment !== undefined ? { commitment: createCommitmentReceipt(input.commitment) } : {}),
    ...(input.handoff !== undefined ? { handoff: createHandoffReceipt(input.handoff) } : {}),
    groundTruthReceiptRefs: uniqueStrings(input.groundTruthReceiptRefs),
    payload: input.payload,
    causedByEventId: optionalText(input.causedByEventId),
    at: optionalText(input.at) ?? defaultNowIso(),
    metadata: input.metadata,
  }) as SocietyEvent;
}
