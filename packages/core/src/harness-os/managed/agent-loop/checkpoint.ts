/**
 * Durable transcript checkpoint for turn-atomic crash resume.
 *
 * `OmegaRuntime.run` is an in-memory loop; the managed layer re-drives killed tasks. To reconcile,
 * the executor persists the growing `messages[]` transcript to the task's own sandbox workspace after
 * each MODEL TURN (the `onTurnCommitted` boundary). On a kill, `recover()` re-drives; the executor
 * loads this checkpoint and passes it as `RunInput.history`, so `run()` resumes AFTER the last
 * completed model turn — prior turns' tool calls are already resolved in the transcript and are NOT
 * re-executed. This reuses the exact workspace-survives-suspend precedent the managed sandbox already
 * relies on across an approval boundary and a reload.
 *
 * The write is atomic (temp file + rename) so a kill mid-write never corrupts the checkpoint. Read is
 * fail-soft: a missing/corrupt file yields `undefined` (the run starts from the task input's history),
 * never a throw — a resumable executor must not brick a task on a bad cache.
 */

import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";

import type { Message } from "../../../types.js";
import {
  normalizeSocietyReceiptCarry,
  societyReceiptCarryToJson,
  type SocietyReceiptCarry
} from "../../../society-receipt-carry.js";
import {
  OMEGA_MANAGED_ORGAN_ACTIVATION_RECEIPT_PROTOCOL,
  type ManagedOrganActivationReceipt
} from "../types.js";

/** Protocol tag stamped on the checkpoint so a format change is detectable, not silently misread. */
const CHECKPOINT_PROTOCOL = "omega-agent-loop-transcript/v1" as const;
const ORGAN_PROFILE_MAX_SLOTS = 32;
const ORGAN_PROFILE_MAX_EVENT_KINDS = 64;
const ORGAN_PROFILE_MAX_TEXT_BYTES = 256;
const PENDING_REASONING_MAX_CHARS = 256 * 1024;
const MEMBER_MODEL_ID_MAX_CHARS = 256;

/** Minimal secret-free state needed to continue one task-level activation receipt. */
export interface ManagedOrganActivationCheckpointAggregate {
  readonly profileId: string;
  readonly configuredSlots: readonly string[];
  readonly runtimeInstances: number;
  readonly observedEvents: readonly {
    readonly kind: string;
    readonly count: number;
  }[];
}

/**
 * `committed` follows the durable transcript. `ready` is a full snapshot including completed nested
 * segments whose enclosing tool journal has already started, so recovery either replays the journaled
 * result or fails closed rather than rerunning that nested work. `pending` is the full live snapshot
 * retained while approval is pending so denial can terminalize honestly.
 */
export interface ManagedOrganActivationCheckpointState {
  readonly committed: ManagedOrganActivationCheckpointAggregate;
  readonly ready?: ManagedOrganActivationCheckpointAggregate;
  readonly pending?: ManagedOrganActivationCheckpointAggregate;
}

/** Durable attribution for a task that attempted member-model work. */
export interface ManagedMemberModelCheckpointState {
  /** Distinguishes an attempt without an answer from a checkpoint without member activity. */
  readonly attempted: true;
  /** The most recent member response's provider and model identifiers, capped at 256 UTF-16 code units each. */
  readonly served?: { readonly providerId: string; readonly modelId: string };
  /** Value-free `served_model_mismatch` diagnostic of the most recent member response. */
  readonly servedModelMismatch?: true;
}

interface CheckpointFile {
  readonly protocol: typeof CHECKPOINT_PROTOCOL;
  /** Number of model turns committed into this transcript (diagnostic; the messages are authoritative). */
  readonly turns: number;
  readonly messages: readonly Message[];
  readonly pendingToolTurn?: TranscriptPendingToolTurn;
  readonly organActivation?: ManagedOrganActivationCheckpointState;
  /** Member-model attribution carried across drives; absent in legacy v1 checkpoints. */
  readonly memberModelAttribution?: ManagedMemberModelCheckpointState;
  /**
   * Criterion receipts the transcript above no longer contains, because a context-manager rewrite
   * (compact / freshStart) folded their tool messages into a prose summary. The transcript is NOT
   * append-only, so a checkpoint that carries only `messages` can be a checkpoint of a run whose own
   * failure receipts have been summarized away — and the run resumed from it then answers as if the
   * delegation had succeeded (GATE-CMP-022 round 7). Absent in v1 files written before that fix.
   */
  readonly receiptCarry?: JsonRecord;
}

