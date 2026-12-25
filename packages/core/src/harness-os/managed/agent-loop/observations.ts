/**
 * ONE emission seam for managed runtime observability — the event spine every narrating surface reads.
 *
 * The canonical runtime already narrates itself richly: {@link TraceEventKind} declares 103 kinds (model
 * requested/responded, tool started/finished, approval requested/resolved, memory recalled/written, context
 * rot, syscall authorized, society formed/decided, budget blocked/warned, verifier refuted/accepted).
 * Until this module existed, a managed host had exactly two choices — pass a raw `TraceSink` and receive
 * UNATTRIBUTED events with no bound on volume and no redaction of payload bodies, or (what every host
 * actually did) pass nothing and let the executor default to an in-memory sink that is discarded when the
 * drive returns. A declared hook that never dispatches is worse than an absent one: it makes an
 * observability claim the product cannot honour.
 *
 * This module closes that with ONE projection — not one per surface:
 *
 *   raw TraceEvent  →  attributed (task/agent/process/owner/workspace)
 *                   →  correlated (callId + redacted tool target, in the ENVELOPE)
 *                   →  classified (show / show-degraded / internal / sensitive)
 *                   →  redacted   (the SAME activity redactor the durable step feed uses)
 *                   →  bounded    (kind-aware event caps + per-event byte cap, both honest about drops)
 *                   →  ordered    (per-drive `seq`, causal, preserved by both dispatch modes)
 *                   →  ManagedRuntimeObservation  →  the host's single sink.
 *
 * Every managed surface that runs the loop (chat, scheduled trigger, channel/email, society worker,
 * direct API) goes through {@link createAgentLoopExecutor}, so wiring the sink once covers all of them.
 *
 * ## Invariants
 *
 * 1. **Observation never alters a governed outcome.** Every entry point swallows sink and serializer
 *    failures. A drive cannot fail because its telemetry failed.
 * 2. **Observation never widens what a payload discloses.** The projection reuses
 *    {@link redactActivityPayload} — the same key denylist, secret/PII scan and URL reduction that keep
 *    credentials and private form input out of the durable step feed — and then caps bytes.
 * 3. **Observation is bounded by construction.** A runaway drive cannot grow the host's log without
 *    limit, and TOKEN traffic cannot evict the semantic events narration is made of: bulk kinds draw from
 *    their own budget. Every drop is counted and reported; a stream that quietly loses events is a new lie.
 * 4. **Observation never stalls the drive.** `seq` is stamped synchronously (so causal order is fixed at
 *    the emission point), but a host may choose deferred delivery so a slow sink pays its own latency.
 */

import type { JsonObject, JsonValue, TraceEvent, TraceEventKind, TraceSink } from "../../../types.js";
import { createId } from "../../../id.js";
import { ownField } from "../../../own-fields.js";
import { redactActivityPayload } from "./activity.js";
import { readGatewayAdmissionRefusal } from "../../../gateway-admission-refusal.js";
import {
  classifyManagedObservationKind,
  isBulkObservationKind,
  type ManagedObservationClass
} from "./observation-kinds.js";
import type { ManagedTaskExecutionContext } from "../types.js";

/** Stable protocol id carried by every observation so a reader can version the envelope. */
export const OMEGA_MANAGED_RUNTIME_OBSERVATION_PROTOCOL = "omega-managed-runtime-observation/v1";

/** Payload protocol of the honest overflow report emitted when a cap drops events. */
export const OMEGA_MANAGED_OBSERVATION_OVERFLOW_PROTOCOL = "omega-managed-observation-overflow/v1";

/** Default per-drive cap for SEMANTIC (non-bulk) events. Past this the sink counts drops instead of emitting. */
export const MANAGED_OBSERVATION_DEFAULT_MAX_EVENTS = 2_000;

/**
 * Default per-drive cap for BULK (token-stream) events, held SEPARATELY from the semantic budget.
 *
 * Measured before this split existed: one society delegation spent 1,953 of a shared 2,000-event budget on
 * `model.stream.raw` + `model.stream.delta` and dropped 695 events — the tool calls, member lifecycles and
 * memory reads a narrator actually renders. A shared budget makes the loudest kind win; a separate one
 * makes it irrelevant.
 */
