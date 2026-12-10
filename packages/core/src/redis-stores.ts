import { createHash } from "node:crypto";
import type { ThreadStore } from "./thread-memory.js";
import type { Message } from "./types.js";
import type { AgentWorkflowRunStatus } from "./workflow.js";
import { assertSerializableWorkflowReducers } from "./workflow-validation.js";
import { isWorkflowRunRecord, normalizeWorkflowRunRecord, workflowRunRecord,
  type WorkflowRunCreate, type WorkflowRunRecord, type WorkflowRunStore } from "./workflow-runs.js";

/** Raw Redis commands with decoded string/array replies; adapt sendCommand or call in the host. */
export interface RedisCommandClient { command(args: readonly string[]): Promise<unknown> }
type Operation = "save" | "saveIf" | "get" | "list" | "append" | "load" | "conflict";
/** Payload-free storage failure; never retains a driver error, reply, or cause. */
export class RedisStoreError extends Error {
  readonly code = "redis_store_error";
  constructor(operation: Operation) {
    super(operation === "conflict" ? "Workflow run store save conflicted."
      : `${operation === "append" || operation === "load" ? "Thread" : "Workflow run"} store ${operation} failed.`);
    this.name = "RedisStoreError";
  }
}
async function guarded<T>(operation: Operation, run: () => T | Promise<T>): Promise<T> {
  try { return await run(); } catch { throw new RedisStoreError(operation); }
}
function prefix(value = "omega"): string {
  if (typeof value !== "string" || /^[A-Za-z0-9:_-]{1,64}$/.exec(value)?.[0] !== value) throw new RangeError("Invalid Redis key prefix");
  return value;
}
const digest = (id: string): string => createHash("sha256").update(id).digest("hex");
const statuses: readonly AgentWorkflowRunStatus[] = ["succeeded", "failed", "waiting"];
/** Every status a record may hold. A refused run is kept in the failed index set (both are stopped runs); list() filters each record by its own status. */
const recordStatuses: readonly AgentWorkflowRunStatus[] = [...statuses, "refused"];
const indexStatus = (status: AgentWorkflowRunStatus): AgentWorkflowRunStatus => status === "refused" ? "failed" : status;
function text(value: unknown): string | null {
  if (value !== null && typeof value !== "string") throw new Error();
  return value;
}
function strings(value: unknown): string[] {
  if (!Array.isArray(value) || !value.every((entry: unknown) => typeof entry === "string")) throw new Error();
  return value;
}
function decode(value: unknown): WorkflowRunRecord | undefined {
  const raw = text(value), record: unknown = raw === null ? undefined : JSON.parse(raw);
  return isWorkflowRunRecord(record) ? normalizeWorkflowRunRecord(record) : undefined;
}
function prepare(input: WorkflowRunCreate): WorkflowRunRecord {
  assertSerializableWorkflowReducers(input.workflow);
  const record = workflowRunRecord(input);
  if (!isWorkflowRunRecord(record) || !recordStatuses.includes(record.status) || !Number.isFinite(Date.parse(record.createdAt))) throw new Error();
  return record;
}

/** Atomic record/index replacement; KEYS: record, created index, then succeeded/failed/waiting sets. */
export const REDIS_WORKFLOW_SAVE_SCRIPT = `
redis.call('SET', KEYS[1], ARGV[1])
redis.call('ZADD', KEYS[2], ARGV[2], ARGV[3])
for i = 3, 5 do redis.call('SREM', KEYS[i], ARGV[3]) end
redis.call('SADD', KEYS[tonumber(ARGV[4])], ARGV[3])
return 1`;
/** Compare exact prior bytes (ARGV[5]: presence, ARGV[6]: value) before the atomic replacement. */
export const REDIS_WORKFLOW_CAS_SCRIPT = `
local current = redis.call('GET', KEYS[1])
if (ARGV[5] == '0' and current ~= false) or (ARGV[5] == '1' and current ~= ARGV[6]) then return 0 end
${REDIS_WORKFLOW_SAVE_SCRIPT}`;