/** A plain JSON object as it sits in the checkpoint file. Validated on read, never trusted. */
type JsonRecord = Record<string, unknown>;

/** Marker for a tool-bearing model turn suspended before approval could resolve. */
export interface TranscriptPendingToolTurn {
  readonly index: number;
  /** Bounded surfaced reasoning retained across an approval suspension; absent in legacy v1 files. */
  readonly reasoning?: string;
}

/** Validated checkpoint state. The legacy transcript reader projects only `messages` from this. */
export interface TranscriptCheckpointState {
  readonly turns: number;
  readonly messages: readonly Message[];
  readonly pendingToolTurn?: TranscriptPendingToolTurn;
  readonly organActivation?: ManagedOrganActivationCheckpointState;
  /** Member-model attribution carried across drives; absent in legacy v1 checkpoints. */
  readonly memberModelAttribution?: ManagedMemberModelCheckpointState;
  /** See {@link CheckpointFile.receiptCarry}. Hand back to `OmegaRuntimeRunOptions.receiptCarry`. */
  readonly receiptCarry?: SocietyReceiptCarry;
}

/** The checkpoint path inside the task workspace (survives suspend/reload like the managed sandbox). */
export function transcriptCheckpointPath(workspaceRootDir: string, scope?: string): string {
  if (scope === undefined) return path.join(workspaceRootDir, ".omega", "agent-loop.transcript.v1.json");
  const digest = createHash("sha256").update(scope).digest("hex");
  return path.join(workspaceRootDir, ".omega", "nested", `${digest}.transcript.v1.json`);
}

/**
 * Durably persist the transcript after a model turn. Atomic (temp + rename). Best-effort: a write
 * failure is swallowed (the coarse spine degrades to whole-turn restart, never a crash) — the caller
 * treats the checkpoint as an optimization over the task input's history, not a hard dependency.
 * @param memberModelAttribution - The latest member-model attribution, or omit to retain the prior value.
 */
export function writeTranscriptCheckpoint(
  workspaceRootDir: string,
  messages: readonly Message[],
  turns: number,
  scope?: string,
  organActivation?: ManagedOrganActivationCheckpointState,
  receiptCarry?: SocietyReceiptCarry,
  memberModelAttribution?: ManagedMemberModelCheckpointState
): void {
  // Carry omitted metadata forward so partial writes preserve the durable task state.
  const prior = organActivation === undefined || receiptCarry === undefined || memberModelAttribution === undefined
    ? readTranscriptCheckpointState(workspaceRootDir, scope)
    : undefined;
  const activation = organActivation ?? prior?.organActivation;
  const carry = receiptCarry ?? prior?.receiptCarry;
  const attribution = memberModelAttribution === undefined
    ? prior?.memberModelAttribution
    : normalizeMemberModelAttribution(memberModelAttribution);
  writeCheckpointFile(workspaceRootDir, {
    protocol: CHECKPOINT_PROTOCOL,
    turns,
    messages,
    ...(activation !== undefined ? { organActivation: activation } : {}),
    ...(carry !== undefined ? { receiptCarry: societyReceiptCarryToJson(carry) } : {}),
    ...(attribution !== undefined ? { memberModelAttribution: attribution } : {})
  }, scope);
}

/**
 * Persist an incomplete approval-bearing turn before suspension. This write is mandatory: without
 * it, recovery would ask the model to infer the action again after a human approved different bytes.
 * @param memberModelAttribution - The latest member-model attribution, or omit to retain the prior value.
 */
