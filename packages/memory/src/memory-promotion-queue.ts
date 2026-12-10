/**
 * Promotion as a product — the human review queue that turns accumulated memory into INSTITUTIONAL
 * knowledge (`omega-memory-promotion/v1`).
 *
 * The thesis this serves: models are rented and reset; the experience, evidence and judgment a
 * company accumulates are owned and survive model turnover. But raw accumulation is not an asset —
 * an unreviewed store is a pile of an agent's guesses at the same rank as a policy a person actually
 * set. What makes memory an ASSET is that somebody stood behind it.
 *
 * So this module is a queue, not an algorithm:
 *
 *   - Anything may PROPOSE: an agent, a distiller, a person. Proposals are deduplicated by content
 *     fingerprint, so the same lesson observed thirty times is ONE candidate with `occurrences: 30`
 *     rather than thirty rows — the review load stays proportional to distinct knowledge.
 *   - Only a PERSON may APPROVE ({@link assertHumanReviewAuthority}). There is no confidence
 *     threshold, no auto-approve flag, no trusted-agent path. A vendor paid for engagement wants
 *     accumulation; a vendor selling the customer's OWNERSHIP of the result wants a gate that
 *     refuses its own writes.
 *   - Approval mints a record whose metadata NAMES THE APPROVER and cites the hash-chained decision,
 *     so every later recall of institutional knowledge can answer "who signed off on this".
 *
 * ## Fail-closed rules, stated once
 *
 *  1. A non-human decision is refused (`MemoryReviewAuthorityError`), approve or reject alike.
 *  2. A decided candidate cannot be silently re-decided; reopening is an explicit, receipted act.
 *  3. Promoting into a tenant scope without that tenant's id is refused — an `org`-scoped record
 *     with no `orgId` is unrecallable by the fail-closed tenant gate, i.e. silent data loss wearing
 *     the costume of success.
 *  4. The decision log is hash-chained; `verify()` reports the first break.
 */

import {
  appendMemoryReviewReceipt,
  assertHumanReviewAuthority,
  reviewerToJson,
  verifyMemoryReviewChain,
  type MemoryReviewChainVerification,
  type MemoryReviewReceipt,
  type MemoryReviewer
} from "./memory-review-authority.js";
import { hashCanonical } from "./event-log/index.js";
import { assertApprovalMatchesReceipt } from "./memory-promotion-write-check.js";
import type { MemoryStore } from "./stores/memory.js";
import type { JsonObject, MemoryKind, MemoryRecord, MemoryScope } from "./types.js";
import {
  assertMemoryPromotionQueueState,
  OMEGA_MEMORY_PROMOTION_QUEUE_STATE_PROTOCOL,
  type MemoryPromotionQueueState
} from "./memory-promotion-queue-state.js";
import { findInstitutionalRecord, institutionalRecordStamp, institutionalRecordTenancy, institutionalTenancy, institutionalTenantId } from "./memory-promotion-tenancy.js";
/** Version identifier stamped on institutional-memory promotion candidates. */
export const OMEGA_MEMORY_PROMOTION_PROTOCOL = "omega-memory-promotion/v1" as const;

/** Default importance of approved institutional knowledge: above anything a machine may write. */
export const INSTITUTIONAL_IMPORTANCE = 0.95;

/** Lifecycle states of a promotion candidate; a repeated proposal does not reopen a decision. */
export type MemoryPromotionStatus = "pending" | "approved" | "rejected" | "changes_requested" | "withdrawn";
/** Human decision actions, including reopening a previously finalized candidate. */
export type MemoryPromotionVerdict = "approve" | "reject" | "request_changes" | "withdraw" | "reopen";

/** Who proposed. Unlike a decision, ANY actor kind may appear here. */
export interface MemoryPromotionProposer {
  readonly kind: "human" | "agent" | "system";
  readonly id: string;
}

/**
 * Input to `MemoryPromotionQueue.propose`: knowledge proposed for institutional memory. Proposing content that
 * matches an existing candidate (ignoring case and whitespace) adds to that candidate instead of creating a new
 * one.
 */
