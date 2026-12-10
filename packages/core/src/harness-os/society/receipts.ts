/**
 * 5B - Commitment and handoff receipts: first-class typed records of who committed
 * to what (and by when), and of work ownership transferred between processes.
 *
 * @module harness-os/society/receipts
 */

import {
  createAgentProcessRef,
  createArtifactRef,
  type AgentProcessRef,
  type AgentProcessRefInput,
  type ArtifactRef,
  type ArtifactRefInput,
} from "../../harness-os-contracts.js";
import { createId, nowIso as defaultNowIso } from "../../id.js";
import type { JsonObject } from "../../types.js";
import {
  OMEGA_COMMITMENT_RECEIPT_PROTOCOL,
  OMEGA_HANDOFF_RECEIPT_PROTOCOL,
  SOCIETY_SCHEDULER_SCHEMA_VERSION,
} from "./constants.js";
import { SocietySchedulerError } from "./errors.js";
import { cleanObject, optionalText, requireText, uniqueRequiredStrings, uniqueStrings } from "./helpers.js";

/** Input to {@link createCommitmentReceipt}. */
export interface CommitmentReceiptInput {
  readonly protocol?: typeof OMEGA_COMMITMENT_RECEIPT_PROTOCOL;
  readonly schemaVersion?: typeof SOCIETY_SCHEDULER_SCHEMA_VERSION;
  readonly id?: string;
  readonly committer: AgentProcessRefInput;
  readonly workItem: string;
  /** ISO deadline the commitment must be fulfilled by. Used by breach detection. */
  readonly dueBy?: string;
  /** What evidence the committer is expected to produce. At least one non-empty item is required. */
  readonly evidenceExpected: readonly string[];
  readonly beneficiary?: AgentProcessRefInput;
  readonly groundTruthReceiptRefs?: readonly string[];
  readonly createdAt?: string;
  readonly metadata?: JsonObject;
}

/**
 * A first-class record of who committed to what, by when, and what evidence is expected. Immutable; the
 * scheduler tracks fulfilment/breach against it via {@link CommitmentRecord}, so this stays a pure
 * declaration.
 */
export interface CommitmentReceipt
  extends Required<
    Pick<CommitmentReceiptInput, "protocol" | "schemaVersion" | "id" | "workItem" | "createdAt">
  > {
  readonly committer: AgentProcessRef;
  readonly evidenceExpected: readonly string[];
  readonly dueBy?: string;
  readonly beneficiary?: AgentProcessRef;
  readonly groundTruthReceiptRefs?: readonly string[];
  readonly metadata?: JsonObject;
}

/**
 * Build a commitment receipt.
 *
 * @throws {SocietySchedulerError} `MISSING_FIELD` when `workItem` or `committer.id` is blank.
 * @throws {SocietySchedulerError} `INVALID_ARGUMENT` when `evidenceExpected` has no non-empty item.
 */
export function createCommitmentReceipt(input: CommitmentReceiptInput): CommitmentReceipt {
  requireText(input.workItem, "workItem");
  if (input.committer === undefined || optionalText(input.committer.id) === undefined) {
    throw new SocietySchedulerError("MISSING_FIELD", "CommitmentReceipt committer.id is required.", {
      field: "committer.id",
    });
  }
  const evidenceExpected = uniqueRequiredStrings(input.evidenceExpected);
  if (evidenceExpected.length === 0) {
    throw new SocietySchedulerError(
      "INVALID_ARGUMENT",
      "CommitmentReceipt requires at least one expected evidence item.",
      { field: "evidenceExpected" },
    );
  }
  return cleanObject({
    protocol: input.protocol ?? OMEGA_COMMITMENT_RECEIPT_PROTOCOL,
    schemaVersion: input.schemaVersion ?? SOCIETY_SCHEDULER_SCHEMA_VERSION,
    id: optionalText(input.id) ?? createId("commit"),
    committer: createAgentProcessRef(input.committer),
    workItem: input.workItem.trim(),
    dueBy: optionalText(input.dueBy),
    evidenceExpected,
    ...(input.beneficiary !== undefined ? { beneficiary: createAgentProcessRef(input.beneficiary) } : {}),
    groundTruthReceiptRefs: uniqueStrings(input.groundTruthReceiptRefs),
    createdAt: optionalText(input.createdAt) ?? defaultNowIso(),
    metadata: input.metadata,
  }) as CommitmentReceipt;
}

/** Input to {@link createHandoffReceipt}. */
export interface HandoffReceiptInput {
  readonly protocol?: typeof OMEGA_HANDOFF_RECEIPT_PROTOCOL;
  readonly schemaVersion?: typeof SOCIETY_SCHEDULER_SCHEMA_VERSION;
  readonly id?: string;
  readonly from: AgentProcessRefInput;
  readonly to: AgentProcessRefInput;
  readonly workItem: string;
  readonly stateSummary: string;
  readonly artifactRefs?: readonly ArtifactRefInput[];
  readonly groundTruthReceiptRefs?: readonly string[];
  readonly reason?: string;
  readonly createdAt?: string;
  readonly metadata?: JsonObject;
}

/** A first-class record of work ownership transferred from one process to another, with carried state. */
export interface HandoffReceipt
  extends Required<
    Pick<HandoffReceiptInput, "protocol" | "schemaVersion" | "id" | "workItem" | "stateSummary" | "createdAt">
  > {
  readonly from: AgentProcessRef;
  readonly to: AgentProcessRef;
  readonly artifactRefs?: readonly ArtifactRef[];
  readonly groundTruthReceiptRefs?: readonly string[];
  readonly reason?: string;
  readonly metadata?: JsonObject;
}

/**
 * Build a handoff receipt.
 *
 * @throws {SocietySchedulerError} `MISSING_FIELD` when `from.id`, `to.id`, `workItem`, or `stateSummary` is blank.
 */
export function createHandoffReceipt(input: HandoffReceiptInput): HandoffReceipt {
  if (input.from === undefined || optionalText(input.from.id) === undefined) {
    throw new SocietySchedulerError("MISSING_FIELD", "HandoffReceipt from.id is required.", { field: "from.id" });
  }
  if (input.to === undefined || optionalText(input.to.id) === undefined) {
    throw new SocietySchedulerError("MISSING_FIELD", "HandoffReceipt to.id is required.", { field: "to.id" });
  }
  requireText(input.workItem, "workItem");
  requireText(input.stateSummary, "stateSummary");
  const artifactRefs = input.artifactRefs?.map((ref) => createArtifactRef(ref));
  return cleanObject({
    protocol: input.protocol ?? OMEGA_HANDOFF_RECEIPT_PROTOCOL,
    schemaVersion: input.schemaVersion ?? SOCIETY_SCHEDULER_SCHEMA_VERSION,
    id: optionalText(input.id) ?? createId("handoff"),
    from: createAgentProcessRef(input.from),
    to: createAgentProcessRef(input.to),
    workItem: input.workItem.trim(),
    stateSummary: input.stateSummary.trim(),
    ...(artifactRefs !== undefined && artifactRefs.length > 0 ? { artifactRefs } : {}),
    groundTruthReceiptRefs: uniqueStrings(input.groundTruthReceiptRefs),
    reason: optionalText(input.reason),
    createdAt: optionalText(input.createdAt) ?? defaultNowIso(),
    metadata: input.metadata,
  }) as HandoffReceipt;
}