export function writePendingTranscriptCheckpoint(
  workspaceRootDir: string,
  messages: readonly Message[],
  index: number,
  scope?: string,
  organActivation?: ManagedOrganActivationCheckpointState,
  reasoning?: string,
  receiptCarry?: SocietyReceiptCarry,
  memberModelAttribution?: ManagedMemberModelCheckpointState
): void {
  if (!isPendingToolTranscript(messages) || !Number.isSafeInteger(index) || index < 0) {
    throw new TypeError("Pending tool checkpoint requires a valid turn index and tool-bearing assistant transcript.");
  }
  if (
    reasoning !== undefined &&
    (reasoning.length === 0 || reasoning.length > PENDING_REASONING_MAX_CHARS)
  ) {
    throw new TypeError("Pending tool checkpoint reasoning must be non-empty and bounded.");
  }
  const prior = organActivation === undefined || receiptCarry === undefined || memberModelAttribution === undefined
    ? readTranscriptCheckpointState(workspaceRootDir, scope)
    : undefined;
  const activation = organActivation ?? prior?.organActivation;
  const carry = receiptCarry ?? prior?.receiptCarry;
  const attribution = memberModelAttribution === undefined
    ? prior?.memberModelAttribution
    : normalizeMemberModelAttribution(memberModelAttribution);
  writeCheckpointFile(workspaceRootDir, {
    protocol: CHECKPOINT_PROTOCOL,
    turns: index,
    messages,
    pendingToolTurn: {
      index,
      ...(reasoning !== undefined ? { reasoning } : {})
    },
    ...(activation !== undefined ? { organActivation: activation } : {}),
    ...(carry !== undefined ? { receiptCarry: societyReceiptCarryToJson(carry) } : {}),
    ...(attribution !== undefined ? { memberModelAttribution: attribution } : {})
  }, scope, true);
}

/** Update only task-level activation state while preserving the transcript in the same checkpoint file. */
export function writeTranscriptCheckpointOrganActivation(
  workspaceRootDir: string,
  organActivation: ManagedOrganActivationCheckpointState
): void {
  const prior = readTranscriptCheckpointState(workspaceRootDir);
  writeCheckpointFile(workspaceRootDir, {
    protocol: CHECKPOINT_PROTOCOL,
    turns: prior?.turns ?? 0,
    messages: prior?.messages ?? [],
    ...(prior?.pendingToolTurn !== undefined ? { pendingToolTurn: prior.pendingToolTurn } : {}),
    // Carried forward, not dropped: this writer rebuilds the whole file from `prior`, so a field it
    // forgets is a field that ceases to exist on the next organ-activation write.
    ...(prior?.receiptCarry !== undefined
      ? { receiptCarry: societyReceiptCarryToJson(prior.receiptCarry) }
      : {}),
    ...(prior?.memberModelAttribution !== undefined ? { memberModelAttribution: prior.memberModelAttribution } : {}),
    organActivation
  });
}

function writeCheckpointFile(
  workspaceRootDir: string,
  payload: CheckpointFile,
  scope?: string,
  strict = false
): void {
  let tmp: string | undefined;
  try {
    const target = transcriptCheckpointPath(workspaceRootDir, scope);
    mkdirSync(path.dirname(target), { recursive: true });
    tmp = `${target}.tmp-${process.pid}`;
    writeFileSync(tmp, JSON.stringify(payload), "utf8");
    renameSync(tmp, target);
  } catch (error) {
    if (tmp !== undefined) {
      try {
        rmSync(tmp, { force: true });
      } catch {
        /* cleanup is best-effort */
      }
    }
    if (strict) {
      throw error;
    }
    /* best-effort: a failed checkpoint just forfeits mid-run resume for this turn, never the run */
  }
}

/**
 * Load a prior transcript checkpoint, or `undefined` when none exists / it is unreadable / it is the
 * wrong protocol. Never throws — a resumable executor must not brick on a bad cache.
 */
export function readTranscriptCheckpoint(workspaceRootDir: string, scope?: string): readonly Message[] | undefined {
  return readTranscriptCheckpointState(workspaceRootDir, scope)?.messages;
}