export const MANAGED_OBSERVATION_DEFAULT_MAX_BULK_EVENTS = 500;

/** Default per-event serialized `data` cap in bytes. Past this the payload is replaced by a summary. */
export const MANAGED_OBSERVATION_DEFAULT_MAX_DATA_BYTES = 4_096;

/** Default bound on the in-flight queue when `dispatch: "deferred"`. */
export const MANAGED_OBSERVATION_DEFAULT_MAX_QUEUED = 1_000;

/** How many pending tool targets one drive may remember at once. Parallel fan-out is bounded well below this. */
const MAX_TRACKED_TOOL_TARGETS = 256;

/** Longest tool target retained. The target is a coordinate for a UI line, not a payload. */
const MAX_TARGET_CHARS = 200;

/**
 * One attributed, classified, redacted, bounded runtime event.
 *
 * `traceId`/`runId` retain the runtime's own correlation ids for runtime events. Host events emitted
 * before or outside a runtime run use the observation's `driveId` for both. `taskId`/`agentId` are the
 * DURABLE managed identities; none of these observation ids changes task or tool-journal routing.
 *
 * ## Ordering
 *
 * `seq` is stamped SYNCHRONOUSLY at the emission point, so `(driveId, seq)` identifies and orders an
 * observation within a drive. A task may resume in another drive, and one drive may contain several
 * nested runtime run ids. Across drives, preserve the durable stream's causal order; never sort reset
 * sequences globally. Within a drive, order by `seq`, not `at`: timestamps come from wall clocks that
 * tie at millisecond resolution (a measured chat run produced a tool start and its result in the SAME
 * millisecond), and parallel tool lanes interleave freely. A gap in `seq` means a cap dropped events —
 * see {@link dropped} — and never means the reader lost one.
 */
export interface ManagedRuntimeObservation {
  readonly protocol: typeof OMEGA_MANAGED_RUNTIME_OBSERVATION_PROTOCOL;
  /**
   * Immutable identity of this observation drive, shared by its host and runtime events. Always emitted
   * by current producers; optional only for persisted v1 observations written before drive identity.
   * Absence is legacy/unknown, not permission to derive a drive from taskId, runId, or a wall clock.
   */
  readonly driveId?: string;
  /** Per-drive monotone sequence, stamped in causal order. Gaps mean a cap dropped events. */
  readonly seq: number;
  readonly kind: TraceEventKind;
  /**
   * Narration altitude of {@link kind}. Carried in the envelope so a surface never has to re-derive a
   * disclosure decision — one table, in `observation-kinds.ts`, or surfaces diverge and one of them leaks.
   */
  readonly narration: ManagedObservationClass;
  readonly at: string;
  readonly taskId: string;
  readonly agentId: string;
  readonly workspaceId: string;
  /** Trusted deployed-process id when the host bound one. Never derived from task metadata. */
  readonly processId?: string;
  /** Immutable managed task owner. Absent for unowned/legacy tasks. */
  readonly ownerAccountId?: string;
  readonly traceId: string;
  readonly runId: string;
  /** The runtime turn this event belongs to, when the event declared one. */
  readonly turn?: number;
  /**
   * Stable id of the tool call this event belongs to, lifted OUT of `data` into the envelope.
   *
   * Load-bearing: the shared redactor drops `callId` from any payload it sanitizes, so
   * before this field existed a `tool.started` and its `tool.finished` reached a surface carrying only a
   * tool NAME. A measured run issued three concurrent `web_search` calls — three indistinguishable starts
   * and three indistinguishable finishes. Correlating those by ARRIVAL ORDER mis-attributes results the
   * moment two lanes interleave, which is the normal case. A call id is an opaque runtime identifier, not
   * a payload, so carrying it discloses nothing and is the only thing that makes a tool card closable.
   */
  readonly callId?: string;
  /**
   * What the call acts on — the file, url or query — as ONE bounded line.
   *
   * Produced by the same `managedToolCommand` projection the durable step feed uses, so it inherits that
   * redactor rather than introducing a second, laxer one. Absent when the host did not register a target;
   * absent means UNKNOWN and must render as unknown, never as a plausible guess.
   */
  readonly target?: string;
  /**
   * Character count of text-bearing content on this event, and NEVER the text itself.
   *
   * `model.stream.delta.content` is `[redacted]` in `data` by design — this lane carries structure, and
   * answer text reaches a surface through the runtime's own stream callback. A count is still enough to
   * render an honest live indicator ("streaming, 240 characters") without disclosing a single one of them.
   */
  readonly textChars?: number;
  /** Redacted, byte-capped projection of the raw event payload. */
  readonly data: JsonObject;
  /** Present and `true` when {@link data} was replaced or trimmed by the byte cap. */
  readonly truncated?: boolean;
  /**
   * Present on the overflow report of a drive that hit a cap: how many events were dropped in total.
   * An honest gap beats a silent one.
   */
  readonly dropped?: number;
}