export interface MemoryPromotionCandidateInput {
  /** The knowledge, in the words it should be remembered in. Must be non-blank. */
  readonly content: string;
  /** Who proposed it: a `human`, `agent` or `system`, with an id. Any kind may propose; only a human may decide. */
  readonly proposedBy: MemoryPromotionProposer;
  /**
   * Records the knowledge was distilled from, for the reviewer to inspect. A repeated proposal adds its ids to
   * the existing candidate.
   */
  readonly sourceRecordIds?: readonly string[];
  /**
   * Scope the knowledge should live in once approved.
   *
   * @default "org"
   */
  readonly proposedScope?: MemoryScope;
  /** Memory kind for the record written on approval. When omitted, the record has no kind. */
  readonly proposedKind?: MemoryKind;
  /** Tags for the record written on approval. The tag `institutional` is always added. */
  readonly proposedTags?: readonly string[];
  /** Free-form JSON evidence for the reviewer, such as counts, examples or links. */
  readonly evidence?: JsonObject;
}

/** A deduplicated proposal with occurrence counts, proposed record attributes, and any human decision. */
export interface MemoryPromotionCandidate {
  readonly id: string;
  readonly protocol: typeof OMEGA_MEMORY_PROMOTION_PROTOCOL;
  readonly content: string;
  readonly fingerprint: string;
  readonly proposedBy: MemoryPromotionProposer;
  readonly proposedAt: string;
  readonly lastSeenAt: string;
  /** How many times this exact knowledge was proposed. Evidence of weight, never of authority. */
  readonly occurrences: number;
  readonly sourceRecordIds: readonly string[];
  readonly proposedScope: MemoryScope;
  readonly proposedKind?: MemoryKind;
  readonly proposedTags: readonly string[];
  readonly evidence?: JsonObject;
  readonly status: MemoryPromotionStatus;
  readonly decidedBy?: MemoryReviewer;
  readonly decidedAt?: string;
  readonly decisionReceiptId?: string;
  /** Content the reviewer edited to before approving, when they did. */
  readonly approvedContent?: string;
}

/**
 * Input to `MemoryPromotionQueue.decide`: one human verdict on one candidate, recorded as a hash-chained
 * receipt.
 */
export interface MemoryPromotionDecisionInput {
  /** Id of the candidate to decide. An unknown id throws. */
  readonly candidateId: string;
  /**
   * `approve`, `reject`, `request_changes` or `withdraw`. A candidate that is already approved, rejected or
   * withdrawn must first be reopened with `reopen`, which is allowed only on such a candidate.
   */
  readonly verdict: MemoryPromotionVerdict;
  /**
   * Who decided. Its `kind` must be `human` and its `id` non-blank, or the call throws before anything changes.
   * It must equal the bound `authenticatedCaller`.
   */
  readonly reviewer: MemoryReviewer;
  /**
   * The identity the host authenticated for this call. REQUIRED in practice: `reviewer.id` must equal it, and a call
   * that binds none (or a different one) throws `MemoryReviewUnauthenticatedError` (`memory_review_unauthenticated`)
   * before anything changes. There is no opt-out.
   */
  readonly authenticatedCaller?: { readonly id: string };
  /** A free-text note recorded on the receipt. */
  readonly note?: string;
  /** The reviewer's edit. Approval stores this instead of the proposed content. */
  readonly editedContent?: string;
}

/** The updated promotion candidate and the review receipt recording its decision. */
export interface MemoryPromotionDecisionResult {
  readonly candidate: MemoryPromotionCandidate;
  readonly receipt: MemoryReviewReceipt;
}

/** Signals an invalid promotion transition, proposal, restored state, or approval binding. */
export class MemoryPromotionStateError extends Error {
  readonly code = "memory_promotion_invalid_state" as const;
  constructor(message: string) {
    super(message);
    this.name = "MemoryPromotionStateError";
  }
}

/** Signals that the destination scope lacks the tenant identity required for an institutional write. */
export class MemoryPromotionTenancyError extends Error {
  readonly code = "memory_promotion_tenant_missing" as const;
  constructor(scope: MemoryScope) {
    super(
      `Promoting into "${scope}" scope requires that tenant's id; refusing to write a record the ` +
        "fail-closed tenant gate could never recall. That would be silent data loss reported as success."
    );
    this.name = "MemoryPromotionTenancyError";
  }
}

