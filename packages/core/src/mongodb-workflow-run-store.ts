import { randomUUID } from "node:crypto";
import type { AgentWorkflowRunStatus } from "./workflow.js";
import { assertSerializableWorkflowReducers } from "./workflow-validation.js";
import {
  isWorkflowRunRecord, listWorkflowRunsOrdered, normalizeWorkflowRunRecord, workflowRunRecord,
  type WorkflowRunCandidate, type WorkflowRunCreate, type WorkflowRunListQuery,
  type WorkflowRunRecord, type WorkflowRunStore
} from "./workflow-runs.js";

/** A query cursor: the part of the official driver's `FindCursor` the store reads. */
export interface MongoWorkflowRunCursor {
  sort(spec: Record<string, 1 | -1>): MongoWorkflowRunCursor;
  toArray(): Promise<unknown[]>;
}

/**
 * The part of the official `mongodb` driver's `Collection` the store uses. `db.collection(name)` satisfies it, so
 * `@omega/core` takes no dependency on the driver. A filter uses equality on string and number fields, plus `$ne` on
 * `token`; an update is one `{ $set }`. Run the indexes in {@link MONGO_WORKFLOW_RUN_INDEXES} once, before first use.
 */
export interface MongoWorkflowRunCollection {
  findOne(filter: Record<string, unknown>): Promise<unknown>;
  insertOne(document: Record<string, unknown>): Promise<unknown>;
  /** Must report how many documents the filter matched (`matchedCount`), as the driver does. */
  updateOne(filter: Record<string, unknown>, update: Record<string, unknown>): Promise<unknown>;
  find(filter: Record<string, unknown>): MongoWorkflowRunCursor;
  deleteMany(filter: Record<string, unknown>): Promise<unknown>;
}

/**
 * The indexes to create on the collection: `await collection.createIndex(spec, { name })` for each entry. The first
 * serves `list` (status filter, oldest first); the second serves reading a run's event documents in order.
 */
export const MONGO_WORKFLOW_RUN_INDEXES: readonly { readonly name: string; readonly spec: Readonly<Record<string, 1 | -1>> }[] = [
  { name: "omega_run_status_created", spec: { kind: 1, status: 1, createdAt: 1, runId: 1 } },
  { name: "omega_run_events", spec: { kind: 1, runId: 1, token: 1, index: 1 } }
];

type Operation = "save" | "saveIf" | "get" | "list";
/**
 * `database_error` for any driver or stored-data failure, `conflict` when concurrent writers kept winning,
 * `corrupt_record` when a write finds a head document it cannot read (the store never overwrites it), and
 * `unknown_outcome` when a driver error left it unclear whether the head switch applied (the new event documents are
 * kept; read the run to see which save is stored).
 */
export type MongoWorkflowRunStoreErrorCode = "database_error" | "conflict" | "corrupt_record" | "unknown_outcome";

/** A payload-free failure: no driver message, cause or stored data; only a validated integer driver code is kept. */
export class MongoWorkflowRunStoreError extends Error {
  readonly code: MongoWorkflowRunStoreErrorCode;
  readonly operation: Operation;
  /** The driver's numeric error code (for example 11000), when it has one. */
  declare readonly mongoCode?: number;
  constructor(operation: Operation, code: MongoWorkflowRunStoreErrorCode = "database_error", mongoCode?: number) {
    super(code === "conflict" ? `Workflow run store ${operation} conflicted.`
      : code === "corrupt_record" ? `Workflow run store ${operation} found an unreadable stored run.`
      : code === "unknown_outcome" ? `Workflow run store ${operation} may or may not have been applied.`
      : `Workflow run store ${operation} failed.`);
    this.name = "MongoWorkflowRunStoreError";
    this.code = code;
    this.operation = operation;
    if (mongoCode !== undefined) this.mongoCode = mongoCode;
  }
}

const STATUSES: readonly AgentWorkflowRunStatus[] = ["succeeded", "failed", "waiting", "refused"];
const DUPLICATE_KEY = 11000;
const MAX_ATTEMPTS = 5;
const DEFAULT_CHUNK_BYTES = 1024 * 1024;

