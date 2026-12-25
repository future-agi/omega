import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { withFileStoreLock } from "./file-store-lock.js";
import type { JsonObject } from "./types.js";
import {
  createWorkflowDispatchPolicyPromotionReceipt,
  isWorkflowDispatchPolicyPromotionReceipt,
  workflowDispatchPolicyPromotionReceiptToJson,
  type WorkflowDispatchPolicyPromotionReceipt,
  type WorkflowDispatchPolicyPromotionReceiptInput
} from "./workflow-dispatch-policy-receipts.js";

export interface WorkflowDispatchPolicyPromotionReceiptFilter {
  readonly candidateId?: string;
  readonly memoryId?: string;
  readonly route?: string;
  readonly reviewerId?: string;
  readonly tag?: string;
  readonly tags?: readonly string[];
  readonly limit?: number;
}

export interface WorkflowDispatchPolicyPromotionReceiptStore {
  save(
    input: WorkflowDispatchPolicyPromotionReceiptInput | WorkflowDispatchPolicyPromotionReceipt
  ): Promise<WorkflowDispatchPolicyPromotionReceipt>;
  get(receiptId: string): Promise<WorkflowDispatchPolicyPromotionReceipt | undefined>;
  list(filter?: WorkflowDispatchPolicyPromotionReceiptFilter): Promise<WorkflowDispatchPolicyPromotionReceipt[]>;
}

interface WorkflowDispatchPolicyPromotionReceiptStorePayload {
  readonly version: 1;
  readonly receipts: readonly WorkflowDispatchPolicyPromotionReceipt[];
}

export class InMemoryWorkflowDispatchPolicyPromotionReceiptStore implements WorkflowDispatchPolicyPromotionReceiptStore {
  private readonly receipts = new Map<string, WorkflowDispatchPolicyPromotionReceipt>();

  async save(
    input: WorkflowDispatchPolicyPromotionReceiptInput | WorkflowDispatchPolicyPromotionReceipt
  ): Promise<WorkflowDispatchPolicyPromotionReceipt> {
    const receipt = normalizeWorkflowDispatchPolicyPromotionReceipt(input);
    const current = this.receipts.get(receipt.receiptId);
    if (current !== undefined) {
      assertReceiptIdentity(current, receipt);
      return current;
    }
    this.receipts.set(receipt.receiptId, receipt);
    return receipt;
  }

  async get(receiptId: string): Promise<WorkflowDispatchPolicyPromotionReceipt | undefined> {
    return this.receipts.get(receiptId);
  }

  async list(filter?: WorkflowDispatchPolicyPromotionReceiptFilter): Promise<WorkflowDispatchPolicyPromotionReceipt[]> {
    return filterWorkflowDispatchPolicyPromotionReceipts(Array.from(this.receipts.values()), filter);
  }
}

export class FileWorkflowDispatchPolicyPromotionReceiptStore implements WorkflowDispatchPolicyPromotionReceiptStore {
  private receipts = new Map<string, WorkflowDispatchPolicyPromotionReceipt>();

  constructor(private readonly filePath: string) {}

  async save(
    input: WorkflowDispatchPolicyPromotionReceiptInput | WorkflowDispatchPolicyPromotionReceipt
  ): Promise<WorkflowDispatchPolicyPromotionReceipt> {
    return withFileStoreLock(this.filePath, "Workflow dispatch policy promotion receipt store", async () => {
      this.receipts = await this.readReceipts();
      const receipt = normalizeWorkflowDispatchPolicyPromotionReceipt(input);
      const current = this.receipts.get(receipt.receiptId);
      if (current !== undefined) {
        assertReceiptIdentity(current, receipt);
        return current;
      }
      this.receipts.set(receipt.receiptId, receipt);
      await this.flush();
      return receipt;
    });
  }

  async get(receiptId: string): Promise<WorkflowDispatchPolicyPromotionReceipt | undefined> {
    const receipts = await this.readReceipts();
    return receipts.get(receiptId);
  }

  async list(filter?: WorkflowDispatchPolicyPromotionReceiptFilter): Promise<WorkflowDispatchPolicyPromotionReceipt[]> {
    const receipts = await this.readReceipts();
    return filterWorkflowDispatchPolicyPromotionReceipts(Array.from(receipts.values()), filter);
  }

