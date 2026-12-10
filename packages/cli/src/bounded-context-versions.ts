import {
  createContextVersionRecord,
  filterContextVersionRecords,
  type ContextVersionRecord,
  type ContextVersionRecordCreateInput,
  type ContextVersionRecordFilter,
  type ContextVersionRegistry
} from "@omega/core";

/**
 * An in-memory context-version registry that keeps only the newest `maxRecords` records, evicting the
 * oldest first. For a long-lived process that nothing asks for old context versions, such as
 * `omega mcp serve`: the runtime still records each run's context version (its `run.checkpointed`
 * trace event and `metadata.contextVersion`), while memory stays bounded. `InMemoryContextVersionRegistry`
 * keeps every record.
 */
export class BoundedContextVersionRegistry implements ContextVersionRegistry {
  private readonly records = new Map<string, ContextVersionRecord>();

  /** @throws Error - When `maxRecords` is not a positive whole number. */
  constructor(readonly maxRecords: number) {
    if (!Number.isInteger(maxRecords) || maxRecords < 1) {
      throw new Error(`maxRecords must be a positive whole number, got ${String(maxRecords)}.`);
    }
  }

  async capture(input: ContextVersionRecordCreateInput): Promise<ContextVersionRecord> {
    return this.save(createContextVersionRecord(input));
  }

  async save(record: ContextVersionRecord): Promise<ContextVersionRecord> {
    this.records.delete(record.id);
    this.records.set(record.id, record);
    for (const id of this.records.keys()) {
      if (this.records.size <= this.maxRecords) break;
      this.records.delete(id);
    }
    return record;
  }

  async get(id: string): Promise<ContextVersionRecord | undefined> {
    return this.records.get(id);
  }

  async latest(filter: Omit<ContextVersionRecordFilter, "limit"> = {}): Promise<ContextVersionRecord | undefined> {
    return filterContextVersionRecords(Array.from(this.records.values()), filter).at(-1);
  }

  async list(filter: ContextVersionRecordFilter = {}): Promise<ContextVersionRecord[]> {
    return filterContextVersionRecords(Array.from(this.records.values()), filter);
  }
}