function own(value: unknown, key: string): unknown {
  if (value === null || typeof value !== "object" || !Object.hasOwn(value, key)) return undefined;
  return Object.getOwnPropertyDescriptor(value, key)?.value;
}
function driverCode(error: unknown): number | undefined {
  try {
    const code = own(error, "code");
    return typeof code === "number" && Number.isInteger(code) ? code : undefined;
  } catch { return undefined; }
}
class Conflict extends Error {}
async function database<T>(operation: Operation, run: () => T | Promise<T>): Promise<T> {
  try { return await run(); } catch (error) {
    if (error instanceof MongoWorkflowRunStoreError) throw error;
    throw new MongoWorkflowRunStoreError(operation, "database_error", driverCode(error));
  }
}
const encode = (id: string): string => encodeURIComponent(id);

interface Head { readonly version: number; readonly token: string; readonly chunks: number; readonly record: WorkflowRunRecord }
interface Snapshot { readonly head: Head; readonly record: WorkflowRunRecord }

/**
 * Durable workflow runs in MongoDB, in one collection. Each run is a head document `{ _id: "run:<id>", kind: "run",
 * runId, status, createdAt, version, token, chunks, record }` plus event documents `{ kind: "events", runId, token,
 * index, events }`; `record` and every event are JSON strings, so field names and nesting never meet BSON limits. Events
 * are split across documents of at most `maxChunkBytes` (default 1 MiB), so the 16 MB document limit applies only to
 * one run's definition, input and output, and to a single event.
 *
 * Like {@link PostgresWorkflowRunStore}, `save` replaces the run and `saveIf` is a conditional save. MongoDB has no
 * cross-document transaction here, so a write inserts the new event documents under a fresh `token`, then switches
 * the head with one `updateOne` that only matches the version it read, then deletes the old event documents. A reader
 * follows the head's token and so never sees a mix of two saves. A writer that loses the version check retries up to
 * five times and then fails with a `conflict` error; `saveIf` runs its builder again on each retry. A process that
 * dies between inserting and switching leaves event documents no head points to; delete them with
 * `{ kind: "events", runId, token: { $ne: <the head's token> } }` when no save of that run is in flight.
 *
 * Callers own the client and its lifecycle. Errors never carry driver messages or stored data.
 */
export class MongoWorkflowRunStore implements WorkflowRunStore {
  private readonly collection: MongoWorkflowRunCollection;
  private readonly chunkBytes: number;
  constructor(options: { collection: MongoWorkflowRunCollection; maxChunkBytes?: number }) {
    this.collection = options.collection;
    this.chunkBytes = options.maxChunkBytes ?? DEFAULT_CHUNK_BYTES;
    if (!Number.isSafeInteger(this.chunkBytes) || this.chunkBytes < 1024 || this.chunkBytes > 8 * 1024 * 1024) {
      throw new RangeError("maxChunkBytes must be an integer from 1024 to 8388608");
    }
  }

