import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { withFileStoreLock } from "./file-store-lock.js";
import type { JsonObject } from "./types.js";

export const OMEGA_ARCHITECTURE_GRAPH_PROPOSAL_QUEUE_PROTOCOL = "omega-architecture-graph-proposal-queue/v0" as const;
export const OMEGA_ARCHITECTURE_GRAPH_EDIT_PROTOCOL = "omega-architecture-graph-edit/v0" as const;
export const OMEGA_ARCHITECTURE_GRAPH_EDIT_REVIEW_PROTOCOL = "omega-architecture-graph-edit-review/v0" as const;
export const OMEGA_ARCHITECTURE_GRAPH_EDIT_APPLY_RECEIPT_PROTOCOL = "omega-architecture-graph-edit-apply/v0" as const;

export type ArchitectureGraphProposalQueueStatus = "pending" | "approved" | "blocked" | "applied";

export interface ArchitectureGraphProposalQueueSaveInput {
  readonly proposal: unknown;
  readonly source?: string;
  readonly tags?: readonly string[];
  readonly createdAt?: string;
  readonly metadata?: JsonObject;
}

export interface ArchitectureGraphProposalQueueDecisionInput {
  readonly review?: unknown;
  readonly receipt?: unknown;
  readonly source?: string;
  readonly tags?: readonly string[];
  readonly decidedAt?: string;
  readonly metadata?: JsonObject;
}

export interface ArchitectureGraphProposalQueueRecord {
  readonly protocol: typeof OMEGA_ARCHITECTURE_GRAPH_PROPOSAL_QUEUE_PROTOCOL;
  readonly id: string;
  readonly proposalId: string;
  readonly proposalProtocol: typeof OMEGA_ARCHITECTURE_GRAPH_EDIT_PROTOCOL;
  readonly proposalFingerprint: string;
  readonly status: ArchitectureGraphProposalQueueStatus;
  readonly generatedAt: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly agentId: string;
  readonly blueprintId: string;
  readonly sourceOrderId?: string;
  readonly action: string;
  readonly targetKind: string;
  readonly targetId: string;
  readonly label: string;
  readonly summary: string;
  readonly baseFingerprint: string;
  readonly afterFingerprint: string;
  readonly source?: string;
  readonly proposal: JsonObject;
  readonly reviews: readonly JsonObject[];
  readonly receipts: readonly JsonObject[];
  readonly tags: readonly string[];
  readonly fingerprint: string;
  readonly metadata?: JsonObject;
}

export interface ArchitectureGraphProposalQueueRecordFilter {
  readonly proposalId?: string;
  readonly status?: ArchitectureGraphProposalQueueStatus;
  readonly statuses?: readonly ArchitectureGraphProposalQueueStatus[];
  readonly agentId?: string;
  readonly blueprintId?: string;
  readonly sourceOrderId?: string;
  readonly targetKind?: string;
  readonly targetId?: string;
  readonly source?: string;
  readonly tag?: string;
  readonly tags?: readonly string[];
  readonly limit?: number;
}

export interface ArchitectureGraphProposalQueueRecordSummary {
  readonly protocol: typeof OMEGA_ARCHITECTURE_GRAPH_PROPOSAL_QUEUE_PROTOCOL;
  readonly id: string;
  readonly proposalId: string;
  readonly proposalFingerprint: string;
  readonly status: ArchitectureGraphProposalQueueStatus;
  readonly generatedAt: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly agentId: string;
  readonly blueprintId: string;
  readonly sourceOrderId?: string;
  readonly action: string;
  readonly targetKind: string;
  readonly targetId: string;
  readonly label: string;
  readonly summary: string;
  readonly source?: string;
  readonly reviewCount: number;
  readonly receiptCount: number;
  readonly latestReviewId?: string;
  readonly latestReceiptId?: string;
  readonly tags: readonly string[];
  readonly fingerprint: string;
}

export interface ArchitectureGraphProposalQueueStore {
  saveProposal(input: ArchitectureGraphProposalQueueSaveInput | ArchitectureGraphProposalQueueRecord): Promise<ArchitectureGraphProposalQueueRecord>;
  reviewProposal(proposalId: string, input: ArchitectureGraphProposalQueueDecisionInput): Promise<ArchitectureGraphProposalQueueRecord>;
  get(proposalId: string): Promise<ArchitectureGraphProposalQueueRecord | undefined>;
  list(filter?: ArchitectureGraphProposalQueueRecordFilter): Promise<ArchitectureGraphProposalQueueRecord[]>;
}