/** Options for `createMemoryPromotionQueue`. */
export interface MemoryPromotionQueueOptions {
  /** Clock for proposal and decision timestamps (ISO-8601). Defaults to `new Date().toISOString()`. */
  readonly now?: () => string;
  /** Id factory for new candidates. Defaults to a per-queue counter: `mpq_0001`, `mpq_0002`, … */
  readonly idFactory?: () => string;
  /**
   * State from an earlier queue's `exportState()`: its candidates, review chain and id counter. The chain
   * is re-verified and each candidate must match it; state that fails those checks throws `MemoryPromotionStateError`. Ids continue.
   */
  readonly state?: MemoryPromotionQueueState;
}

/** Optional status and proposer-kind constraints for listing promotion candidates. */
export interface MemoryPromotionQueueFilter {
  /**
   * Keep only candidates with this status: `pending`, `approved`, `rejected`, `changes_requested` or
   * `withdrawn`.
   */
  readonly status?: MemoryPromotionStatus;
  /** Keep only candidates proposed by this kind of actor: `human`, `agent` or `system`. */
  readonly proposedByKind?: MemoryPromotionProposer["kind"];
}

/** The queue. In-memory; `exportState()` and the `state` option carry it across a restart. */
export interface MemoryPromotionQueue {
  propose(input: MemoryPromotionCandidateInput): MemoryPromotionCandidate;
  list(filter?: MemoryPromotionQueueFilter): readonly MemoryPromotionCandidate[];
  get(candidateId: string): MemoryPromotionCandidate | undefined;
  decide(input: MemoryPromotionDecisionInput): MemoryPromotionDecisionResult;
  receipts(): readonly MemoryReviewReceipt[];
  verify(): MemoryReviewChainVerification;
  /** Everything the queue holds, as JSON, for `createMemoryPromotionQueue({ state })`. */
  exportState(): MemoryPromotionQueueState;
}

/** Stable content fingerprint: case- and whitespace-insensitive, so trivial rewordings collapse. */
export function memoryPromotionFingerprint(content: string): string {
  return hashCanonical(content.trim().toLowerCase().replace(/\s+/gu, " ")).slice(0, 32);
}

/**
 * Creates an in-memory, content-deduplicating proposal queue with human-only decisions and review receipts.
 * Restored state is checked before use; persistence is left to the caller via exportState().
 */