  /** `undefined` when no head document exists; `head` is undefined when one exists but cannot be read. */
  private async readHead(id: string): Promise<{ readonly doc: unknown; readonly head: Head | undefined } | undefined> {
    const doc = await this.collection.findOne({ _id: `run:${encode(id)}`, kind: "run" });
    if (doc === null || doc === undefined) return undefined;
    return { doc, head: this.parseHead(doc) };
  }
  private parseHead(doc: unknown): Head | undefined {
    const version = own(doc, "version"), token = own(doc, "token"), chunks = own(doc, "chunks"), text = own(doc, "record");
    if (typeof version !== "number" || !Number.isSafeInteger(version) || typeof token !== "string"
      || typeof chunks !== "number" || !Number.isSafeInteger(chunks) || chunks < 0 || typeof text !== "string") return undefined;
    let record: unknown;
    try { record = JSON.parse(text); } catch { return undefined; }
    return isWorkflowRunRecord(record) ? { version, token, chunks, record } : undefined;
  }
  /** The record with its events, from the head and the event documents of the head's own token. */
  private async hydrate(head: Head): Promise<WorkflowRunRecord | undefined> {
    const streamEvents: unknown[] = [];
    if (head.chunks > 0) {
      const docs = await this.collection.find({ kind: "events", runId: head.record.id, token: head.token }).sort({ index: 1 }).toArray();
      if (docs.length !== head.chunks) return undefined;
      for (const [position, doc] of docs.entries()) {
        const events = own(doc, "events");
        if (own(doc, "index") !== position || !Array.isArray(events)) return undefined;
        for (const line of events) {
          if (typeof line !== "string") return undefined;
          streamEvents.push(JSON.parse(line));
        }
      }
    }
    return normalizeWorkflowRunRecord({ ...head.record, streamEvents } as WorkflowRunRecord);
  }
  /** A reader can lose a race with a save that deletes the old event documents; it then reads the new head. */
  private async read(id: string, forWrite?: Operation): Promise<Snapshot | undefined> {
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      const found = await this.readHead(id);
      if (found === undefined) return undefined;
      if (found.head === undefined) {
        // A writer never treats a stored but unreadable head as absent: that would overwrite it.
        if (forWrite !== undefined) throw new MongoWorkflowRunStoreError(forWrite, "corrupt_record");
        return undefined;
      }
      const record = await this.hydrate(found.head);
      if (record !== undefined) return { head: found.head, record };
    }
    throw new Error("unreadable run");
  }
  private async write(operation: Operation, input: WorkflowRunCreate, expected: Head | undefined): Promise<WorkflowRunRecord> {
    const record = workflowRunRecord(input);
    assertSerializableWorkflowReducers(record.workflow);
    if (!isWorkflowRunRecord(record) || !STATUSES.includes(record.status) || !Number.isFinite(Date.parse(record.createdAt))) {
      throw new TypeError("Invalid workflow run record");
    }
    const token = randomUUID();
    const lines = record.streamEvents.map((event) => JSON.stringify(event));
    const groups: string[][] = [];
    let size = 0;
    for (const line of lines) {
      const bytes = Buffer.byteLength(line);
      if (groups.length === 0 || (size + bytes > this.chunkBytes && groups.at(-1)!.length > 0)) { groups.push([]); size = 0; }
      groups.at(-1)!.push(line);
      size += bytes;
    }
    const id = encode(record.id);
    let switching = false;
    try {
      for (const [index, events] of groups.entries()) {
        await this.collection.insertOne({ _id: `events:${id}:${token}:${index}`, kind: "events", runId: record.id, token, index, events });
      }
      const fields = {
        kind: "run", runId: record.id, status: record.status, createdAt: record.createdAt,
        version: (expected?.version ?? 0) + 1, token, chunks: groups.length, record: JSON.stringify({ ...record, streamEvents: [] })
      };
      switching = true;
      if (expected === undefined) {
        try { await this.collection.insertOne({ _id: `run:${id}`, ...fields }); } catch (error) {
          if (driverCode(error) === DUPLICATE_KEY) throw new Conflict();
          throw error;
        }
      } else {
        const result = await this.collection.updateOne({ _id: `run:${id}`, kind: "run", version: expected.version, token: expected.token }, { $set: fields });
        if (own(result, "matchedCount") !== 1) throw new Conflict();
      }
    } catch (error) {
      // Drop our event documents (best effort) only when no head can point at them. After an ambiguous driver error the
      // head switch may have applied, so re-read the head: keep the documents unless it names another token.
      const applied = switching && !(error instanceof Conflict) && await this.headMayUse(record.id, token);
      if (applied) throw new MongoWorkflowRunStoreError(operation, "unknown_outcome", driverCode(error));
      try { await this.collection.deleteMany({ kind: "events", runId: record.id, token }); } catch { /* keep the primary failure */ }
      throw error;
    }
    if (expected !== undefined && expected.chunks > 0) {
      try { await this.collection.deleteMany({ kind: "events", runId: record.id, token: expected.token }); } catch { /* orphans are harmless */ }
    }
    return record;
  }
  /** True unless the stored head is readable and names a token other than `token` (a failed re-read counts as "may"). */
  private async headMayUse(runId: string, token: string): Promise<boolean> {
    try {
      const found = await this.readHead(runId);
      return found === undefined ? false : found.head === undefined || found.head.token === token;
    } catch { return true; }
  }
  /** Run `attempt` against a fresh snapshot until its write is not beaten by another writer. */
  private async retrying(operation: Operation, id: string, attempt: (snapshot: Snapshot | undefined) => Promise<WorkflowRunRecord | undefined>,
    snapshot: (id: string) => Promise<Snapshot | undefined>): Promise<WorkflowRunRecord | undefined> {
    for (let tries = 0; tries < MAX_ATTEMPTS; tries++) {
      try { return await attempt(await database(operation, () => snapshot(id))); } catch (error) {
        if (!(error instanceof Conflict)) throw error;
      }
    }
    throw new MongoWorkflowRunStoreError(operation, "conflict");
  }

  /** Replace the run. Retries if a concurrent writer wins; the last complete save is the stored one. */
  async save(input: WorkflowRunCreate): Promise<WorkflowRunRecord> {
    assertSerializableWorkflowReducers(input.workflow);
    const id = input.run.id;
    const saved = await this.retrying("save", id, (snapshot) => this.attemptWrite("save", input, snapshot?.head),
      async (runId) => {
        const found = await this.readHead(runId);
        if (found === undefined) return undefined;
        if (found.head === undefined) throw new MongoWorkflowRunStoreError("save", "corrupt_record");
        return { head: found.head, record: found.head.record };
      });
    return saved!;
  }
  /** The stored run, or undefined when absent or when its stored form is not a valid run. */
  async get(id: string): Promise<WorkflowRunRecord | undefined> {
    return database("get", async () => (await this.read(id))?.record);
  }
  /** Runs oldest first (by creation time, then id), optionally only those in `status`. Invalid stored runs are skipped. */
  async list(status?: AgentWorkflowRunStatus): Promise<WorkflowRunRecord[]> {
    return database("list", async () => {
      const docs = await this.collection.find({ kind: "run", ...(status === undefined ? {} : { status }) }).sort({ createdAt: 1, runId: 1 }).toArray();
      const records: WorkflowRunRecord[] = [];
      for (const doc of docs) {
        const head = this.parseHead(doc);
        if (head === undefined) continue;
        const record = await this.read(head.record.id);
        if (record !== undefined && (status === undefined || record.record.status === status)) records.push(record.record);
      }
      return records.sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    });
  }
  async listOrdered(query: WorkflowRunListQuery): Promise<WorkflowRunCandidate[]> {
    return listWorkflowRunsOrdered(this, query);
  }
  /**
   * Conditional save: `build` sees the stored run (or undefined) and returns what to save, or undefined to save nothing.
   * The write only lands if no other save happened since the read; otherwise `build` runs again on the new record, up to
   * five times, and `build` must tolerate that. A builder error propagates unchanged.
   */
  async saveIf(id: string, build: (current: WorkflowRunRecord | undefined) => WorkflowRunCreate | undefined | Promise<WorkflowRunCreate | undefined>): Promise<WorkflowRunRecord | undefined> {
    return this.retrying("saveIf", id, async (snapshot) => {
      const input = await build(snapshot?.record);
      if (input === undefined) return undefined;
      if (input.run.id !== id) throw new Error(`saveIf for run ${id} was given a record for run ${input.run.id}.`);
      return this.attemptWrite("saveIf", input, snapshot?.head);
    }, (runId) => database("saveIf", () => this.read(runId, "saveIf")));
  }
  private async attemptWrite(operation: Operation, input: WorkflowRunCreate, head: Head | undefined): Promise<WorkflowRunRecord> {
    try { return await this.write(operation, input, head); } catch (error) {
      if (error instanceof Conflict || error instanceof MongoWorkflowRunStoreError) throw error;
      throw new MongoWorkflowRunStoreError(operation, "database_error", driverCode(error));
    }
  }
}