  // Readers own their snapshots; only locked writers replace the instance map.
  private async readReceipts(): Promise<Map<string, WorkflowDispatchPolicyPromotionReceipt>> {
    try {
      const raw = parseJsonOfFile(await readFile(this.filePath, "utf8"), this.filePath);
      const receipts = Array.isArray(raw)
        ? raw
        : isJsonObject(raw) && Array.isArray(raw.receipts)
          ? raw.receipts
          : [];
      const next = new Map<string, WorkflowDispatchPolicyPromotionReceipt>();
      for (const receipt of receipts.filter(isWorkflowDispatchPolicyPromotionReceipt).map(normalizeWorkflowDispatchPolicyPromotionReceipt)) {
        const current = next.get(receipt.receiptId);
        if (current !== undefined) {
          assertReceiptIdentity(current, receipt);
          continue;
        }
        next.set(receipt.receiptId, receipt);
      }
      return next;
    } catch (error) {
      if (!isMissingFileError(error)) {
        throw error;
      }
    }
    return new Map<string, WorkflowDispatchPolicyPromotionReceipt>();
  }

  private async flush(): Promise<void> {
    await mkdir(path.dirname(this.filePath), { recursive: true });
    const tmpPath = `${this.filePath}.${process.pid}.tmp`;
    const payload: WorkflowDispatchPolicyPromotionReceiptStorePayload = {
      version: 1,
      receipts: sortedWorkflowDispatchPolicyPromotionReceipts(Array.from(this.receipts.values())).map(
        workflowDispatchPolicyPromotionReceiptToJson
      )
    };
    await writeFile(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
    await rename(tmpPath, this.filePath);
  }
}

export function filterWorkflowDispatchPolicyPromotionReceipts(
  receipts: readonly WorkflowDispatchPolicyPromotionReceipt[],
  filter: WorkflowDispatchPolicyPromotionReceiptFilter = {}
): WorkflowDispatchPolicyPromotionReceipt[] {
  const tags = uniqueStrings([...(filter.tags ?? []), ...(filter.tag !== undefined ? [filter.tag] : [])]);
  const filtered = sortedWorkflowDispatchPolicyPromotionReceipts(receipts).filter((receipt) => {
    if (filter.candidateId !== undefined && receipt.candidateId !== filter.candidateId) return false;
    if (filter.memoryId !== undefined && receipt.memoryId !== filter.memoryId) return false;
    if (filter.route !== undefined && receipt.route !== filter.route) return false;
    if (filter.reviewerId !== undefined && receipt.reviewerId !== filter.reviewerId) return false;
    return tags.every((tag) => receipt.tags.includes(tag));
  });
  if (filter.limit === undefined) {
    return filtered;
  }
  const limit = Math.max(0, Math.floor(filter.limit));
  return limit === 0 ? [] : filtered.slice(-limit);
}

function normalizeWorkflowDispatchPolicyPromotionReceipt(
  input: WorkflowDispatchPolicyPromotionReceiptInput | WorkflowDispatchPolicyPromotionReceipt
): WorkflowDispatchPolicyPromotionReceipt {
  const receipt = createWorkflowDispatchPolicyPromotionReceipt(input);
  if (isWorkflowDispatchPolicyPromotionReceipt(input)) {
    if (input.fingerprint !== receipt.fingerprint) {
      throw new Error(
        `Dispatch policy promotion receipt fingerprint mismatch for ${input.receiptId}: expected ${receipt.fingerprint}, received ${input.fingerprint}.`
      );
    }
  }
  return workflowDispatchPolicyPromotionReceiptToJson(receipt);
}

function assertReceiptIdentity(
  current: WorkflowDispatchPolicyPromotionReceipt,
  next: WorkflowDispatchPolicyPromotionReceipt
): void {
  if (current.fingerprint !== next.fingerprint) {
    throw new Error(
      `Dispatch policy promotion receipt identity conflict for ${next.receiptId}: existing fingerprint ${current.fingerprint} differs from ${next.fingerprint}.`
    );
  }
}

function sortedWorkflowDispatchPolicyPromotionReceipts<T extends WorkflowDispatchPolicyPromotionReceipt>(
  receipts: readonly T[]
): T[] {
  return [...receipts].sort((left, right) => {
    if (left.promotedAt !== right.promotedAt) return left.promotedAt.localeCompare(right.promotedAt);
    return left.receiptId.localeCompare(right.receiptId);
  });
}

function uniqueStrings(values: readonly string[]): string[] {
  return Array.from(new Set(values.map((value) => value.trim()).filter(Boolean)));
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isMissingFileError(error: unknown): boolean {
  return error instanceof Error && "code" in error && (error as NodeJS.ErrnoException).code === "ENOENT";
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { parseJsonOfFile } from "@omega/memory/json-fault";