export function createMemoryPromotionQueue(options: MemoryPromotionQueueOptions = {}): MemoryPromotionQueue {
  const now = options.now ?? (() => new Date().toISOString());
  if (options.state !== undefined) assertMemoryPromotionQueueState(options.state);
  let counter = Math.max(
    options.state?.idCounter ?? 0,
    ...(options.state?.candidates ?? []).map((item) => Number(/^mpq_(\d+)$/u.exec(item.id)?.[1] ?? 0))
  );
  const idFactory = options.idFactory ?? (() => `mpq_${(counter += 1).toString().padStart(4, "0")}`);
  const byId = new Map<string, MemoryPromotionCandidate>((options.state?.candidates ?? []).map((item) => [item.id, item]));
  const byFingerprint = new Map<string, string>([...byId.values()].map((item) => [item.fingerprint, item.id]));
  const chain: MemoryReviewReceipt[] = [...(options.state?.receipts ?? [])].sort((left, right) => left.seq - right.seq);

  const propose = (input: MemoryPromotionCandidateInput): MemoryPromotionCandidate => {
    const content = input.content.trim();
    if (content.length === 0) {
      throw new MemoryPromotionStateError("A promotion candidate needs non-empty content.");
    }
    const fingerprint = memoryPromotionFingerprint(content);
    const existingId = byFingerprint.get(fingerprint);
    const existing = existingId !== undefined ? byId.get(existingId) : undefined;
    if (existing !== undefined) {
      // DEDUPE, not append: the same knowledge seen again is weight on ONE row. A decided candidate
      // keeps its decision — re-proposal does not reopen a human's verdict.
      const merged: MemoryPromotionCandidate = {
        ...existing,
        occurrences: existing.occurrences + 1,
        lastSeenAt: now(),
        sourceRecordIds: [...new Set([...existing.sourceRecordIds, ...(input.sourceRecordIds ?? [])])]
      };
      byId.set(merged.id, merged);
      return merged;
    }
    const at = now();
    const candidate: MemoryPromotionCandidate = {
      id: idFactory(),
      protocol: OMEGA_MEMORY_PROMOTION_PROTOCOL,
      content,
      fingerprint,
      proposedBy: input.proposedBy,
      proposedAt: at,
      lastSeenAt: at,
      occurrences: 1,
      sourceRecordIds: [...(input.sourceRecordIds ?? [])],
      proposedScope: input.proposedScope ?? "org",
      ...(input.proposedKind !== undefined ? { proposedKind: input.proposedKind } : {}),
      proposedTags: [...(input.proposedTags ?? [])],
      ...(input.evidence !== undefined ? { evidence: input.evidence } : {}),
      status: "pending"
    };
    byId.set(candidate.id, candidate);
    byFingerprint.set(fingerprint, candidate.id);
    return candidate;
  };

  const decide = (input: MemoryPromotionDecisionInput): MemoryPromotionDecisionResult => {
    const candidate = byId.get(input.candidateId);
    if (candidate === undefined) {
      throw new MemoryPromotionStateError(`No promotion candidate ${input.candidateId}.`);
    }
    // THE GATE. Before any state changes, before any receipt is minted.
    const reviewer = assertHumanReviewAuthority(`Deciding promotion candidate ${candidate.id}`, input.reviewer, {
      ...(Object.hasOwn(input, "authenticatedCaller") ? { authenticatedCaller: input.authenticatedCaller! } : {})
    });
    if (input.verdict === "approve" && input.editedContent !== undefined && input.editedContent.trim().length === 0) {
      throw new MemoryPromotionStateError(`Candidate ${candidate.id}: an edited approval needs non-empty text.`);
    }
    const terminal = candidate.status === "approved" || candidate.status === "rejected" || candidate.status === "withdrawn";
    if (terminal && input.verdict !== "reopen") {
      throw new MemoryPromotionStateError(
        `Candidate ${candidate.id} is already "${candidate.status}"; reopen it explicitly before deciding again.`
      );
    }
    if (input.verdict === "reopen" && !terminal) {
      throw new MemoryPromotionStateError(`Candidate ${candidate.id} is "${candidate.status}" and is not closed.`);
    }
    const at = now();
    const status = statusForVerdict(input.verdict);
    const receipt = appendMemoryReviewReceipt(chain, {
      id: `${candidate.id}#${chain.length}`,
      subjectId: candidate.id,
      action: "memory.promotion.decide",
      verdict: input.verdict,
      decidedBy: reviewer,
      decidedAt: at,
      ...(input.note !== undefined ? { note: input.note } : {}),
      detail: {
        fingerprint: candidate.fingerprint,
        occurrences: candidate.occurrences,
        proposedScope: candidate.proposedScope,
        proposedBy: { kind: candidate.proposedBy.kind, id: candidate.proposedBy.id },
        ...(input.editedContent !== undefined ? { editedContent: input.editedContent } : {}), ...approvalBinding(candidate, input)
      } as JsonObject
    });
    chain.push(receipt);
    const approvedContent = input.verdict === "approve" ? (input.editedContent ?? candidate.content).trim() : undefined;
    const decided: MemoryPromotionCandidate = {
      ...candidate,
      status,
      ...(input.verdict === "reopen"
        ? {}
        : { decidedBy: reviewer, decidedAt: at, decisionReceiptId: receipt.id }),
      ...(approvedContent !== undefined ? { approvedContent } : {})
    };
    byId.set(decided.id, decided);
    return { candidate: decided, receipt };
  };

  return {
    propose,
    decide,
    get: (candidateId) => byId.get(candidateId),
    list: (filter = {}) =>
      [...byId.values()]
        .filter((candidate) => ownField(filter, "status") === undefined || candidate.status === ownField(filter, "status"))
        .filter((candidate) => filter.proposedByKind === undefined || candidate.proposedBy.kind === filter.proposedByKind)
        .sort((left, right) => right.occurrences - left.occurrences || left.id.localeCompare(right.id)),
    receipts: () => [...chain],
    verify: () => verifyMemoryReviewChain(chain),
    exportState: () => ({
      protocol: OMEGA_MEMORY_PROMOTION_QUEUE_STATE_PROTOCOL,
      candidates: [...byId.values()],
      receipts: [...chain],
      idCounter: counter
    })
  };
}

