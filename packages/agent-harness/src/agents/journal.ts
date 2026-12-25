import { rm } from "node:fs/promises";
import {
  createOmegaDurableTaskJournalRecord, filterOmegaDurableTaskJournalRecords, mergeOmegaDurableTaskJournalRecord, normalizeOmegaDurableTaskJournalRecord,
  omegaDurableTaskJournalRecordToJson,
  type JsonObject, type OmegaDurableTaskJournalFilter, type OmegaDurableTaskJournalRecord, type OmegaDurableTaskJournalRecordInput, type OmegaDurableTaskJournalStore
} from "@omega/core";
import { readStateFile, writeStateFile, type SessionPaths } from "./session-store.js";
import type { OmegaAgentSessionErrorCode } from "./session-errors.js";

const PROTOCOL = "omega-agents-journal/v1";
/** Most journaled steps; one turn holds at most maxToolCalls (<= 1000) calls. */
const MAX_RECORDS = 1000;
type Refuse = (code: OmegaAgentSessionErrorCode, problem: string) => never;

/** Tool name of a runtime journal step (`omega-runtime-tool-journal-step/v1` input). */
export function journalStepTool(record: Pick<OmegaDurableTaskJournalRecordInput, "input">): string | undefined {
  const input = record.input as JsonObject | undefined;
  return typeof input?.name === "string" ? input.name : undefined;
}

/**
 * The one label for a journaled step, used by refusals, session snapshots and `reconcile` alike: tool name, its
 * arguments (bounded) and what is known. A succeeded step of an uncommitted turn is named too: its effect
 * happened but is not in the conversation.
 */
export function uncertainLabel(record: OmegaDurableTaskJournalRecord): string {
  const input = record.input as JsonObject | undefined;
  // Core marks a step canceled after its claim but before the tool body: known not to have run.
  const known = record.status === "succeeded" ? "succeeded, not in the conversation"
    : record.metadata?.runtimeAbortedBeforeExecution === true ? "canceled before it ran" : toolReturnedFailure(record) ? "failed, not in the conversation" : `${record.status}, outcome unknown`;
  // The step id (a digest of the tool and its full arguments, plus the occurrence) keeps two effects apart.
  const step = record.stepId.replace(/^tool-([0-9a-f]{12})[0-9a-f]*-(\d+)$/, "$1#$2");
  return `${journalStepTool(record) ?? "tool"} ${JSON.stringify(input?.arguments ?? {}).slice(0, 200)} [${known}] step ${step.slice(0, 40)}`;
}

/** Labels of every step of the turn a dead run left: its effects are not in the committed conversation. */
export async function deadTurnLabels(paths: SessionPaths, maxBytes: number): Promise<string[]> {
  try {
    const records = await readJournalRecords(paths, maxBytes, (code, problem) => { throw new Error(`${code}: ${problem}`); });
    return [...new Set([...records.values()].map(uncertainLabel))].slice(0, 100);
  } catch (error) { return [`run journal unreadable (${error instanceof Error ? error.message : String(error)})`.slice(0, 300)]; }
}

/**
 * The run's effect journal for core's runtime (`OmegaRuntimeRunOptions.journal`), kept in the session directory.
 * Core writes `started` before a tool body and its outcome after it; on a resumed turn it replays a step whose
 * tool returned, good or bad, and refuses one that only `started` (its effect is unknown). Read-class steps are not stored, so a
 * resumed turn simply reads again. It holds only the current, uncommitted turn: a committed turn's results
 * are in the conversation, so `clear()` runs at every turn boundary.
 *
 * Link-free, size-capped reads; crash-safe writes (temp file, fsync, rename). One run holds the session's
 * process claim, and saves within it are serialized.
 */