/** The host's single receiver. Implementations must not throw; this seam swallows throws regardless. */
export interface ManagedRuntimeObservationSink {
  record(observation: ManagedRuntimeObservation): void;
}

/**
 * Emit ONE host-authored observation onto the current drive's spine.
 *
 * Handed to a composition root so a governed decision the RUNTIME cannot see is still narratable — the
 * motivating case is a society member lane refused before it is ever dispatched. Measured on a real
 * delegation: four member lanes were refused with `nestedRuntimeInvoked: false`, so no nested run existed
 * to observe and the whole delegation failed with nothing on screen explaining which lanes were refused or
 * why. Absent ⇒ the seam is off; a caller must treat that as "narration is not wired", never as a reason
 * to buffer events for later.
 */
export type ManagedRuntimeNarrationEmitter = (kind: TraceEventKind, data: JsonObject) => void;

/**
 * How the seam hands an observation to the host.
 *
 * `"inline"` (default) runs the sink on the emitting stack — byte-identical to the original seam, and
 * correct for a sink whose own durability is the point (an append to local disk).
 *
 * `"deferred"` drains a bounded FIFO on a macrotask, so a slow or remote consumer pays its own latency
 * instead of the agent paying it. Order is unchanged: `seq` was already stamped. When the queue is full
 * the seam sheds BULK entries first and counts every one of them.
 */
export type ManagedObservationDispatch = "inline" | "deferred";

/** Host configuration for the observation seam. Absent ⇒ the seam is off and nothing is allocated. */
export interface ManagedRuntimeObservationOptions {
  /** Receives every observation of the drive. */
  readonly sink: ManagedRuntimeObservationSink;
  /** Per-drive cap for semantic (non-bulk) events. Default {@link MANAGED_OBSERVATION_DEFAULT_MAX_EVENTS}. */
  readonly maxEventsPerDrive?: number;
  /** Per-drive cap for bulk token events. Default {@link MANAGED_OBSERVATION_DEFAULT_MAX_BULK_EVENTS}. */
  readonly maxBulkEventsPerDrive?: number;
  /** Per-event serialized `data` cap. Default {@link MANAGED_OBSERVATION_DEFAULT_MAX_DATA_BYTES}. */
  readonly maxDataBytes?: number;
  /** Delivery mode. Default `"inline"`. */
  readonly dispatch?: ManagedObservationDispatch;
  /** Bound on the deferred queue. Default {@link MANAGED_OBSERVATION_DEFAULT_MAX_QUEUED}. */
  readonly maxQueued?: number;
  /**
   * The trace event kinds to observe. When absent, every kind is observed, so a host does not have to
   * list every kind to see the one that explains a failure.
   */
  readonly kinds?: readonly TraceEventKind[];
}

/** A trace sink that projects onto the managed observation seam, plus the drop counters for the drive. */
export interface ManagedObservationTrace extends TraceSink {
  /** The actual observation drive identity, also used to correlate its host-authored trace events. */
  readonly driveId: string;
  /** Emit a host-synthesized observation (recall, nested lifecycle, terminal failure) with the same bounds. */
  emit(kind: TraceEventKind, data: JsonObject, at?: string): void;
  /**
   * Register what a planned tool call ACTS ON, before the runtime dispatches it.
   *
   * The target is attached to every later observation carrying the same `callId`, so a tool card can open
   * with its coordinate at CALL time rather than being labelled only after the result lands.
   */
  noteToolTarget(callId: string, target: string): void;
  /** Drain any deferred queue and flush the honest overflow report. Idempotent. */
  finish(): void;
  /** How many events the caps dropped so far. */
  readonly droppedCount: number;
}