function statusForVerdict(verdict: MemoryPromotionVerdict): MemoryPromotionStatus {
  switch (verdict) {
    case "approve":
      return "approved";
    case "reject":
      return "rejected";
    case "request_changes":
      return "changes_requested";
    case "withdraw":
      return "withdrawn";
    case "reopen":
      return "pending";
  }
}

/** The tenant ids the institutional record must carry, matched to its scope. */
export interface InstitutionalMemoryTenancy {
  readonly orgId?: string;
  readonly workspaceId?: string;
  readonly ownerId?: string;
  readonly agentId?: string;
  readonly sessionId?: string;
}

/** Options for `writeInstitutionalMemory`. */
export interface WriteInstitutionalMemoryOptions {
  /**
   * Tenant ids stamped on the written record, exactly as given. The id that matches the candidate's scope is required
   * and must not be blank (`orgId`, `workspaceId`, `ownerId`, `agentId` or `sessionId` for an `org`, `workspace`,
   * `user`, `agent` or `session` candidate); a `global` candidate needs none. A missing id throws `MemoryPromotionTenancyError`.
   * The same approval written again with the same ids returns the record it wrote; other ids get a record of their own.
   *
   * @default {}
   */
  readonly tenancy?: InstitutionalMemoryTenancy;
  /**
   * Importance of the written record (`INSTITUTIONAL_IMPORTANCE`).
   *
   * @default 0.95
   */
  readonly importance?: number;
  /**
   * Tags added to the candidate's proposed tags and `institutional`. Duplicates are removed.
   *
   * @default []
   */
  readonly extraTags?: readonly string[];
  /**
   * The queue that produced the decision. When given, the receipt must be the one in this queue's verified chain
   * and the candidate must still be approved there, so an approval from another queue (or one the queue no longer
   * stands behind) is refused. Without it the approval is checked against its own receipt only, and the receipt hash is unkeyed, so a caller who can build a whole self-consistent decision can forge one: pass the queue wherever the decision object crosses a trust boundary.
   */
  readonly queue?: Pick<MemoryPromotionQueue, "receipts" | "verify" | "get">;
}

/**
 * Write an APPROVED candidate into the store as institutional knowledge.
 *
 * Refuses anything that is not approved, and refuses a tenant scope with no tenant id (rule 3). Written again with the
 * same tenancy, it returns the record it wrote there while that record still holds what was stored and has neither
 * expired nor been quarantined; another tenancy gets its own. `memory-explain.ts` shows its `metadata.institutional`.
 */
export async function writeInstitutionalMemory(
  store: MemoryStore,
  result: MemoryPromotionDecisionResult,
  options: WriteInstitutionalMemoryOptions = {}
): Promise<MemoryRecord> {
  // One write at a time per store: the same approval written twice at once must find its own earlier record.
  const previous = institutionalWrites.get(store) ?? Promise.resolve();
  const run = previous.then(() => writeInstitutionalMemoryOnce(store, result, options));
  institutionalWrites.set(store, run.then(() => undefined, () => undefined));
  return run;
}

const institutionalWrites = new WeakMap<MemoryStore, Promise<void>>();