interface ArchitectureGraphProposalQueueStorePayload {
  readonly version: 1;
  readonly records: readonly ArchitectureGraphProposalQueueRecord[];
}

type ArchitectureGraphProposalQueueRecordDraft =
  Omit<ArchitectureGraphProposalQueueRecord, "fingerprint" | "sourceOrderId" | "source" | "metadata"> & {
    readonly sourceOrderId?: string | undefined;
    readonly source?: string | undefined;
    readonly metadata?: JsonObject | undefined;
  };

export class InMemoryArchitectureGraphProposalQueueStore implements ArchitectureGraphProposalQueueStore {
  private readonly records = new Map<string, ArchitectureGraphProposalQueueRecord>();

  async saveProposal(
    input: ArchitectureGraphProposalQueueSaveInput | ArchitectureGraphProposalQueueRecord
  ): Promise<ArchitectureGraphProposalQueueRecord> {
    const record = normalizeArchitectureGraphProposalQueueRecord(input);
    const current = this.records.get(record.proposalId);
    if (current !== undefined) {
      assertArchitectureGraphProposalIdentity(current, record);
      return current;
    }
    this.records.set(record.proposalId, record);
    return record;
  }

  async reviewProposal(
    proposalId: string,
    input: ArchitectureGraphProposalQueueDecisionInput
  ): Promise<ArchitectureGraphProposalQueueRecord> {
    const current = this.records.get(proposalId);
    if (current === undefined) {
      throw new Error(`Architecture graph proposal not found: ${proposalId}`);
    }
    const next = decideArchitectureGraphProposalQueueRecord(current, input);
    this.records.set(next.proposalId, next);
    return next;
  }

  async get(proposalId: string): Promise<ArchitectureGraphProposalQueueRecord | undefined> {
    return this.records.get(proposalId);
  }

  async list(filter?: ArchitectureGraphProposalQueueRecordFilter): Promise<ArchitectureGraphProposalQueueRecord[]> {
    return filterArchitectureGraphProposalQueueRecords(Array.from(this.records.values()), filter);
  }
}

export class FileArchitectureGraphProposalQueueStore implements ArchitectureGraphProposalQueueStore {
  private records = new Map<string, ArchitectureGraphProposalQueueRecord>();

  constructor(private readonly filePath: string) {}

  async saveProposal(
    input: ArchitectureGraphProposalQueueSaveInput | ArchitectureGraphProposalQueueRecord
  ): Promise<ArchitectureGraphProposalQueueRecord> {
    // Writers take the cross-process store lock and change a fresh read, or one drops records it never saw.
    return withFileStoreLock(this.filePath, "architecture graph proposal queue store", async () => {
      this.records = await this.readRecords();
      const record = normalizeArchitectureGraphProposalQueueRecord(input);
      const current = this.records.get(record.proposalId);
      if (current !== undefined) {
        assertArchitectureGraphProposalIdentity(current, record);
        return current;
      }
      this.records.set(record.proposalId, record);
      await this.flush();
      return record;
    });
  }

  async reviewProposal(
    proposalId: string,
    input: ArchitectureGraphProposalQueueDecisionInput
  ): Promise<ArchitectureGraphProposalQueueRecord> {
    return withFileStoreLock(this.filePath, "architecture graph proposal queue store", async () => {
      this.records = await this.readRecords();
      const current = this.records.get(proposalId);
      if (current === undefined) {
        throw new Error(`Architecture graph proposal not found: ${proposalId}`);
      }
      const next = decideArchitectureGraphProposalQueueRecord(current, input);
      this.records.set(next.proposalId, next);
      await this.flush();
      return next;
    });
  }

  // Reads take no lock, so they read into a map of their own: replacing `this.records` here could
  // land between a locked writer's change and its flush, and the flush would drop the change.
  async get(proposalId: string): Promise<ArchitectureGraphProposalQueueRecord | undefined> {
    return (await this.readRecords()).get(proposalId);
  }