/**
 * Build the per-drive observation trace for one managed task.
 *
 * Per-DRIVE, not per-daemon, is load-bearing: the attribution and the bound both belong to a single task's
 * execution. A daemon-lifetime sink cannot say which task an event came from, and a daemon-lifetime cap
 * would let one long task exhaust every other task's budget.
 */
export function createManagedObservationTrace(
  ctx: ManagedTaskExecutionContext,
  options: ManagedRuntimeObservationOptions
): ManagedObservationTrace {
  const driveId = createId("managed_drive");
  const maxEvents = positiveInt(options.maxEventsPerDrive, MANAGED_OBSERVATION_DEFAULT_MAX_EVENTS);
  const maxBulkEvents = positiveInt(options.maxBulkEventsPerDrive, MANAGED_OBSERVATION_DEFAULT_MAX_BULK_EVENTS);
  const maxDataBytes = positiveInt(options.maxDataBytes, MANAGED_OBSERVATION_DEFAULT_MAX_DATA_BYTES);
  const maxQueued = positiveInt(options.maxQueued, MANAGED_OBSERVATION_DEFAULT_MAX_QUEUED);
  const deferred = options.dispatch === "deferred";
  const allowed = options.kinds === undefined ? undefined : new Set<TraceEventKind>(options.kinds);
  const identity = observationIdentity(ctx);
  const targets = new Map<string, string>();
  const queue: ManagedRuntimeObservation[] = [];
  let seq = 0;
  let emittedSemantic = 0;
  let emittedBulk = 0;
  let droppedSemantic = 0;
  let droppedBulk = 0;
  let droppedQueued = 0;
  let scheduled = false;
  let finished = false;

  const toSink = (observation: ManagedRuntimeObservation): void => {
    try {
      options.sink.record(observation);
    } catch {
      /* Invariant 1: observation never alters a governed outcome. */
    }
  };

  const drain = (): void => {
    scheduled = false;
    while (queue.length > 0) toSink(queue.shift()!);
  };

  const deliver = (observation: ManagedRuntimeObservation): void => {
    if (!deferred) {
      toSink(observation);
      return;
    }
    if (queue.length >= maxQueued) {
      // Shed the loudest thing first so a backed-up consumer loses tokens, not tool cards. Both counters
      // are reported: the reader learns the stream went lossy AND which class it lost.
      const bulkIndex = queue.findIndex((pending) => isBulkObservationKind(pending.kind));
      const evictIndex = bulkIndex >= 0 ? bulkIndex : 0;
      const evicted = queue.splice(evictIndex, 1)[0];
      if (evicted !== undefined && isBulkObservationKind(evicted.kind)) droppedBulk += 1;
      else droppedSemantic += 1;
      droppedQueued += 1;
    }
    queue.push(observation);
    if (!scheduled) {
      scheduled = true;
      setTimeout(drain, 0).unref?.();
    }
  };

  const project = (kind: TraceEventKind, at: string, data: JsonObject, traceId: string, runId: string): void => {
    if (allowed !== undefined && !allowed.has(kind)) return;
    const bulk = isBulkObservationKind(kind);
    if (bulk ? emittedBulk >= maxBulkEvents : emittedSemantic >= maxEvents) {
      if (bulk) droppedBulk += 1;
      else droppedSemantic += 1;
      return;
    }
    if (bulk) emittedBulk += 1;
    else emittedSemantic += 1;
    // Read correlation + volume from the RAW payload: `callId` is stripped by the shared redactor and
    // `content` is replaced by it, so both must be lifted before `boundData` runs.
    const callId = readString(data, "callId");
    const textChars = readTextChars(data);
    // A replayed call that a person had edited did not act on the target its plan registered: unknown, not a guess.
    const replayedEdit = kind === "tool.replayed" && ownField(data, "argumentsEdited") === true;
    const target = callId === undefined || replayedEdit ? undefined : targets.get(callId);
    const bounded = boundData(data, maxDataBytes, kind);
    const turn = readTurn(data);
    deliver({
      protocol: OMEGA_MANAGED_RUNTIME_OBSERVATION_PROTOCOL,
      driveId,
      seq: seq++,
      kind,
      narration: classifyManagedObservationKind(kind),
      at,
      ...identity,
      traceId,
      runId,
      ...(turn !== undefined ? { turn } : {}),
      ...(callId !== undefined ? { callId } : {}),
      ...(target !== undefined ? { target } : {}),
      ...(textChars !== undefined ? { textChars } : {}),
      data: bounded.data,
      ...(bounded.truncated ? { truncated: true } : {})
    });
  };

  return {
    driveId,
    get droppedCount() {
      return droppedSemantic + droppedBulk;
    },
    record(event: TraceEvent): void {
      try {
        project(event.kind, event.timestamp, event.data, event.traceId, event.runId);
      } catch {
        /* Invariant 1. */
      }
    },
    emit(kind: TraceEventKind, data: JsonObject, at?: string): void {
      try {
        project(kind, at ?? new Date().toISOString(), data, driveId, driveId);
      } catch {
        /* Invariant 1. */
      }
    },
    noteToolTarget(callId: string, target: string): void {
      if (callId.length === 0 || target.length === 0) return;
      if (targets.size >= MAX_TRACKED_TOOL_TARGETS) {
        const oldest = targets.keys().next();
        if (oldest.done !== true) targets.delete(oldest.value);
      }
      targets.set(callId, textStart(target, MAX_TARGET_CHARS));
    },
    finish(): void {
      if (finished) return;
      finished = true;
      const dropped = droppedSemantic + droppedBulk;
      if (dropped > 0) {
        // NOT `run.finished`. The original seam reported overflow under that kind, which tells a narrating
        // surface the RUN ENDED the moment a cap bit — a fabricated terminal state. `runtime.budget_warning`
        // is what actually happened: a declared budget was exhausted.
        deliver({
          protocol: OMEGA_MANAGED_RUNTIME_OBSERVATION_PROTOCOL,
          driveId,
          seq: seq++,
          kind: "runtime.budget_warning",
          narration: classifyManagedObservationKind("runtime.budget_warning"),
          at: new Date().toISOString(),
          ...identity,
          traceId: driveId,
          runId: driveId,
          data: {
            protocol: OMEGA_MANAGED_OBSERVATION_OVERFLOW_PROTOCOL,
            maxEventsPerDrive: maxEvents,
            maxBulkEventsPerDrive: maxBulkEvents,
            droppedSemantic,
            droppedBulk,
            droppedQueued,
            dropped
          },
          dropped
        });
      }
      if (deferred) drain();
    }
  };
}