async function writeInstitutionalMemoryOnce(
  store: MemoryStore,
  result: MemoryPromotionDecisionResult,
  options: WriteInstitutionalMemoryOptions
): Promise<MemoryRecord> {
  const { receipt } = result;
  let candidate = result.candidate;
  if (candidate.status !== "approved" || candidate.decidedBy === undefined) {
    throw new MemoryPromotionStateError(
      `Refusing to write institutional memory for candidate ${candidate.id}: status is "${candidate.status}", not "approved".`
    );
  }
  const approver = candidate.decidedBy;
  assertApprovalMatchesReceipt(result, options.queue);
  // With the queue, write from ITS record of the candidate and ignore whatever the caller's copy says.
  if (options.queue !== undefined) {
    candidate = options.queue.get(candidate.id) ?? candidate;
  }
  const tenancy = institutionalTenancy(options); // its own ids only, frozen, no prototype: a polluted one adds no id
  const scope = candidate.proposedScope;
  const required = requiredTenantId(scope, tenancy);
  if (required === undefined && scope !== "global") {
    throw new MemoryPromotionTenancyError(scope);
  }
  // The same approval written twice in ONE tenancy is one record: find the one this receipt produced there. A record
  // another tenancy wrote never matches, nor one that is not exactly this approval's live record, so neither is handed back.
  const binding = institutionalRecordTenancy(scope, tenancy);
  const earlier = await findInstitutionalRecord(store, binding, receipt, institutionalRecordStamp(candidate, receipt, OMEGA_MEMORY_PROMOTION_PROTOCOL, approver));
  if (earlier !== undefined) {
    return earlier;
  }
  const institutional: JsonObject = {
    protocol: OMEGA_MEMORY_PROMOTION_PROTOCOL,
    candidateId: candidate.id,
    fingerprint: candidate.fingerprint,
    approvedBy: reviewerToJson(candidate.decidedBy ?? approver),
    approvedAt: candidate.decidedAt ?? receipt.decidedAt,
    decisionReceiptId: receipt.id,
    decisionHash: receipt.entryHash,
    occurrences: candidate.occurrences,
    sourceRecordIds: [...candidate.sourceRecordIds],
    proposedBy: { kind: candidate.proposedBy.kind, id: candidate.proposedBy.id }
  };
  return store.put({
    scope,
    content: candidate.approvedContent ?? candidate.content,
    tags: [...new Set([...candidate.proposedTags, "institutional", ...(options.extraTags ?? [])])],
    importance: options.importance ?? INSTITUTIONAL_IMPORTANCE,
    ...(candidate.proposedKind !== undefined ? { kind: candidate.proposedKind } : {}),
    ...(tenancy.orgId !== undefined ? { orgId: tenancy.orgId } : {}),
    ...(tenancy.workspaceId !== undefined ? { workspaceId: tenancy.workspaceId } : {}),
    ...(tenancy.ownerId !== undefined ? { ownerId: tenancy.ownerId } : {}),
    ...(tenancy.agentId !== undefined ? { agentId: tenancy.agentId } : {}),
    ...(tenancy.sessionId !== undefined ? { sessionId: tenancy.sessionId } : {}),
    metadata: { institutional }
  });
}

/** The tenant id a scope needs to be recallable at all, per `matchesScopedIdentity`. A blank id is no id. */
function requiredTenantId(scope: MemoryScope, tenancy: InstitutionalMemoryTenancy): string | undefined {
  switch (scope) {
    case "org":
      return institutionalTenantId(ownField(tenancy, "orgId"));
    case "workspace":
      return institutionalTenantId(ownField(tenancy, "workspaceId"));
    case "user":
      return institutionalTenantId(ownField(tenancy, "ownerId"));
    case "session":
      return institutionalTenantId(ownField(tenancy, "sessionId"));
    case "agent":
      return institutionalTenantId(ownField(tenancy, "agentId"));
    case "global":
      return undefined;
  }
}

/** The review queue rendered for a person. One line per candidate, highest-weight first. */
export function formatMemoryPromotionQueue(candidates: readonly MemoryPromotionCandidate[]): string {
  if (candidates.length === 0) {
    return "promotion queue: (empty)";
  }
  return [
    `promotion queue: ${candidates.length} candidate(s)`,
    ...candidates.map(
      (candidate) =>
        `  [${candidate.status}] ${candidate.id} x${candidate.occurrences} -> ${candidate.proposedScope} ` +
        `(proposed by ${candidate.proposedBy.kind} ${candidate.proposedBy.id})\n      ${candidate.content}` +
        (candidate.decidedBy !== undefined ? `\n      decided by ${candidate.decidedBy.kind} ${candidate.decidedBy.id} at ${candidate.decidedAt}` : "")
    )
  ].join("\n");
}

/**
 * What an approval receipt pins about the record `writeInstitutionalMemory` will write: the exact approved
 * text (the fingerprint ignores case and spacing), the tags and the kind. A restored queue checks them, so
 * exported state edited after the review is refused rather than written. Empty for other verdicts.
 */
function approvalBinding(candidate: MemoryPromotionCandidate, input: MemoryPromotionDecisionInput): JsonObject {
  if (input.verdict !== "approve") return {};
  return {
    approvedContentHash: hashCanonical((input.editedContent ?? candidate.content).trim()),
    proposedTags: [...candidate.proposedTags],
    proposedKind: candidate.proposedKind ?? null
  };
}

// The own-property read (P-POLL B2). At the end so that no line above it moves (the docs cite this file by line number).
import { ownField } from "./internal/own-fields.js";
