/**
 * Persisting a memory promotion queue (`omega-memory-promotion-queue-state/v1`).
 *
 * A queue keeps its candidates and its hash-chained review receipts in the process. `exportState()` reads
 * them out with the id counter, and `createMemoryPromotionQueue({ state })` starts a queue from them, so
 * pending proposals and the review chain outlive a restart and new ids continue after the last one instead
 * of reusing `mpq_0001`. A restore re-verifies the chain and refuses state whose chain was edited.
 */

import { hashCanonical } from "./event-log/index.js";
import { writeFileAtomically } from "./memory-file-lock.js";
import { PinnedStoreFile } from "./pinned-store-file.js";
import { verifyMemoryReviewChain, type MemoryReviewReceipt } from "./memory-review-authority.js";
import {
  MemoryPromotionStateError,
  memoryPromotionFingerprint,
  OMEGA_MEMORY_PROMOTION_PROTOCOL,
  type MemoryPromotionCandidate,
  type MemoryPromotionQueue
} from "./memory-promotion-queue.js";

/** Protocol discriminator for serialized promotion queue state. */
export const OMEGA_MEMORY_PROMOTION_QUEUE_STATE_PROTOCOL = "omega-memory-promotion-queue-state/v1" as const;

/** Everything a promotion queue holds, as JSON. */
export interface MemoryPromotionQueueState {
  readonly protocol: typeof OMEGA_MEMORY_PROMOTION_QUEUE_STATE_PROTOCOL;
  readonly candidates: readonly MemoryPromotionCandidate[];
  readonly receipts: readonly MemoryReviewReceipt[];
  /** The default id counter's last value; the next default id is one more. */
  readonly idCounter: number;
}

/** Validate exported state before a queue adopts it. Throws `MemoryPromotionStateError`. */
export function assertMemoryPromotionQueueState(state: unknown): asserts state is MemoryPromotionQueueState {
  const candidate = state as Partial<MemoryPromotionQueueState> | null;
  if (candidate === null || typeof candidate !== "object" || candidate.protocol !== OMEGA_MEMORY_PROMOTION_QUEUE_STATE_PROTOCOL) {
    throw new MemoryPromotionStateError(
      `Promotion queue state must have protocol ${OMEGA_MEMORY_PROMOTION_QUEUE_STATE_PROTOCOL}.`
    );
  }
  if (!Array.isArray(candidate.candidates) || !Array.isArray(candidate.receipts)) {
    throw new MemoryPromotionStateError("Promotion queue state needs candidates and receipts arrays.");
  }
  if (typeof candidate.idCounter !== "number" || !Number.isInteger(candidate.idCounter) || candidate.idCounter < 0) {
    throw new MemoryPromotionStateError("Promotion queue state needs a non-negative integer idCounter.");
  }
  const ids = new Set<string>();
  const fingerprints = new Set<string>();
  for (const item of candidate.candidates) {
    if (item?.protocol !== OMEGA_MEMORY_PROMOTION_PROTOCOL || typeof item.id !== "string" || typeof item.fingerprint !== "string") {
      throw new MemoryPromotionStateError("Promotion queue state holds a candidate that is not a promotion candidate.");
    }
    if (ids.has(item.id)) {
      throw new MemoryPromotionStateError(`Promotion queue state holds candidate ${item.id} twice.`);
    }
    ids.add(item.id);
    if (typeof item.content !== "string" || item.content.trim().length === 0 ||
      memoryPromotionFingerprint(item.content) !== item.fingerprint || fingerprints.has(item.fingerprint)) {
      throw new MemoryPromotionStateError(`Candidate ${item.id} has invalid or duplicate content fingerprint.`);
    }
    fingerprints.add(item.fingerprint);
  }
  const chain = verifyMemoryReviewChain(candidate.receipts);
  if (!chain.ok) {
    throw new MemoryPromotionStateError(
      `Promotion queue state's review chain does not verify (${chain.reason ?? "broken"} at receipt ${chain.brokenReceiptId ?? chain.brokenAtSeq}); refusing to adopt edited history.`
    );
  }
  const expected = replayReviewHistory(candidate.candidates, candidate.receipts);
  for (const item of candidate.candidates) {
    const decided = expected.get(item.id) ?? { status: "pending" };
    for (const field of ["status", "decidedBy", "decidedAt", "decisionReceiptId", "approvedContent"] as const) {
      if (hashCanonical(ownField(item, field) ?? null) !== hashCanonical(ownField(decided, field) ?? null)) {
        throw new MemoryPromotionStateError(`Candidate ${item.id} ${field} does not match its review history.`);
      }
    }
  }
}

const STATUS_FOR_VERDICT = {
  approve: "approved",
  reject: "rejected",
  request_changes: "changes_requested",
  withdraw: "withdrawn",
  reopen: "pending"
} as const;

type DecisionFields = {
  -readonly [Key in "status" | "decidedBy" | "decidedAt" | "decisionReceiptId" | "approvedContent"]: MemoryPromotionCandidate[Key];
};