/** The durable managed identity every observation carries. Read only from the trusted task envelope. */
function observationIdentity(ctx: ManagedTaskExecutionContext): Pick<
  ManagedRuntimeObservation,
  "taskId" | "agentId" | "workspaceId" | "processId" | "ownerAccountId"
> {
  const owner = typeof ctx.task.ownerAccountId === "string" ? ctx.task.ownerAccountId.trim() : "";
  const processId = ctx.deployment?.processId;
  return {
    taskId: ctx.task.id,
    agentId: ctx.spec.id,
    workspaceId: ctx.workspace.id,
    ...(processId !== undefined && processId.length > 0 ? { processId } : {}),
    ...(owner.length > 0 ? { ownerAccountId: owner } : {})
  };
}

/**
 * Flatten an error and its `cause` chain into a bounded, redacted payload.
 *
 * This is the operator-side half of a deliberate split: a typed internal cause (a container-sandbox
 * refusal, a filesystem-traversal refusal) must never widen a MODEL-visible refutation or a
 * customer-visible failure reason, because provider errors can carry credentials, paths and command
 * output. It must still reach the operator, or a whole class of failures is unexplainable. Redaction is
 * applied here exactly as it is to any other payload.
 */
export function observationErrorChain(error: unknown, maxDepth = 4): JsonObject {
  const chain: JsonValue[] = [];
  let current: unknown = error;
  for (let depth = 0; depth < maxDepth && current !== undefined && current !== null; depth += 1) {
    const frame: JsonObject = {};
    if (current instanceof Error) {
      frame["name"] = current.name;
      frame["message"] = textStart(current.message, 1_000);
      const code = (current as { code?: unknown }).code;
      // `errorKind`, not `code`: the shared activity redactor treats ANY `*code` key as a source-code
      // payload and replaces it. Renaming the field is the honest fix — a second, laxer redactor for
      // this one seam would be a hole in the only rule that keeps credentials out of telemetry.
      if (typeof code === "string" || typeof code === "number") frame["errorKind"] = code;
      chain.push(frame);
      current = (current as { cause?: unknown }).cause;
      continue;
    }
    frame["name"] = typeof current;
    frame["message"] = textStart(String(current), 1_000);
    chain.push(frame);
    break;
  }
  return { chain: chain as JsonValue } as JsonObject;
}