/** Load the transcript and independently validated checkpoint metadata without throwing. */
export function readTranscriptCheckpointState(
  workspaceRootDir: string,
  scope?: string
): TranscriptCheckpointState | undefined {
  try {
    const raw = readFileSync(transcriptCheckpointPath(workspaceRootDir, scope), "utf8");
    const parsed = JSON.parse(raw) as Partial<CheckpointFile>;
    if (parsed.protocol !== CHECKPOINT_PROTOCOL || !Array.isArray(parsed.messages)) {
      return undefined;
    }
    const pendingToolTurn = normalizePendingToolTurn(parsed.pendingToolTurn, parsed.messages as readonly Message[]);
    if (parsed.pendingToolTurn !== undefined && pendingToolTurn === undefined) {
      return undefined;
    }
    const organActivation = normalizeOrganActivationCheckpointState(parsed.organActivation);
    const receiptCarry = normalizeSocietyReceiptCarry(parsed.receiptCarry);
    const memberModelAttribution = normalizeMemberModelAttribution(parsed.memberModelAttribution);
    return {
      turns: Number.isSafeInteger(parsed.turns) && (parsed.turns ?? -1) >= 0 ? parsed.turns! : 0,
      messages: parsed.messages as readonly Message[],
      ...(pendingToolTurn !== undefined ? { pendingToolTurn } : {}),
      ...(organActivation !== undefined ? { organActivation } : {}),
      ...(receiptCarry !== undefined ? { receiptCarry } : {}),
      ...(memberModelAttribution !== undefined ? { memberModelAttribution } : {})
    };
  } catch {
    return undefined;
  }
}

function normalizeMemberModelAttribution(value: unknown): ManagedMemberModelCheckpointState | undefined {
  if (!isRecord(value) || value["attempted"] !== true) return undefined;
  const served = value["served"];
  if (!isRecord(served)) return { attempted: true };
  const providerId = boundedMemberModelId(served["providerId"]);
  const modelId = boundedMemberModelId(served["modelId"]);
  return providerId !== undefined && modelId !== undefined
    ? {
        attempted: true,
        served: { providerId, modelId },
        ...(value["servedModelMismatch"] === true ? { servedModelMismatch: true } : {})
      }
    : { attempted: true };
}

function boundedMemberModelId(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 && value.length <= MEMBER_MODEL_ID_MAX_CHARS &&
    value === value.trim() && !/[\u0000-\u001f\u007f]/u.test(value)
    ? value
    : undefined;
}

function normalizePendingToolTurn(
  value: unknown,
  messages: readonly Message[]
): TranscriptPendingToolTurn | undefined {
  if (!isRecord(value) || !Number.isSafeInteger(value["index"]) || (value["index"] as number) < 0) {
    return undefined;
  }
  const reasoning = value["reasoning"];
  if (
    reasoning !== undefined &&
    (typeof reasoning !== "string" || reasoning.length === 0 || reasoning.length > PENDING_REASONING_MAX_CHARS)
  ) {
    return undefined;
  }
  return isPendingToolTranscript(messages)
    ? {
        index: value["index"] as number,
        ...(reasoning !== undefined ? { reasoning } : {})
      }
    : undefined;
}

function isPendingToolTranscript(messages: readonly Message[]): boolean {
  const assistant = messages.at(-1);
  return assistant?.role === "assistant" &&
    Array.isArray(assistant.toolCalls) &&
    assistant.toolCalls.length > 0;
}

/** Derive the public task-bound receipt from the minimal checkpoint aggregate. */
export function createManagedOrganActivationReceipt(
  identity: {
    readonly taskId: string;
    readonly agentId: string;
    readonly treeId: string;
    readonly nodeId: string;
  },
  aggregate: ManagedOrganActivationCheckpointAggregate
): ManagedOrganActivationReceipt {
  const observedEvents = aggregate.observedEvents
    .map((event) => ({ kind: event.kind, count: event.count }))
    .sort((left, right) => left.kind.localeCompare(right.kind));
  const body = {
    protocol: OMEGA_MANAGED_ORGAN_ACTIVATION_RECEIPT_PROTOCOL,
    taskId: identity.taskId,
    agentId: identity.agentId,
    treeId: identity.treeId,
    nodeId: identity.nodeId,
    profileId: aggregate.profileId,
    configuredSlots: [...aggregate.configuredSlots].sort(),
    runtimeInstances: aggregate.runtimeInstances,
    observedEventCount: observedEvents.reduce((sum, event) => sum + event.count, 0),
    observedEvents
  } satisfies Omit<ManagedOrganActivationReceipt, "fingerprint">;
  return {
    ...body,
    fingerprint: {
      algorithm: "sha256",
      hash: createHash("sha256").update(JSON.stringify(body)).digest("hex")
    }
  };
}