/**
 * Replay the (already verified) receipts in chain order, the way `decide` applied them, and return what each
 * candidate's decision fields must be. Every receipt must name a candidate of the state, be a legal step from
 * that candidate's previous status, and carry the candidate's fingerprint, scope and proposer; an approval
 * that pins the approved text, tags and kind must match those too. Anything else throws, because a state
 * whose candidates disagree with the reviewed history would let unreviewed text reach institutional memory.
 */
function replayReviewHistory(
  candidates: readonly MemoryPromotionCandidate[],
  receipts: readonly MemoryReviewReceipt[]
): Map<string, Partial<DecisionFields>> {
  const byId = new Map(candidates.map((item) => [item.id, item]));
  const history = new Map<string, Partial<DecisionFields>>();
  const seenReceiptIds = new Set<string>();
  for (const receipt of [...receipts].sort((left, right) => left.seq - right.seq)) {
    const item = byId.get(receipt.subjectId);
    const previous = history.get(receipt.subjectId) ?? { status: "pending" };
    const terminal = ownField(previous, "status") === "approved" || ownField(previous, "status") === "rejected" || ownField(previous, "status") === "withdrawn";
    const detail = receipt.detail ?? {};
    const proposedBy = detail.proposedBy as { kind?: unknown; id?: unknown } | undefined;
    if (
      item === undefined ||
      seenReceiptIds.has(receipt.id) ||
      receipt.action !== "memory.promotion.decide" ||
      !Object.hasOwn(STATUS_FOR_VERDICT, receipt.verdict) ||
      receipt.decidedBy?.kind !== "human" ||
      typeof receipt.decidedBy.id !== "string" ||
      receipt.decidedBy.id.trim().length === 0 ||
      (receipt.verdict === "reopen" ? !terminal : terminal) ||
      detail.fingerprint !== item.fingerprint ||
      detail.proposedScope !== item.proposedScope ||
      proposedBy?.kind !== item.proposedBy.kind ||
      proposedBy.id !== item.proposedBy.id
    ) {
      throw new MemoryPromotionStateError(`Receipt ${receipt.id} does not bind a valid decision to its candidate.`);
    }
    seenReceiptIds.add(receipt.id);
    const next: Partial<DecisionFields> = {
      ...previous,
      status: STATUS_FOR_VERDICT[receipt.verdict as keyof typeof STATUS_FOR_VERDICT],
      ...(receipt.verdict === "reopen"
        ? {}
        : { decidedBy: receipt.decidedBy, decidedAt: receipt.decidedAt, decisionReceiptId: receipt.id })
    };
    if (receipt.verdict === "approve") {
      const content = detail.editedContent ?? item.content;
      if (typeof content !== "string") {
        throw new MemoryPromotionStateError(`Receipt ${receipt.id} has invalid approved content.`);
      }
      next.approvedContent = content.trim();
      assertApprovalBinding(receipt, item, next.approvedContent);
    }
    history.set(item.id, next);
  }
  return history;
}

/** An approval receipt written by this version pins the exact text, tags and kind; older ones pin none. */
function assertApprovalBinding(receipt: MemoryReviewReceipt, item: MemoryPromotionCandidate, approvedContent: string): void {
  const detail = receipt.detail ?? {};
  const mismatch =
    (detail.approvedContentHash !== undefined && detail.approvedContentHash !== hashCanonical(approvedContent)) ||
    (detail.proposedTags !== undefined && hashCanonical(detail.proposedTags) !== hashCanonical(item.proposedTags)) ||
    (detail.proposedKind !== undefined && detail.proposedKind !== (item.proposedKind ?? null));
  if (mismatch) {
    throw new MemoryPromotionStateError(
      `Candidate ${item.id} differs from what receipt ${receipt.id} approved (text, tags or kind); refusing to adopt it.`
    );
  }
}

/** Write a queue's state to a JSON file, atomically and synced. */
export async function saveMemoryPromotionQueueState(filePath: string, queue: MemoryPromotionQueue): Promise<void> {
  const file = new PinnedStoreFile(filePath);
  await writeFileAtomically(file.path, `${JSON.stringify(queue.exportState(), null, 2)}\n`, file.directory.writeOptions());
}

/** Read state saved by `saveMemoryPromotionQueueState`. `undefined` when the file does not exist yet. */
export async function loadMemoryPromotionQueueState(filePath: string): Promise<MemoryPromotionQueueState | undefined> {
  let text: string;
  try {
    text = await new PinnedStoreFile(filePath).readText();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new MemoryPromotionStateError(`Promotion queue state in ${filePath} is not JSON${jsonFaultPlace(text)}`);
  }
  assertMemoryPromotionQueueState(parsed);
  return parsed;
}

// The own-property read (P-POLL B2). At the end so that no line above it moves (the docs cite these files by line number).
import { ownField } from "./internal/own-fields.js";
import { jsonFaultPlace } from "./json-fault.js";