function readTurn(data: JsonObject): number | undefined {
  const turn = data["turn"];
  return typeof turn === "number" && Number.isSafeInteger(turn) && turn >= 0 ? turn : undefined;
}

function readString(data: JsonObject, key: string): string | undefined {
  const value = data[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** Length of a text-bearing `content`, counted BEFORE redaction replaces it. Never the text. */
function readTextChars(data: JsonObject): number | undefined {
  const content = data["content"];
  if (typeof content === "string") return content.length;
  if (!Array.isArray(content)) return undefined;
  let total = 0;
  for (const part of content) {
    if (part !== null && typeof part === "object" && !Array.isArray(part)) {
      const text = (part as JsonObject)["text"];
      if (typeof text === "string") total += text.length;
    }
  }
  return total;
}

function positiveInt(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

/**
 * Redact, then cap. Redaction runs FIRST so a payload cannot smuggle a credential past the byte cap by
 * being small; the cap then keeps one pathological event from dominating the host's log.
 */
function boundData(data: JsonObject, maxBytes: number, kind: TraceEventKind): { data: JsonObject; truncated: boolean } {
  let redacted: JsonObject;
  let admissionRefusal: JsonObject | undefined;
  try {
    redacted = redactActivityPayload(data);
    if (kind === "run.failed" && data.protocol === "omega-managed-terminal-failure/v1") {
      const identity = readGatewayAdmissionRefusal(data.admissionRefusal);
      if (identity !== undefined) {
        // Only a validated enum survives the source-code key redactor. All other fields still pass
        // through the shared secret/PII redactor, and unknown metadata is never projected.
        admissionRefusal = { ...redactActivityPayload({ ...identity }), code: identity.code };
        redacted.admissionRefusal = admissionRefusal;
      }
    }
  } catch {
    return { data: { unavailable: "payload could not be redacted" }, truncated: true };
  }
  let serialized: string;
  try {
    serialized = JSON.stringify(redacted);
  } catch {
    return { data: { unavailable: "payload could not be serialized" }, truncated: true };
  }
  if (serialized === undefined) {
    return { data: { unavailable: "payload could not be serialized" }, truncated: true };
  }
  const bytes = Buffer.byteLength(serialized, "utf8");
  if (bytes <= maxBytes) return { data: redacted, truncated: false };
  // Keep the shape legible when the body cannot be: scalar fields survive, bulk fields are summarized.
  const summary: JsonObject = { omittedBytes: bytes, omittedKeys: [] as unknown as JsonValue };
  const omitted: string[] = [];
  for (const key of Object.keys(redacted)) {
    const value = redacted[key];
    if (key === "admissionRefusal" && admissionRefusal !== undefined) {
      // This bounded, validated identity is semantic data, not the omitted error body.
      summary[key] = admissionRefusal;
    } else if (value === null || typeof value === "number" || typeof value === "boolean" || (typeof value === "string" && value.length <= 120)) {
      summary[key] = value;
    } else {
      omitted.push(key);
    }
  }
  summary["omittedKeys"] = omitted as unknown as JsonValue;
  return { data: summary, truncated: true };
}
import { textStart } from "../../../society-text-cut.js";