/** Redis workflow storage with atomic indexes; callers own the client and its lifecycle. */
export class RedisWorkflowRunStore implements WorkflowRunStore {
  private readonly client: RedisCommandClient;
  private readonly base: string;
  /** Prefix defaults to omega; workflow keys share a Redis Cluster hash slot for Lua writes. */
  constructor(options: { client: RedisCommandClient; prefix?: string }) {
    this.client = options.client;
    this.base = `${prefix(options.prefix)}:{workflow-runs}`;
  }
  private keys(id: string): string[] {
    return [`${this.base}:run:${digest(id)}`, `${this.base}:created`, ...statuses.map((status) => `${this.base}:status:${status}`)];
  }
  private async write(record: WorkflowRunRecord, expected?: string | null): Promise<boolean> {
    const result = await this.client.command(["EVAL", expected === undefined ? REDIS_WORKFLOW_SAVE_SCRIPT : REDIS_WORKFLOW_CAS_SCRIPT,
      "5", ...this.keys(record.id), JSON.stringify(record), String(Date.parse(record.createdAt)), digest(record.id),
      String(statuses.indexOf(indexStatus(record.status)) + 3), ...(expected === undefined ? [] : [expected === null ? "0" : "1", expected ?? ""])]);
    if (result !== 0 && result !== 1) throw new Error();
    return result === 1;
  }
  /** Replace a run and its status/creation indexes in one EVAL. */
  async save(input: WorkflowRunCreate): Promise<WorkflowRunRecord> {
    return guarded("save", async () => {
      const record = prepare(input);
      if (!await this.write(record)) throw new Error();
      return record;
    });
  }
  /** Read and normalize a stored record; absent or structurally invalid records return undefined. */
  async get(id: string): Promise<WorkflowRunRecord | undefined> {
    return guarded("get", async () => decode(await this.client.command(["GET", this.keys(id)[0]!])));
  }
  /** Read oldest first, optionally intersecting the creation index with one status set. */
  async list(status?: AgentWorkflowRunStatus): Promise<WorkflowRunRecord[]> {
    return guarded("list", async () => {
      if (status !== undefined && !recordStatuses.includes(status)) throw new Error();
      const ids = strings(await this.client.command(["ZRANGE", `${this.base}:created`, "0", "-1"]));
      const selected = status === undefined ? undefined : new Set(strings(await this.client.command(["SMEMBERS", `${this.base}:status:${indexStatus(status)}`])));
      const records: WorkflowRunRecord[] = [];
      for (const id of ids) {
        if (selected && !selected.has(id)) continue;
        if (!/^[a-f0-9]{64}$/.test(id)) throw new Error();
        const record = decode(await this.client.command(["GET", `${this.base}:run:${id}`]));
        if (record && (status === undefined || record.status === status)) records.push(record);
      }
      // Match PostgreSQL's text created_at ordering without truncating fractional seconds.
      return records.sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0)
        || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    });
  }
  /** Retry at most five snapshots; build may run again and must tolerate retries. Builder errors propagate. */
  async saveIf(id: string, build: (current: WorkflowRunRecord | undefined) => WorkflowRunCreate | undefined | Promise<WorkflowRunCreate | undefined>): Promise<WorkflowRunRecord | undefined> {
    for (let attempt = 0; attempt < 5; attempt++) {
      const raw = await guarded("saveIf", async () => text(await this.client.command(["GET", this.keys(id)[0]!])));
      const input = await build(await guarded("saveIf", () => decode(raw)));
      if (input === undefined) return undefined;
      const record = await guarded("saveIf", () => prepare(input));
      if (record.id !== id) throw new RedisStoreError("saveIf");
      if (await guarded("saveIf", () => this.write(record, raw))) return record;
    }
    throw new RedisStoreError("conflict");
  }
}

/** Redis conversation lists. Callers serialize each session and own the client's lifecycle. */
export class RedisThreadStore implements ThreadStore {
  private readonly client: RedisCommandClient;
  private readonly base: string;
  private readonly maxMessages: number | undefined;
  /** maxMessages is a non-negative integer limiting reads only; prefix defaults to omega. */
  constructor(options: { client: RedisCommandClient; prefix?: string; maxMessages?: number }) {
    this.client = options.client;
    this.base = `${prefix(options.prefix)}:thread`;
    this.maxMessages = options.maxMessages;
    if (this.maxMessages !== undefined && (!Number.isInteger(this.maxMessages) || this.maxMessages < 0)) throw new RangeError("maxMessages must be a non-negative integer");
  }
  /** Snapshot synchronously and append the complete JSON message batch with one RPUSH. */
  async append(sessionId: string, messages: readonly Message[]): Promise<void> {
    if (messages.length === 0) return;
    await guarded("append", async () => {
      const batch = messages.map((message) => JSON.stringify(message));
      const result = await this.client.command(["RPUSH", `${this.base}:${digest(sessionId)}`, ...batch]);
      if (typeof result !== "number" || !Number.isInteger(result) || result < batch.length) throw new Error();
    });
  }
  /** Read oldest first; after limiting to newest N, discard leading assistant messages. */
  async load(sessionId: string): Promise<Message[]> {
    return guarded("load", async () => {
      if (this.maxMessages === 0) return [];
      const start = this.maxMessages === undefined ? "0" : String(-this.maxMessages);
      const rows = strings(await this.client.command(["LRANGE", `${this.base}:${digest(sessionId)}`, start, "-1"]));
      const messages = rows.map((row) => JSON.parse(row) as Message);
      if (this.maxMessages !== undefined) while (messages[0]?.role === "assistant") messages.shift();
      return messages;
    });
  }
}
