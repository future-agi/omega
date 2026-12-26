/**
 * The tool journal for a graph workflow `tool` node. It writes the same records an agent-step tool call does
 * (`started`, then `succeeded` or `failed`), under the same key function and run identity, so a resume that reaches a
 * tool node again replays a succeeded result and refuses a started or failed record of a tool that may not repeat,
 * with the message agent-step calls give. A tool that is read-only or declares itself idempotent runs again without
 * journaling.
 *
 * A call that pauses with `workflowInterrupt()` is not an outcome. A resume lands in a later superstep, and workflow.ts
 * runs it under the journal slot the pause carries on its waiting record, so the pause is journaled as one record: a
 * `failed` record marked `workflowToolNodePause` (with the interrupt's index and resume key, never its payload or
 * answers) and the node instance it belongs to. The resumed call claims that record again by compare-and-swap on its
 * claim id (`journalReclaimOf`, checked by the store), only as the same instance, and its outcome replaces the pause: a
 * resume is neither refused as indeterminate nor leaves a second record, and a second concurrent resume is refused.
 * The claim names the id the resumed checkpoint's waiting record carries, so a checkpoint whose pause has already been
 * claimed, or one written without that id, is refused like any other failed record of a tool that may not repeat.
 *
 * A record is keyed by the journal's run id and a step id over the workflow's own run lineage (the id a run stores
 * in its checkpoints, so every resume of it shares it), the node, the superstep and the retry attempt.
 */
import { createHash } from "node:crypto";
import path from "node:path";
import type {
  OmegaDurableTaskJournalFilter,
  OmegaDurableTaskJournalRecord,
  OmegaDurableTaskJournalRecordInput,
  OmegaDurableTaskJournalStore
} from "./durable-task-journal-store.js";
import { FileOmegaDurableTaskJournalStore } from "./durable-task-journal-store.js";
import { createId } from "./id.js";
import type { RuntimeToolJournalStepIdentity } from "./runtime-tool-journal.js";
import {
  runtimeToolJournalEntryForRun,
  runtimeToolJournalIdempotencyKey,
  runtimeToolJournalTenancy,
  withRuntimeToolJournalTenancy
} from "./runtime-tool-journal-tenancy.js";
import { setWorkflowInterruptClaim, workflowInterruptOf } from "./workflow-tool-interrupt.js";
import { isOrUndetermined, toolAnnotation } from "./tool-annotation-reads.js";
import type { JsonObject, JsonValue, RunInput, RuntimeJournalOptions, ToolDefinition, ToolResult } from "./types.js";

export const OMEGA_WORKFLOW_TOOL_NODE_JOURNAL_STEP_PROTOCOL = "omega-workflow-tool-node-journal-step/v1" as const;
const WARNED = Symbol.for("omega.workflowToolJournalWarned");

/** Where a tool node runs: enough to key its journal step. */
export interface WorkflowToolNodeJournalSlot {
  readonly lineage: string;
  readonly workflowId: string;
  readonly nodeId: string;
  readonly superstep: number;
  readonly attempt: number;
  /** The claim id of the pause this resume answers: the id its checkpoint's waiting record carries. */
  readonly reclaimOf?: string;
  /** For a copy of a step in a run from before 1.13.2: the step, under whose name all its copies shared one record, and how many they are. */
  readonly shared?: { readonly nodeId: string; readonly copies: number };
}

/** Warns once per process, without any value, that tool calls re-run on resume. */
export function warnWorkflowToolJournalAbsent(): void {
  const holder = globalThis as unknown as Record<symbol, unknown>;
  if (holder[WARNED] === true) return;
  holder[WARNED] = true;
  process.emitWarning("tool calls re-run on resume: no durable tool journal", { code: "OMEGA_WORKFLOW_TOOL_JOURNAL_ABSENT" });
}

/** Runs whose id begins so keep the calls of each copy of a step apart (a Send starts one step several times). */
const COPIES_APART = "workflow_lineage_v2";

/** Whether the run is from before 1.13.2: the copies of a step shared one key then. */
export function sharesCopyKeys(lineage: string): boolean {
  return !lineage.startsWith(`${COPIES_APART}_`);
}

/** A fresh run lineage id: stored in the run's checkpoints, so each resume of the run keys its tool nodes alike. */
export function newWorkflowToolJournalLineage(): string {
  return createId(COPIES_APART);
}

/** The journal on a file beside `filePath` for a durable run store, or undefined. */
export function fileWorkflowToolJournal(filePath: string, runId: string): RuntimeJournalOptions {
  return { store: new FileOmegaDurableTaskJournalStore(`${filePath}.tool-journal.json`), runId };
}

