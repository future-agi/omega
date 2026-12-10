import { statSync } from "node:fs";
import type { DissentRecord } from "./dissent.js";

/** Internal mutation boundary: an append error does not prove that no record was written. */
export class DissentRecordStore {
  private readonly records = new Map<string, DissentRecord>();
  private pending: { readonly id: string; readonly error: unknown } | undefined;

  constructor(
    private readonly filePath: string | undefined,
    private readonly replay: (id: string) => DissentRecord | undefined
  ) {}

  get(id: string): DissentRecord | undefined {
    this.reconcile();
    return this.records.get(id);
  }

  has(id: string): boolean {
    this.reconcile();
    return this.records.has(id);
  }

  values(): IterableIterator<DissentRecord> {
    this.reconcile();
    return this.records.values();
  }

  /** Used by the factory's initial replay, before any mutation can be pending. */
  set(id: string, record: DissentRecord): void {
    this.records.set(id, record);
  }

  persist(record: DissentRecord, append: () => void): void {
    this.reconcile();
    try {
      append();
    } catch (error) {
      this.pending = { id: record.id, error };
      try {
        this.reconcile();
      } catch {
        // Retain pending: every state read and subsequent mutation must retry recovery.
      }
      throw error;
    }
    this.records.set(record.id, record);
  }

  /** Settle a pending append outcome first; throws that append's error while the log cannot be replayed. */
  reconcile(): void {
    const pending = this.pending;
    if (pending === undefined) return;
    let recovered: DissentRecord | undefined;
    try {
      // Unlike existsSync, stat distinguishes an absent log from an access/I/O error.
      // A missing log after a failed first append has no record to publish.
      if (this.filePath !== undefined) {
        try {
          statSync(this.filePath);
        } catch (error) {
          if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
          this.pending = undefined;
          return;
        }
      }
      recovered = this.replay(pending.id);
    } catch {
      // Preserve the mutation's storage error, including while replay is unavailable.
      throw pending.error;
    }
    const previous = this.records.get(pending.id);
    if (recovered !== undefined && (previous === undefined || previous.status !== recovered.status)) {
      this.records.set(pending.id, recovered);
    }
    // An unchanged lifecycle retains its prior snapshot (including its object identity).
    this.pending = undefined;
  }
}