  async list(filter?: ArchitectureGraphProposalQueueRecordFilter): Promise<ArchitectureGraphProposalQueueRecord[]> {
    return filterArchitectureGraphProposalQueueRecords(Array.from((await this.readRecords()).values()), filter);
  }

  // Re-reads the file on every call, so records other instances or processes wrote are seen; a missing file reads as empty.
  private async readRecords(): Promise<Map<string, ArchitectureGraphProposalQueueRecord>> {
    const next = new Map<string, ArchitectureGraphProposalQueueRecord>();
    try {
      const raw = parseJsonOfFile(await readFile(this.filePath, "utf8"), this.filePath);
      const records = Array.isArray(raw)
        ? raw
        : isJsonObject(raw) && Array.isArray(raw.records)
          ? raw.records
          : [];
      for (const record of records.filter(isArchitectureGraphProposalQueueRecord).map(normalizeArchitectureGraphProposalQueueRecord)) {
        const current = next.get(record.proposalId);
        if (current !== undefined) {
          assertArchitectureGraphProposalIdentity(current, record);
          continue;
        }
        next.set(record.proposalId, record);
      }
    } catch (error) {
      if (!isMissingFileError(error)) {
        throw error;
      }
    }
    return next;
  }

  // Called only under the store lock, after the caller re-read the file into `this.records`.
  private async flush(): Promise<void> {
    await mkdir(path.dirname(this.filePath), { recursive: true });
    const tmpPath = `${this.filePath}.${process.pid}.tmp`;
    const payload: ArchitectureGraphProposalQueueStorePayload = {
      version: 1,
      records: sortedArchitectureGraphProposalQueueRecords(Array.from(this.records.values())).map(architectureGraphProposalQueueRecordToJson)
    };
    await writeFile(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
    await rename(tmpPath, this.filePath);
  }
}

export function createArchitectureGraphProposalQueueRecord(
  input: ArchitectureGraphProposalQueueSaveInput
): ArchitectureGraphProposalQueueRecord {
  const proposal = normalizeArchitectureGraphEditProposal(input.proposal);
  const createdAt = optionalText(input.createdAt) ?? new Date().toISOString();
  const tags = uniqueStrings([
    "architecture-graph-proposal",
    proposal.protocol,
    proposal.proposalId,
    proposal.targetKind,
    proposal.targetId,
    ...(input.tags ?? [])
  ]);
  return finalizeArchitectureGraphProposalQueueRecord({
    protocol: OMEGA_ARCHITECTURE_GRAPH_PROPOSAL_QUEUE_PROTOCOL,
    id: proposal.proposalId,
    proposalId: proposal.proposalId,
    proposalProtocol: OMEGA_ARCHITECTURE_GRAPH_EDIT_PROTOCOL,
    proposalFingerprint: proposal.fingerprint,
    status: "pending",
    generatedAt: proposal.generatedAt,
    createdAt,
    updatedAt: createdAt,
    agentId: proposal.agentId,
    blueprintId: proposal.blueprintId,
    sourceOrderId: proposal.sourceOrderId,
    action: proposal.action,
    targetKind: proposal.targetKind,
    targetId: proposal.targetId,
    label: proposal.label,
    summary: proposal.summary,
    baseFingerprint: proposal.baseFingerprint,
    afterFingerprint: proposal.afterFingerprint,
    source: optionalText(input.source),
    proposal,
    reviews: [],
    receipts: [],
    tags,
    metadata: input.metadata
  });
}

export function decideArchitectureGraphProposalQueueRecord(
  record: ArchitectureGraphProposalQueueRecord,
  input: ArchitectureGraphProposalQueueDecisionInput
): ArchitectureGraphProposalQueueRecord {
  const review = input.review === undefined ? undefined : normalizeArchitectureGraphEditReview(input.review, record.proposalId);
  const receipt = input.receipt === undefined ? undefined : normalizeArchitectureGraphEditApplyReceipt(input.receipt, record.proposalId);
  if (review === undefined && receipt === undefined) {
    throw new Error("Architecture graph proposal decision requires a review or apply receipt.");
  }
  const reviews = review === undefined ? [...record.reviews] : upsertArchitectureGraphEvidence(record.reviews, review, "reviewId");
  const receipts = receipt === undefined ? [...record.receipts] : upsertArchitectureGraphEvidence(record.receipts, receipt, "receiptId");
  const status = architectureGraphProposalQueueStatus(review, receipt, record.status);
  const tags = uniqueStrings([
    ...record.tags,
    status,
    ...(review !== undefined ? [review.reviewId, review.status] : []),
    ...(receipt !== undefined ? [receipt.receiptId, receipt.status] : []),
    ...(input.tags ?? [])
  ]);
  return finalizeArchitectureGraphProposalQueueRecord({
    ...record,
    status,
    updatedAt: optionalText(input.decidedAt) ?? new Date().toISOString(),
    source: optionalText(input.source) ?? record.source,
    reviews,
    receipts,
    tags,
    metadata: mergeMetadata(record.metadata, input.metadata)
  });
}

export function architectureGraphProposalQueueRecordToJson(
  record: ArchitectureGraphProposalQueueRecord
): ArchitectureGraphProposalQueueRecord {
  return cleanObject({
    protocol: record.protocol,
    id: record.id,
    proposalId: record.proposalId,
    proposalProtocol: record.proposalProtocol,
    proposalFingerprint: record.proposalFingerprint,
    status: record.status,
    generatedAt: record.generatedAt,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    agentId: record.agentId,
    blueprintId: record.blueprintId,
    sourceOrderId: record.sourceOrderId,
    action: record.action,
    targetKind: record.targetKind,
    targetId: record.targetId,
    label: record.label,
    summary: record.summary,
    baseFingerprint: record.baseFingerprint,
    afterFingerprint: record.afterFingerprint,
    source: record.source,
    proposal: { ...record.proposal },
    reviews: record.reviews.map((review) => ({ ...review })),
    receipts: record.receipts.map((receipt) => ({ ...receipt })),
    tags: [...record.tags],
    fingerprint: record.fingerprint,
    metadata: record.metadata
  }) as unknown as ArchitectureGraphProposalQueueRecord;
}

export function summarizeArchitectureGraphProposalQueueRecord(
  record: ArchitectureGraphProposalQueueRecord
): ArchitectureGraphProposalQueueRecordSummary {
  const latestReview = record.reviews[record.reviews.length - 1];
  const latestReceipt = record.receipts[record.receipts.length - 1];
  return cleanObject({
    protocol: record.protocol,
    id: record.id,
    proposalId: record.proposalId,
    proposalFingerprint: record.proposalFingerprint,
    status: record.status,
    generatedAt: record.generatedAt,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    agentId: record.agentId,
    blueprintId: record.blueprintId,
    sourceOrderId: record.sourceOrderId,
    action: record.action,
    targetKind: record.targetKind,
    targetId: record.targetId,
    label: record.label,
    summary: record.summary,
    source: record.source,
    reviewCount: record.reviews.length,
    receiptCount: record.receipts.length,
    latestReviewId: isJsonObject(latestReview) && typeof latestReview.reviewId === "string" ? latestReview.reviewId : undefined,
    latestReceiptId: isJsonObject(latestReceipt) && typeof latestReceipt.receiptId === "string" ? latestReceipt.receiptId : undefined,
    tags: [...record.tags],
    fingerprint: record.fingerprint
  }) as unknown as ArchitectureGraphProposalQueueRecordSummary;
}

export function filterArchitectureGraphProposalQueueRecords(
  records: readonly ArchitectureGraphProposalQueueRecord[],
  filter: ArchitectureGraphProposalQueueRecordFilter = {}
): ArchitectureGraphProposalQueueRecord[] {
  const statuses = new Set<ArchitectureGraphProposalQueueStatus>([
    ...(filter.status !== undefined ? [filter.status] : []),
    ...(filter.statuses ?? [])
  ]);
  const tags = uniqueStrings([...(filter.tags ?? []), ...(filter.tag !== undefined ? [filter.tag] : [])]);
  const filtered = sortedArchitectureGraphProposalQueueRecords(records).filter((record) => {
    if (filter.proposalId !== undefined && record.proposalId !== filter.proposalId) return false;
    if (statuses.size > 0 && !statuses.has(record.status)) return false;
    if (filter.agentId !== undefined && record.agentId !== filter.agentId) return false;
    if (filter.blueprintId !== undefined && record.blueprintId !== filter.blueprintId) return false;
    if (filter.sourceOrderId !== undefined && record.sourceOrderId !== filter.sourceOrderId) return false;
    if (filter.targetKind !== undefined && record.targetKind !== filter.targetKind) return false;
    if (filter.targetId !== undefined && record.targetId !== filter.targetId) return false;
    if (filter.source !== undefined && record.source !== filter.source) return false;
    return tags.every((tag) => record.tags.includes(tag));
  });
  if (filter.limit === undefined) {
    return filtered;
  }
  const limit = Math.max(0, Math.floor(filter.limit));
  return limit === 0 ? [] : filtered.slice(-limit);
}

export function isArchitectureGraphProposalQueueRecord(value: unknown): value is ArchitectureGraphProposalQueueRecord {
  return isJsonObject(value)
    && value.protocol === OMEGA_ARCHITECTURE_GRAPH_PROPOSAL_QUEUE_PROTOCOL
    && typeof value.id === "string"
    && typeof value.proposalId === "string"
    && value.proposalProtocol === OMEGA_ARCHITECTURE_GRAPH_EDIT_PROTOCOL
    && typeof value.proposalFingerprint === "string"
    && isArchitectureGraphProposalQueueStatus(value.status)
    && typeof value.generatedAt === "string"
    && typeof value.createdAt === "string"
    && typeof value.updatedAt === "string"
    && typeof value.agentId === "string"
    && typeof value.blueprintId === "string"
    && (value.sourceOrderId === undefined || typeof value.sourceOrderId === "string")
    && typeof value.action === "string"
    && typeof value.targetKind === "string"
    && typeof value.targetId === "string"
    && typeof value.label === "string"
    && typeof value.summary === "string"
    && typeof value.baseFingerprint === "string"
    && typeof value.afterFingerprint === "string"
    && (value.source === undefined || typeof value.source === "string")
    && isJsonObject(value.proposal)
    && Array.isArray(value.reviews)
    && value.reviews.every(isJsonObject)
    && Array.isArray(value.receipts)
    && value.receipts.every(isJsonObject)
    && Array.isArray(value.tags)
    && value.tags.every((tag) => typeof tag === "string")
    && typeof value.fingerprint === "string"
    && (value.metadata === undefined || isJsonObject(value.metadata));
}

function normalizeArchitectureGraphProposalQueueRecord(
  input: ArchitectureGraphProposalQueueSaveInput | ArchitectureGraphProposalQueueRecord
): ArchitectureGraphProposalQueueRecord {
  if (isArchitectureGraphProposalQueueRecord(input)) {
    const proposal = normalizeArchitectureGraphEditProposal(input.proposal);
    const reviews = input.reviews.map((review) => normalizeArchitectureGraphEditReview(review, proposal.proposalId));
    const receipts = input.receipts.map((receipt) => normalizeArchitectureGraphEditApplyReceipt(receipt, proposal.proposalId));
    return finalizeArchitectureGraphProposalQueueRecord({
      ...input,
      id: proposal.proposalId,
      proposalId: proposal.proposalId,
      proposalProtocol: OMEGA_ARCHITECTURE_GRAPH_EDIT_PROTOCOL,
      proposalFingerprint: proposal.fingerprint,
      generatedAt: proposal.generatedAt,
      agentId: proposal.agentId,
      blueprintId: proposal.blueprintId,
      sourceOrderId: proposal.sourceOrderId,
      action: proposal.action,
      targetKind: proposal.targetKind,
      targetId: proposal.targetId,
      label: proposal.label,
      summary: proposal.summary,
      baseFingerprint: proposal.baseFingerprint,
      afterFingerprint: proposal.afterFingerprint,
      proposal,
      reviews,
      receipts,
      tags: uniqueStrings(input.tags)
    });
  }
  return createArchitectureGraphProposalQueueRecord(input);
}

function finalizeArchitectureGraphProposalQueueRecord(
  input: ArchitectureGraphProposalQueueRecordDraft
): ArchitectureGraphProposalQueueRecord {
  const fingerprint = stableFingerprint({
    proposalFingerprint: input.proposalFingerprint,
    status: input.status,
    reviews: input.reviews.map((review) => ({
      reviewId: typeof review.reviewId === "string" ? review.reviewId : undefined,
      fingerprint: typeof review.fingerprint === "string" ? review.fingerprint : undefined
    })),
    receipts: input.receipts.map((receipt) => ({
      receiptId: typeof receipt.receiptId === "string" ? receipt.receiptId : undefined,
      fingerprint: typeof receipt.fingerprint === "string" ? receipt.fingerprint : undefined
    }))
  });
  return cleanObject({
    ...input,
    reviews: input.reviews.map((review) => ({ ...review })),
    receipts: input.receipts.map((receipt) => ({ ...receipt })),
    tags: uniqueStrings(input.tags),
    fingerprint
  }) as unknown as ArchitectureGraphProposalQueueRecord;
}

function normalizeArchitectureGraphEditProposal(value: unknown): JsonObject & {
  readonly protocol: typeof OMEGA_ARCHITECTURE_GRAPH_EDIT_PROTOCOL;
  readonly proposalId: string;
  readonly generatedAt: string;
  readonly agentId: string;
  readonly blueprintId: string;
  readonly sourceOrderId?: string;
  readonly action: string;
  readonly targetKind: string;
  readonly targetId: string;
  readonly label: string;
  readonly summary: string;
  readonly baseFingerprint: string;
  readonly afterFingerprint: string;
  readonly fingerprint: string;
} {
  if (!isJsonObject(value) || value.protocol !== OMEGA_ARCHITECTURE_GRAPH_EDIT_PROTOCOL) {
    throw new Error("Architecture graph proposal requires omega-architecture-graph-edit/v0 protocol.");
  }
  for (const field of [
    "proposalId",
    "generatedAt",
    "agentId",
    "blueprintId",
    "action",
    "targetKind",
    "targetId",
    "label",
    "summary",
    "baseFingerprint",
    "afterFingerprint",
    "fingerprint"
  ]) {
    if (typeof value[field] !== "string" || value[field].trim().length === 0) {
      throw new Error(`Architecture graph proposal requires ${field}.`);
    }
  }
  if (value.sourceOrderId !== undefined && typeof value.sourceOrderId !== "string") {
    throw new Error("Architecture graph proposal sourceOrderId must be a string.");
  }
  return { ...value } as ReturnType<typeof normalizeArchitectureGraphEditProposal>;
}

function normalizeArchitectureGraphEditReview(value: unknown, proposalId: string): JsonObject & {
  readonly protocol: typeof OMEGA_ARCHITECTURE_GRAPH_EDIT_REVIEW_PROTOCOL;
  readonly reviewId: string;
  readonly proposalId: string;
  readonly status: "pending" | "approved" | "blocked";
  readonly fingerprint: string;
} {
  if (!isJsonObject(value) || value.protocol !== OMEGA_ARCHITECTURE_GRAPH_EDIT_REVIEW_PROTOCOL) {
    throw new Error("Architecture graph proposal review requires omega-architecture-graph-edit-review/v0 protocol.");
  }
  if (value.proposalId !== proposalId) {
    throw new Error(`Architecture graph proposal review targets ${String(value.proposalId)} instead of ${proposalId}.`);
  }
  if (typeof value.reviewId !== "string" || value.reviewId.trim().length === 0) {
    throw new Error("Architecture graph proposal review requires reviewId.");
  }
  if (value.status !== "pending" && value.status !== "approved" && value.status !== "blocked") {
    throw new Error("Architecture graph proposal review status must be pending, approved, or blocked.");
  }
  if (typeof value.fingerprint !== "string" || value.fingerprint.trim().length === 0) {
    throw new Error("Architecture graph proposal review requires fingerprint.");
  }
  return { ...value } as ReturnType<typeof normalizeArchitectureGraphEditReview>;
}

function normalizeArchitectureGraphEditApplyReceipt(value: unknown, proposalId: string): JsonObject & {
  readonly protocol: typeof OMEGA_ARCHITECTURE_GRAPH_EDIT_APPLY_RECEIPT_PROTOCOL;
  readonly receiptId: string;
  readonly proposalId: string;
  readonly status: "applied" | "blocked";
  readonly fingerprint: string;
} {
  if (!isJsonObject(value) || value.protocol !== OMEGA_ARCHITECTURE_GRAPH_EDIT_APPLY_RECEIPT_PROTOCOL) {
    throw new Error("Architecture graph apply receipt requires omega-architecture-graph-edit-apply/v0 protocol.");
  }
  if (value.proposalId !== proposalId) {
    throw new Error(`Architecture graph apply receipt targets ${String(value.proposalId)} instead of ${proposalId}.`);
  }
  if (typeof value.receiptId !== "string" || value.receiptId.trim().length === 0) {
    throw new Error("Architecture graph apply receipt requires receiptId.");
  }
  if (value.status !== "applied" && value.status !== "blocked") {
    throw new Error("Architecture graph apply receipt status must be applied or blocked.");
  }
  if (typeof value.fingerprint !== "string" || value.fingerprint.trim().length === 0) {
    throw new Error("Architecture graph apply receipt requires fingerprint.");
  }
  return { ...value } as ReturnType<typeof normalizeArchitectureGraphEditApplyReceipt>;
}

function architectureGraphProposalQueueStatus(
  review: ReturnType<typeof normalizeArchitectureGraphEditReview> | undefined,
  receipt: ReturnType<typeof normalizeArchitectureGraphEditApplyReceipt> | undefined,
  current: ArchitectureGraphProposalQueueStatus
): ArchitectureGraphProposalQueueStatus {
  if (receipt?.status === "applied") return "applied";
  if (receipt?.status === "blocked") return "blocked";
  if (review?.status === "approved") return current === "applied" ? "applied" : "approved";
  if (review?.status === "blocked") return "blocked";
  return current;
}

function upsertArchitectureGraphEvidence(
  items: readonly JsonObject[],
  item: JsonObject,
  idField: "reviewId" | "receiptId"
): JsonObject[] {
  const id = item[idField];
  const fingerprint = item.fingerprint;
  return [
    ...items.filter((current) => current[idField] !== id && current.fingerprint !== fingerprint),
    item
  ];
}

function assertArchitectureGraphProposalIdentity(
  current: ArchitectureGraphProposalQueueRecord,
  next: ArchitectureGraphProposalQueueRecord
): void {
  if (current.proposalFingerprint !== next.proposalFingerprint) {
    throw new Error(
      `Architecture graph proposal identity conflict for ${next.proposalId}: existing fingerprint ${current.proposalFingerprint} differs from ${next.proposalFingerprint}.`
    );
  }
}

function sortedArchitectureGraphProposalQueueRecords<T extends ArchitectureGraphProposalQueueRecord>(records: readonly T[]): T[] {
  return [...records].sort((left, right) => {
    if (left.updatedAt !== right.updatedAt) return left.updatedAt.localeCompare(right.updatedAt);
    return left.proposalId.localeCompare(right.proposalId);
  });
}

function mergeMetadata(left: JsonObject | undefined, right: JsonObject | undefined): JsonObject | undefined {
  if (left === undefined) return right;
  if (right === undefined) return left;
  return { ...left, ...right };
}

function optionalText(value: string | undefined): string | undefined {
  const text = value?.trim();
  return text ? text : undefined;
}

function isArchitectureGraphProposalQueueStatus(value: unknown): value is ArchitectureGraphProposalQueueStatus {
  return value === "pending" || value === "approved" || value === "blocked" || value === "applied";
}

function uniqueStrings(values: readonly string[]): string[] {
  return Array.from(new Set(values.map((value) => value.trim()).filter(Boolean)));
}

function stableFingerprint(value: unknown): string {
  const input = stableStringify(value);
  const seeds = [0x811c9dc5, 0x01000193, 0x9e3779b1, 0x85ebca6b, 0xc2b2ae35, 0x27d4eb2f, 0x165667b1, 0xd3a2646c];
  return seeds.map((seed) => fnv1a(input, seed).toString(16).padStart(8, "0")).join("");
}

function fnv1a(input: string, seed: number): number {
  let hash = seed >>> 0;
  for (let index = 0; index < input.length; index += 1) {
    hash ^= input.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(",")}]`;
  }
  if (isJsonObject(value)) {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isMissingFileError(error: unknown): boolean {
  return error instanceof Error && "code" in error && (error as NodeJS.ErrnoException).code === "ENOENT";
}

function cleanObject<T extends Record<string, unknown>>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as T;
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { parseJsonOfFile } from "@omega/memory/json-fault";