/** Brands a SQLite run store and reads the database path it was opened with (`undefined` for an in-memory database). */
export const SQLITE_WORKFLOW_RUN_STORE_PATH = Symbol.for("omega.workflowRunStore.sqliteDatabasePath");

/**
 * The journal on the SQLite database a run store was opened with: a table beside the runs, in the same file. The
 * journal store opens its own connection on first use, so this stays synchronous; SQLite serializes the two
 * connections' writes (WAL mode and a busy timeout), and the table setup is idempotent.
 */
export function sqliteWorkflowToolJournal(databasePath: string, runId: string): RuntimeJournalOptions {
  const file = path.resolve(databasePath);
  let opened: Promise<OmegaDurableTaskJournalStore> | undefined;
  const open = () => opened ??= import("./sqlite.js").then(({ SqliteOmegaDurableTaskJournalStore }) => SqliteOmegaDurableTaskJournalStore.open(file));
  const store: OmegaDurableTaskJournalStore = {
    save: async (input: OmegaDurableTaskJournalRecordInput | OmegaDurableTaskJournalRecord) => (await open()).save(input),
    get: async (idempotencyKey: string) => (await open()).get(idempotencyKey),
    list: async (filter?: OmegaDurableTaskJournalFilter) => (await open()).list(filter)
  };
  return { store, runId };
}

function stableJson(value: JsonValue): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableJson(value[key] ?? null)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function slotIdentity(slot: WorkflowToolNodeJournalSlot, tool: string): RuntimeToolJournalStepIdentity {
  const input: JsonObject = {
    protocol: OMEGA_WORKFLOW_TOOL_NODE_JOURNAL_STEP_PROTOCOL,
    name: tool,
    workflowId: slot.workflowId,
    lineage: slot.lineage,
    nodeId: slot.nodeId,
    superstep: slot.superstep,
    attempt: slot.attempt
  };
  const fingerprint = createHash("sha256").update(stableJson(input)).digest("hex");
  return {
    stepId: `tool-node-${fingerprint}`,
    fingerprint,
    occurrence: 1,
    input,
    metadata: { protocol: OMEGA_WORKFLOW_TOOL_NODE_JOURNAL_STEP_PROTOCOL, fingerprint, occurrence: 1, workflowNodeId: slot.nodeId }
  };
}

export interface WorkflowToolNodeJournalHooks {
  /** Traces a refusal or a replay (the caller's `tool.finished`/`tool.replayed` events). */
  readonly refused: (fields: JsonObject) => Promise<unknown> | void;
  readonly replayed: (fields: JsonObject) => Promise<unknown> | void;
}

/** The slot of the step, or why nobody can say what this copy of it had done. */
async function ownSlot(
  { shared, ...slot }: WorkflowToolNodeJournalSlot, mayRepeat: boolean, toolName: string,
  recordOf: (slot: WorkflowToolNodeJournalSlot) => Promise<OmegaDurableTaskJournalRecord | undefined>
): Promise<WorkflowToolNodeJournalSlot> {
  if (shared === undefined) return slot;
  const together = { ...slot, nodeId: shared.nodeId };
  const record = await recordOf(together);
  if (record === undefined || mayRepeat || await recordOf(slot) !== undefined) return slot; // nothing had begun, or since then under its own key
  const isItsPause = record.metadata?.workflowToolNodePause === true && record.metadata.journalClaimId === slot.reclaimOf;
  if (shared.copies === 1 || isItsPause) return together;
  throw new Error(
    `This step was started ${shared.copies} times by a version of Omega before 1.13.2, which kept one record for all of them. ` +
    `A call of ${toolName} is ${record.status} there, and nobody can say whose it was. Look at what was done, then start a new run for the rest.`
  );
}

/**
 * Runs `execute` for a tool node under the journal. A succeeded record replays its result; a started or failed one is
 * refused unless the tool may repeat; otherwise a `started` record is written first and the outcome after.
 */