function normalizeOrganActivationCheckpointState(
  value: unknown
): ManagedOrganActivationCheckpointState | undefined {
  if (!isRecord(value)) return undefined;
  const committed = normalizeOrganActivationAggregate(value["committed"]);
  if (committed === undefined) return undefined;
  const candidateReady = normalizeOrganActivationAggregate(value["ready"]);
  const ready = candidateReady !== undefined &&
    sameAggregateIdentity(committed, candidateReady) &&
    containsAggregate(candidateReady, committed)
    ? candidateReady
    : undefined;
  const pending = normalizeOrganActivationAggregate(value["pending"]);
  return {
    committed,
    ...(ready !== undefined ? { ready } : {}),
    ...(pending !== undefined &&
      sameAggregateIdentity(ready ?? committed, pending) &&
      containsAggregate(pending, ready ?? committed)
      ? { pending }
      : {})
  };
}

function normalizeOrganActivationAggregate(
  value: unknown
): ManagedOrganActivationCheckpointAggregate | undefined {
  if (!isRecord(value)) return undefined;
  const profileId = boundedAggregateText(value["profileId"]);
  const configuredSlots = boundedUniqueTextArray(value["configuredSlots"], ORGAN_PROFILE_MAX_SLOTS);
  const runtimeInstances = value["runtimeInstances"];
  const rawEvents = value["observedEvents"];
  if (
    profileId === undefined ||
    configuredSlots === undefined ||
    !Number.isSafeInteger(runtimeInstances) ||
    (runtimeInstances as number) < 0 ||
    !Array.isArray(rawEvents) ||
    rawEvents.length > ORGAN_PROFILE_MAX_EVENT_KINDS
  ) {
    return undefined;
  }
  const observedEvents: Array<{ kind: string; count: number }> = [];
  const kinds = new Set<string>();
  let total = 0;
  for (const rawEvent of rawEvents) {
    if (!isRecord(rawEvent)) return undefined;
    const kind = boundedAggregateText(rawEvent["kind"]);
    const count = rawEvent["count"];
    if (
      kind === undefined ||
      kinds.has(kind) ||
      !Number.isSafeInteger(count) ||
      (count as number) < 1 ||
      total > Number.MAX_SAFE_INTEGER - (count as number)
    ) {
      return undefined;
    }
    kinds.add(kind);
    total += count as number;
    observedEvents.push({ kind, count: count as number });
  }
  observedEvents.sort((left, right) => left.kind.localeCompare(right.kind));
  return { profileId, configuredSlots, runtimeInstances: runtimeInstances as number, observedEvents };
}

function boundedUniqueTextArray(value: unknown, maxItems: number): string[] | undefined {
  if (!Array.isArray(value) || value.length === 0 || value.length > maxItems) return undefined;
  const normalized: string[] = [];
  for (const item of value) {
    const text = boundedAggregateText(item);
    if (text === undefined) return undefined;
    normalized.push(text);
  }
  if (new Set(normalized).size !== normalized.length) return undefined;
  return normalized.sort();
}

function boundedAggregateText(value: unknown): string | undefined {
  return typeof value === "string" &&
    value.length > 0 &&
    value === value.trim() &&
    !/[\u0000-\u001f\u007f]/u.test(value) &&
    Buffer.byteLength(value, "utf8") <= ORGAN_PROFILE_MAX_TEXT_BYTES
    ? value
    : undefined;
}

function sameAggregateIdentity(
  left: ManagedOrganActivationCheckpointAggregate,
  right: ManagedOrganActivationCheckpointAggregate
): boolean {
  return left.profileId === right.profileId &&
    left.configuredSlots.length === right.configuredSlots.length &&
    left.configuredSlots.every((slot, index) => slot === right.configuredSlots[index]);
}

function containsAggregate(
  candidate: ManagedOrganActivationCheckpointAggregate,
  baseline: ManagedOrganActivationCheckpointAggregate
): boolean {
  if (candidate.runtimeInstances < baseline.runtimeInstances) return false;
  const counts = new Map(candidate.observedEvents.map((event) => [event.kind, event.count]));
  return baseline.observedEvents.every((event) => (counts.get(event.kind) ?? 0) >= event.count);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Remove the checkpoint (best-effort) — called once the task reaches a terminal outcome. */
export function clearTranscriptCheckpoint(workspaceRootDir: string): void {
  try {
    rmSync(transcriptCheckpointPath(workspaceRootDir), { force: true });
  } catch {
    /* best-effort */
  }
}