export class RunJournal implements OmegaDurableTaskJournalStore {
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly paths: SessionPaths, private readonly reads: (tool: string) => boolean, private readonly maxBytes: number, private readonly refuse: Refuse) {}

  save(input: OmegaDurableTaskJournalRecordInput | OmegaDurableTaskJournalRecord): Promise<OmegaDurableTaskJournalRecord> {
    const tool = journalStepTool(input);
    if (tool !== undefined && this.reads(tool)) return Promise.resolve(createOmegaDurableTaskJournalRecord(input));
    return this.serial(async () => {
      const records = await this.records();
      const record = normalizeOmegaDurableTaskJournalRecord(input);
      const next = mergeOmegaDurableTaskJournalRecord(records.get(record.idempotencyKey), record);
      records.set(next.idempotencyKey, next);
      if (records.size > MAX_RECORDS) this.refuse("limit", `the run journal would hold more than ${MAX_RECORDS} steps`);
      const serialized = JSON.stringify({ protocol: PROTOCOL, records: [...records.values()].map(omegaDurableTaskJournalRecordToJson) });
      if (Buffer.byteLength(serialized) > this.maxBytes) this.refuse("limit", `the run journal would be ${Buffer.byteLength(serialized)} bytes, above maxSessionBytes ${this.maxBytes}`);
      writeStateFile(this.paths.journal, serialized);
      return next;
    });
  }

  async get(idempotencyKey: string): Promise<OmegaDurableTaskJournalRecord | undefined> {
    return this.serial(async () => (await this.records()).get(idempotencyKey));
  }

  async list(filter?: OmegaDurableTaskJournalFilter): Promise<OmegaDurableTaskJournalRecord[]> {
    return this.serial(async () => filterOmegaDurableTaskJournalRecords([...(await this.records()).values()], filter));
  }

  /** Steps whose effect is unknown: started, never settled. */
  async uncertain(): Promise<OmegaDurableTaskJournalRecord[]> {
    return (await this.list()).filter((record) => record.status !== "succeeded" && !toolReturnedFailure(record) && !askSuspended(record)); // an ask that paused itself at an asked agent's approval has a known outcome: it runs again on resume
  }

  /** Forget every step (a turn was committed, or a run finished or was reconciled). */
  clear(): Promise<void> {
    return this.serial(() => rm(this.paths.journal, { force: true }));
  }

  private serial<T>(work: () => Promise<T>): Promise<T> {
    const next = this.queue.then(work, work);
    this.queue = next.catch(() => undefined);
    return next;
  }

  private async records(): Promise<Map<string, OmegaDurableTaskJournalRecord>> {
    return readJournalRecords(this.paths, this.maxBytes, this.refuse);
  }
}

/** Every stored step, validated; an absent journal is empty. Used by a run and by a later open or reconcile. */
export async function readJournalRecords(paths: SessionPaths, maxBytes: number, refuse: Refuse): Promise<Map<string, OmegaDurableTaskJournalRecord>> {
  const read = await readStateFile(paths.journal, maxBytes, refuse);
  const records = new Map<string, OmegaDurableTaskJournalRecord>();
  if (read === undefined) return records;
  const value = read.value as { protocol?: unknown; records?: unknown } | null;
  if (value?.protocol !== PROTOCOL || !Array.isArray(value.records) || value.records.length > MAX_RECORDS) refuse("corrupt", `${paths.journal} is not a run journal`);
  for (const item of value!.records as unknown[]) {
    let record: OmegaDurableTaskJournalRecord;
    try { record = normalizeOmegaDurableTaskJournalRecord(item as OmegaDurableTaskJournalRecordInput); }
    catch (error) { return refuse("corrupt", `${paths.journal} holds an invalid step (${error instanceof Error ? error.message : String(error)})`); }
    if (records.has(record.idempotencyKey)) refuse("corrupt", `${paths.journal} repeats a step`);
    records.set(record.idempotencyKey, record);
  }
  return records;
}

// An ask whose asked agent waits on an approval (ask-agents.ts): core settles its claim as failed with the ask's suspension
// state, and the resume runs it again with that state. Appended so the line numbers above stay put.
import { OMEGA_ASK_AGENT_SUSPENSION_PROTOCOL } from "@omega/core";
function askSuspended(record: OmegaDurableTaskJournalRecord): boolean {
  const metadata = record.metadata;
  const state: unknown = metadata !== undefined && Object.hasOwn(metadata, "toolSuspension") ? metadata.toolSuspension : undefined;
  return record.status === "failed" && state !== null && typeof state === "object" && Object.hasOwn(state, "protocol") &&
    (state as Record<string, unknown>).protocol === OMEGA_ASK_AGENT_SUSPENSION_PROTOCOL;
}
/** A failure the tool returned: core saved it and gives it to the model again on resume, so its outcome is known. */
function toolReturnedFailure(record: OmegaDurableTaskJournalRecord): boolean {
  return record.status === "failed" && record.metadata !== undefined && Object.hasOwn(record.metadata, "toolReturnedFailure") &&
    record.metadata.toolReturnedFailure === true;
}