export async function runWorkflowToolNodeJournaled(input: {
  readonly journal: RuntimeJournalOptions;
  readonly slot: WorkflowToolNodeJournalSlot;
  readonly tool: ToolDefinition | undefined;
  readonly toolName: string;
  readonly callId: string;
  readonly runInput: Pick<RunInput, "orgId" | "userId" | "workspaceId" | "sessionId">;
  readonly hooks: WorkflowToolNodeJournalHooks;
  readonly execute: () => Promise<ToolResult>;
}): Promise<ToolResult> {
  const { journal, tool, toolName, callId, hooks } = input;
  if (tool === undefined) return input.execute();
  const store = journal.store as OmegaDurableTaskJournalStore;
  const taskId = journal.runId;
  const epochId = journal.epochId ?? "runtime";
  const mayRepeat = (toolAnnotation(tool, "readOnly") === true || toolAnnotation(tool, "idempotent") === true) &&
    !isOrUndetermined(toolAnnotation(tool, "idempotent"), false);
  const slot = await ownSlot(input.slot, mayRepeat, toolName, async (at) => {
    const { stepId, tenancy } = withRuntimeToolJournalTenancy(slotIdentity(at, toolName), runtimeToolJournalTenancy(input.runInput));
    return store.get(runtimeToolJournalIdempotencyKey({ taskId, epochId, stepId }, tenancy));
  });
  const identity = withRuntimeToolJournalTenancy(slotIdentity(slot, toolName), runtimeToolJournalTenancy(input.runInput));
  const idempotencyKey = runtimeToolJournalIdempotencyKey({ taskId, epochId, stepId: identity.stepId }, identity.tenancy);
  const existing: OmegaDurableTaskJournalRecord | undefined = await runtimeToolJournalEntryForRun({
    entry: await store.get(idempotencyKey), identity, taskId, epochId, idempotencyKey,
    refused: (fields) => hooks.refused({ callId, ...fields })
  });
  const mediaNotPersisted = existing?.metadata?.toolResultMediaNotPersisted === true;
  if (existing?.status === "succeeded" && !mediaNotPersisted) {
    await hooks.replayed({ callId, idempotencyKey, taskId, epochId, journalStepId: existing.stepId });
    return {
      id: callId, name: toolName, ok: true, content: (existing.result ?? null) as JsonValue,
      metadata: { replayed: true, idempotencyKey, journalStepId: existing.stepId }
    };
  }
  // Only our own pause mark lets a resumed call claim its failed record again; any other failed record stays refused. An
  // instance (a Send's own node id) claims only its own pause, and only from the checkpoint that holds that pause: the
  // claim id on the checkpoint must be the one on the stored record.
  const pausedRecord = existing?.status === "failed" && existing.metadata?.workflowToolNodePause === true &&
    existing.metadata.workflowToolNodeInstance === slot.nodeId && typeof existing.metadata.journalClaimId === "string" &&
    slot.reclaimOf === existing.metadata.journalClaimId;
  if (existing !== undefined && !pausedRecord) {
    if (mayRepeat) return input.execute(); // runs again, and writes nothing: the record stays as it is
    await hooks.refused({ callId, ok: false, journalReplayBlocked: true, journalStatus: existing.status, idempotencyKey, journalStepId: existing.stepId });
    throw new Error(
      mediaNotPersisted
        ? `Durable tool step ${existing.stepId} previously succeeded with tool-result media that was intentionally not persisted; replay or re-execution could duplicate an effect.`
        : `Durable tool step ${existing.stepId} (workflow step "${slot.nodeId}", tool "${toolName}") is ${existing.status}; its external effect is indeterminate, so Omega will not execute it again. Check whether the call took effect. If it may run again, go on from this run's last checkpoint, which calls the tool again: under omega serve and omega dev fork it, in your own program pass that checkpoint to app.resumeWorkflow.`
    );
  }
  const record = { taskId, epochId, stepId: identity.stepId, idempotencyKey, stepKind: "activity" as const, input: identity.input };
  const claimId = createId("journal-claim");
  // A concurrent resume that claims the same step first makes this save throw: the tool does not run twice.
  await store.save({
    ...record, status: "started",
    metadata: { ...identity.metadata, journalClaimId: claimId, ...(pausedRecord ? { journalReclaimOf: slot.reclaimOf! } : {}) }
  });
  let result: ToolResult;
  try {
    result = await input.execute();
  } catch (error) {
    const pause = workflowInterruptOf(error);
    if (pause !== undefined) {
      // Bounded by construction: the index and key only. The payload and answers live on the run's waiting step.
      await store.save({
        ...record, status: "failed", error: "Tool node paused.",
        metadata: {
          ...identity.metadata, journalClaimId: claimId, workflowToolNodePause: true, workflowToolNodeInstance: slot.nodeId,
          workflowToolNodeInterrupt: { index: pause.index, ...(pause.resumeKey.length <= 512 ? { resumeKey: pause.resumeKey } : {}) }
        }
      });
      setWorkflowInterruptClaim(error, claimId);
      throw error;
    }
    await store.save({ ...record, status: "failed", error: "Tool node threw.", metadata: { ...identity.metadata, journalClaimId: claimId } });
    throw error;
  }
  const hasMedia = result.media !== undefined && result.media.length > 0;
  if (result.ok) {
    await store.save({
      ...record, status: "succeeded", result: result.content as JsonValue,
      metadata: { ...identity.metadata, journalClaimId: claimId, ...(hasMedia ? { toolResultMediaNotPersisted: true } : {}) }
    });
  } else {
    await store.save({ ...record, status: "failed", error: "Tool returned an error.", metadata: { ...identity.metadata, journalClaimId: claimId } });
  }
  return result;
}
