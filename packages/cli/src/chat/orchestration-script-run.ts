/**
 * The orchestration-script run driver. A live run and a relaunch take the same path:
 *
 * 1. Load the journal's replay plan and write this attempt's header.
 * 2. Start the script in the interpreter host and read the calls it issued.
 * 3. Repeat: deliver the lowest-seq journaled outcome whose call is pending, one per evaluation. When none
 *    qualifies, queue every pending call without an outcome and launch from the queue up to maxConcurrency.
 *    Before each launch the parent checks the off switch, the approval (a bound resume needs the same session,
 *    principal and process, or a fresh approval), the lane cap over every attempt, and the agent and request against
 *    the roster read at that moment. A failed check ends the run before that lane starts.
 * 4. A lane's outcome is journaled (write-ahead) before it becomes deliverable, and the engine is fed the journaled
 *    text, so a relaunch delivers the same outcomes in the same order and the script sees the same history.
 *
 * The host keeps the authoritative bookkeeping: request order, occurrence numbers, the roster and scope check and
 * the maxAgents count. A realm that disagrees with it ends the run as a protocol violation.
 */
import type { JsonValue, OmegaDurableTaskJournalStore } from "@omega/core";
import { FileOmegaDurableTaskJournalStore } from "@omega/core";
import { OrchestrationRunLockedError, acquireOrchestrationRunLock, orchestrationRunLockPath, type OrchestrationRunLock } from "./orchestration-script-journal.js";
import type { OrchestrationAgentRequest, OrchestrationEngineOutcome, OrchestrationEngineState } from "./orchestration-script-engine.js";
import {
  OrchestrationHostError,
  validateOrchestrationEngineState,
  type OrchestrationInterpreterHost,
  type OrchestrationInterpreterSession,
  type OrchestrationStateCursor
} from "./orchestration-script-host.js";
import {
  AGENT_DEFINITION_CHANGED,
  ORCHESTRATION_PROCESS_INSTANCE,
  ORCHESTRATION_RUN_NOT_FOUND,
  ORCHESTRATION_RUN_NOT_FOUND_NEXT_STEP,
  ORCHESTRATION_SCRIPT_RUN_ID_PATTERN,
  OrchestrationJournalError,
  OrchestrationRosterChangedError,
  readApprovedOrchestrationRoster,
  loadOrchestrationReplay,
  orchestrationAgentFingerprint,
  orchestrationAgentStartedRecord,
  orchestrationAgentTerminalRecord,
  orchestrationArgsHash,
  orchestrationCallStepId,
  orchestrationProcessIsGone,
  orchestrationRecordOutcome,
  orchestrationRunFinalRecord,
  orchestrationRunHeaderRecord,
  orchestrationScriptHash,
  type OrchestrationAgentCallInput,
  type OrchestrationLaneSettlement,
  type OrchestrationRunHeaderSummary,
  type OrchestrationSandboxReceipt
} from "./orchestration-script-journal.js";
import type { OrchestrationLaneAdoption, OrchestrationLaneLauncher, OrchestrationLaneOutcome } from "./orchestration-script-lanes.js";
import { ORCHESTRATION_SCRIPT_BOUNDS, type OrchestrationScriptLimits } from "./orchestration-script-limits.js";
import { ORCHESTRATION_PHASE_HISTORY_LINES, ORCHESTRATION_PHASE_MARKER } from "./orchestration-script-phase.js";
import {
  checkOrchestrationScriptShape,
  loadOrchestrationScriptParser,
  orchestrationNetworkScanError,
  scanOrchestrationScript,
  type OrchestrationScanFinding,
  type OrchestrationShapeFinding
} from "./orchestration-script-scan.js";
import { ownField, regExpTest } from "../own-fields.js";
import { SCRIPT_NOT_APPROVED, SCRIPT_PERMISSION_APPROVAL_MESSAGE } from "./background-script-lane.js";
import type { ChatSubAgentDescriptor } from "./subagents.js";
import { orchestrationArgsSha256, type OrchestrationRunApproval } from "./orchestration-script-approval.js";

export type OrchestrationRunStatus = "running" | "paused" | "done" | "failed" | "refused";

export interface OrchestrationRunCounts {
  /** agent() calls the script issued in this attempt (replayed ones included). */
  readonly requested: number;
  /** Calls answered from the journal. */
  readonly replayed: number;
  /** Lanes launched in this attempt. */
  readonly launched: number;
  readonly running: number;
  readonly queued: number;
  /** Lane outcomes journaled in this attempt. */
  readonly succeeded: number;
  readonly failed: number;
}

export interface OrchestrationRunSnapshot {
  readonly runId: string;
  readonly attempt: number;
  readonly status: OrchestrationRunStatus;
  readonly scriptHash: string;
  readonly scriptChanged: boolean;
  readonly counts: OrchestrationRunCounts;
  /** Every log line of this attempt. */
  readonly logs: readonly string[];
  readonly result?: JsonValue;
  readonly error?: string;
  /** `run_locked` also covers an unfinished file-journal lane with unknown ownership and no local lane to reconcile. */
  readonly reason?: string;
  readonly findings?: readonly OrchestrationScanFinding[];
  /** Why the shape gate refused the script: it closes the engine's wrapper early, does not parse, or the parser is missing. */
  readonly shapeFindings?: readonly OrchestrationShapeFinding[];
  readonly limits: OrchestrationScriptLimits;
  readonly sandbox: OrchestrationInterpreterHost["kind"];
  /** "bound" when the run was started with an approval for the script's hash, "unbound" when it had no approval. */
  readonly approval: "bound" | "unbound";
  /** The lane caps the parent checks before each launch. */
  readonly laneCaps: OrchestrationRunLaneCaps;
}

/** The fields an agent request from the engine may carry. */
const ORCHESTRATION_REQUEST_FIELDS: readonly string[] = Object.freeze(["i", "agent", "prompt", "key", "label", "occ"]);

/**
 * The lane caps of a run. The parent checks each of them before it starts a lane, and the approval card can show
 * them to the user.
 */
export interface OrchestrationRunLaneCaps {
  /** The most lanes one run may start, counting every attempt of the run together. */
  readonly maxLanesPerRun: number;
  /** The most lanes that may be running at the same time. */
  readonly maxConcurrentLanes: number;
  /** The largest lane prompt, in UTF-8 bytes. */
  readonly maxPromptBytes: number;
  /** The longest lane label, in characters. */
  readonly maxLabelChars: number;
  /** The longest call key, in characters. */
  readonly maxKeyChars: number;
  /** The fields a lane request may have; a request with any other field is refused. */
  readonly requestFields: readonly string[];
}

/** The lane caps for a run with these limits: the lane counts come from the limits, the size caps are fixed. */
export function orchestrationRunLaneCaps(limits: OrchestrationScriptLimits): OrchestrationRunLaneCaps {
  return {
    maxLanesPerRun: limits.maxAgents,
    maxConcurrentLanes: limits.maxConcurrency,
    maxPromptBytes: ORCHESTRATION_SCRIPT_BOUNDS.promptBytes,
    maxLabelChars: ORCHESTRATION_SCRIPT_BOUNDS.labelChars,
    maxKeyChars: ORCHESTRATION_SCRIPT_BOUNDS.keyChars,
    requestFields: ORCHESTRATION_REQUEST_FIELDS
  };
}

export type { OrchestrationRunApproval } from "./orchestration-script-approval.js";

/** Who is resuming a run, and the checks a resume past the journal's end has to pass. */
export interface OrchestrationResumeContext {
  /** The chat session starting this attempt. */
  readonly sessionId: string;
  /** The user or account starting this attempt. */
  readonly principalId: string;
  /** True when the user approved the script and args for this attempt. */
  readonly freshApproval?: boolean;
  /** Returns true when the approval was withdrawn after it was given. */
  readonly isApprovalRevoked?: () => boolean;
  /** Returns true when orchestration scripts are switched off. */
  readonly isOffSwitchSet?: () => boolean;
  /** Tests only: the process instance to record and compare in place of ORCHESTRATION_PROCESS_INSTANCE. */
  readonly processInstance?: string;
}

export interface OrchestrationRunHandle {
  readonly runId: string;
  snapshot(): OrchestrationRunSnapshot;
  readonly settled: Promise<OrchestrationRunSnapshot>;
  /** Stops launching, aborts lanes in flight and settles the run as paused with `reason` (default "aborted"). */
  abort(reason?: string): void;
}

export interface StartOrchestrationRunInput {
  readonly script: string;
  readonly args?: JsonValue;
  readonly runId: string;
  /** Require a prior attempt in the journal when the caller supplied the run ID as a relaunch target. */
  readonly requireExistingRun?: boolean;
  readonly limits: OrchestrationScriptLimits;
  /** Default true: failed agents of earlier attempts run again. */
  readonly retryFailed?: boolean;
  /** Initial roster for callers without a live getter, or an explicit snapshot for an unbound run. */
  readonly roster?: readonly ChatSubAgentDescriptor[];
  readonly launcher: OrchestrationLaneLauncher;
  readonly journal: OmegaDurableTaskJournalStore;
  readonly host: OrchestrationInterpreterHost;
  readonly signal?: AbortSignal;
  /** Tests only: skip the static scan so the realm's own refusals are exercised. */
  readonly unsafeSkipStaticScanForTests?: boolean;
  /**
   * The run lock file that keeps a second driver of this run out, across processes. When absent and `journal` is a
   * FileOmegaDurableTaskJournalStore, it is `run.lock` next to the journal file; other journals get no lock file and
   * are guarded within this process only.
   */
  readonly lockPath?: string;
  /**
   * The approval this run is bound to. A script or args hash that differs from the approval is refused with
   * "script_not_approved" before anything is read, written or started. The approved roster is checked before
   * opening the interpreter and before each lane. Without an approval the run is unbound.
   */
  readonly approval?: OrchestrationRunApproval;
  /** For automatic approval, checks whether live mode requires a card at host open, interpreter start and lane dispatch. */
  readonly isPermissionApprovalRequired?: () => boolean;
  /**
   * The session and principal starting this attempt, and the off switch and revocation callbacks. A bound run records
   * the session and principal in its attempt header and compares them on a resume; any run, bound or not, reads its
   * off switch before it starts and before each new lane.
   */
  readonly resume?: OrchestrationResumeContext;
  /** Returns the roster as it is when a lane is requested. Default: returns `roster`. */
  readonly getRoster?: () => readonly ChatSubAgentDescriptor[];
}

interface Call {
  readonly request: OrchestrationAgentRequest;
  readonly stepId: string;
  readonly callInput: OrchestrationAgentCallInput;
  phase: "pending" | "queued" | "launched" | "delivered";
}

interface Deliverable {
  readonly stepId: string;
  readonly seq: number;
  readonly outcome: OrchestrationEngineOutcome;
  readonly replayed: boolean;
}

/** How long a stopping run waits for its aborted lanes to report back. */
const STOP_GRACE_MS = 5_000;

/** Recheck detached lanes while one is holding a slot the queue needs. */
const DETACHED_LANE_POLL_MS = 50;

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** The run ids each journal object is being driven for in this process; a second driver of one of them is refused. */
const activeRunsByJournal = new WeakMap<OmegaDurableTaskJournalStore, Set<string>>();

/** The run lock path for a file journal (`run.lock` next to its file), or undefined for any other journal. */
function journalRunLockPath(journal: OmegaDurableTaskJournalStore): string | undefined {
  if (!(journal instanceof FileOmegaDurableTaskJournalStore)) return undefined;
  const filePath: unknown = Reflect.get(journal, "filePath");
  return typeof filePath === "string" && filePath.length > 0 ? orchestrationRunLockPath(filePath) : undefined;
}

/**
 * Rule (e) of a bound resume: every earlier header must name this run and this script hash, and any approval it
 * records must be for this hash. Returns why the journal does not match, or undefined when it does.
 */
function journalBindingMismatch(headers: readonly OrchestrationRunHeaderSummary[], runId: string, scriptHash: string): string | undefined {
  let rosterFingerprint: string | undefined;
  for (const header of headers) {
    const at = `the journal header of attempt ${header.attempt}`;
    if (header.malformed) return `${at} has a field of the wrong type`;
    if (header.runId !== undefined && header.runId !== runId) return `${at} belongs to run ${header.runId}, not ${runId}`;
    if (header.scriptHash !== scriptHash) return `${at} is for script sha256 ${header.scriptHash ?? "(none)"}, not the approved ${scriptHash}`;
    if (header.approvedScriptSha256 !== undefined && header.approvedScriptSha256 !== scriptHash) return `${at} was approved for sha256 ${header.approvedScriptSha256}, not ${scriptHash}`;
    const fingerprint = header.approvedRoster?.fingerprint;
    if (fingerprint !== undefined && rosterFingerprint !== undefined && fingerprint !== rosterFingerprint) return `${at} records a different approved agent roster`;
    rosterFingerprint ??= fingerprint;
  }
  return undefined;
}

/** Who started an attempt: the fields rule (a) compares. */
interface OrchestrationApprover {
  readonly sessionId?: string;
  readonly principalId?: string;
  readonly processInstance?: string;
}

/** A resume without fresh consent can carry the latest grant but cannot replace its owner or its args. */
function approvalCarryRefusal(
  headers: readonly OrchestrationRunHeaderSummary[], self: OrchestrationApprover, argsSha256: string
): string | undefined {
  let holder: OrchestrationRunHeaderSummary | undefined;
  for (const header of headers) {
    if (header.approvedScriptSha256 !== undefined && (header.attempt === 1 || header.freshApproval === true)) holder = header;
  }
  if (holder === undefined) return "no earlier attempt of this run ran under an approval of this script; approve it again to resume";
  const differs: string[] = [];
  const sessionId = ownField(self, "sessionId");
  if (typeof sessionId !== "string" || sessionId !== ownField(holder, "sessionId")) differs.push("chat session");
  if (typeof self.principalId !== "string" || self.principalId !== holder.principalId) differs.push("principal");
  if (typeof self.processInstance !== "string" || self.processInstance !== holder.processInstance) differs.push("process (it restarted)");
  if (differs.length > 0) return `this resume has another ${differs.join(", ")} than approved attempt ${holder.attempt}; approve the script again to resume`;
  if (holder.approvedArgsSha256 === undefined) return "the journal does not record the approved args hash; approve the script and args again to resume";
  if (holder.approvedArgsSha256 !== argsSha256) return "the resume args differ from the approved args; approve the script and these args to resume";
  return undefined;
}

export async function startOrchestrationRun(input: StartOrchestrationRunInput): Promise<OrchestrationRunHandle> {
  if (!regExpTest(ORCHESTRATION_SCRIPT_RUN_ID_PATTERN, input.runId)) throw new RangeError(`orchestration run id ${input.runId} does not match osr-<16 base32 characters>`);
  const runId = input.runId;
  const limits = input.limits;
  const retryFailed = input.retryFailed ?? true;
  const controller = new AbortController();
  let stopReason: string | undefined;
  let deferredReason: string | undefined;

  let status: OrchestrationRunStatus = "running";
  let attempt = 0;
  /** A final record is written only for an attempt whose header is in the journal, so a resume can bind it. */
  let headerSaved = false;
  const scriptHash = orchestrationScriptHash(input.script);
  const bound = input.approval !== undefined;
  // Exact compare against the hash of the exact bytes: a non-string or a digest of another length does not match.
  const approvedScriptSha256: unknown = bound ? (input.approval as { readonly scriptSha256?: unknown } | null)?.scriptSha256 : undefined;
  const approvalMatches = !bound || (typeof approvedScriptSha256 === "string" && approvedScriptSha256.length === scriptHash.length && approvedScriptSha256 === scriptHash);
  let scriptChanged = false;
  const counts = { requested: 0, replayed: 0, launched: 0, succeeded: 0, failed: 0 };
  const logs: string[] = [];
  const phaseMarkers: string[] = [];
  let result: JsonValue | undefined;
  let error: string | undefined;
  let reason: string | undefined;
  let findings: readonly OrchestrationScanFinding[] | undefined;
  let shapeFindings: readonly OrchestrationShapeFinding[] | undefined;
  const laneCaps = orchestrationRunLaneCaps(limits);
  const getRoster = input.getRoster ?? ((): readonly ChatSubAgentDescriptor[] => input.roster ?? []);
  const callRosterBinding = input.approval === undefined ? undefined : ownField(input.approval, "rosterBinding");
  let rosterBinding = callRosterBinding;
  /** Lanes started by earlier attempts; with this attempt's launches they count against maxLanesPerRun. */
  let journaledLanes = 0;
  /** For a bound resume under the original approval: the smallest maxAgents an earlier bound attempt ran under. */
  let approvedLaneCap = Number.POSITIVE_INFINITY;
  /** The gate that refused a lane after its started record was written. */
  let refusedStop: RunEnd | undefined;
  /** Set for a bound resume whose original approval does not carry over: why the first new lane is refused. */
  let freshApprovalNeeded: string | undefined;

  const calls = new Map<number, Call>();
  const pendingByStep = new Map<string, number>();
  const available = new Map<string, Deliverable>();
  const occurrences = new Map<string, number>();
  const queue: number[] = [];
  let inFlight = 0;
  let nextSeq = 0;
  let journalChain: Promise<void> = Promise.resolve();
  /** Set once the attempt has drained its journal chain: a lane that settles later takes no seq. */
  let closed = false;

  let dirty = false;
  let wakeUp: (() => void) | undefined;
  const wake = (): void => {
    dirty = true;
    const resolve = wakeUp;
    wakeUp = undefined;
    resolve?.();
  };
  const sleep = (pollMs?: number): Promise<void> => {
    if (dirty) {
      dirty = false;
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      const timer = pollMs === undefined ? undefined : setTimeout(wake, pollMs);
      wakeUp = () => {
        if (timer !== undefined) clearTimeout(timer);
        dirty = false;
        resolve();
      };
    });
  };
  const stop = (why: string): void => {
    if (stopReason === undefined) stopReason = why;
    controller.abort();
    wake();
  };
  const onSignal = (): void => stop("aborted");
  if (input.signal?.aborted === true) stopReason = "aborted";
  else input.signal?.addEventListener("abort", onSignal, { once: true });

  const snapshot = (): OrchestrationRunSnapshot => ({
    runId,
    attempt,
    status,
    scriptHash,
    scriptChanged,
    counts: { ...counts, running: inFlight, queued: queue.length },
    logs: [...logs, ...phaseMarkers],
    ...(result !== undefined ? { result } : {}),
    ...(error !== undefined ? { error } : {}),
    ...(reason !== undefined ? { reason } : {}),
    ...(findings !== undefined ? { findings } : {}),
    ...(shapeFindings !== undefined ? { shapeFindings } : {}),
    limits,
    sandbox: input.host.kind,
    approval: bound ? "bound" : "unbound",
    laneCaps
  });

  const fingerprints = new Map<string, string>();
  const allowed = new Set<string>();

  class RunEnd extends Error {
    constructor(readonly endStatus: "failed" | "paused" | "refused", readonly endReason: string, readonly endError?: string) {
      super(endReason);
    }
  }

  const cursor: OrchestrationStateCursor = { nextIndex: 0, logLines: 0 };
  const absorb = (raw: OrchestrationEngineState): OrchestrationEngineState => {
    const state = validateOrchestrationEngineState(raw, cursor);
    for (const request of state.requests) {
      if (!allowed.has(request.agent)) throw new OrchestrationHostError("sandbox_protocol_violation", `the realm issued a call to ${request.agent}, which this run does not allow`);
      const identity = JSON.stringify([request.agent, request.prompt, request.key ?? null]);
      const occ = occurrences.get(identity) ?? 0;
      if (request.occ !== occ) throw new OrchestrationHostError("sandbox_protocol_violation", `the realm numbered a call ${request.occ}; the host counts ${occ}`);
      occurrences.set(identity, occ + 1);
      counts.requested += 1;
      if (counts.requested > limits.maxAgents) throw new RunEnd("failed", "cap_exceeded:maxAgents", `the script issued more than ${limits.maxAgents} agent calls`);
      const agentFingerprint = fingerprints.get(request.agent)!;
      const stepId = orchestrationCallStepId(request, agentFingerprint);
      const callInput: OrchestrationAgentCallInput = { agent: request.agent, prompt: request.prompt, key: request.key ?? null, occ, agentFingerprint };
      calls.set(request.i, { request, stepId, callInput, phase: "pending" });
      pendingByStep.set(stepId, request.i);
    }
    for (const line of state.logs) {
      if (!line.startsWith(ORCHESTRATION_PHASE_MARKER)) {
        logs.push(line);
      } else if (phaseMarkers.at(-1) !== line) {
        const slot = Math.min(phaseMarkers.length, ORCHESTRATION_PHASE_HISTORY_LINES - 1);
        phaseMarkers[slot] = line;
      }
    }
    return state;
  };

  const throwIfStopped = (): void => {
    if (stopReason !== undefined) throw refusedStop?.endReason === stopReason ? refusedStop : new RunEnd("paused", stopReason);
  };

  const hostExchange = async <T>(step: () => Promise<T>): Promise<T> => {
    throwIfStopped();
    try {
      return await step();
    } finally {
      // An intentional stop can make a pending exchange reject with the same error as an unexpected child exit.
      throwIfStopped();
    }
  };

  let engineMs = 0;
  const engineStep = async (step: () => Promise<OrchestrationEngineState>): Promise<OrchestrationEngineState> => {
    const began = performance.now();
    const state = await hostExchange(step);
    engineMs += performance.now() - began;
    if (engineMs > ORCHESTRATION_SCRIPT_BOUNDS.engineCpuMs) throw new OrchestrationHostError("cpu_budget_exceeded", "the script used more than its engine time budget");
    return absorb(state);
  };

  const saveDeferredLane = (stepId: string, call: OrchestrationAgentCallInput, laneAttempt: number, why: string) => input.journal.save({
    ...orchestrationAgentStartedRecord({ runId, attempt: laneAttempt, stepId, call }),
    status: "failed",
    error: textStart(`deferred: ${why}`, 4000),
    metadata: { attempt: laneAttempt, laneStatus: "deferred" }
  });

  const settleLane = async (call: Call, outcome: Exclude<OrchestrationLaneOutcome, { status: "refused" }>, laneAttempt: number): Promise<void> => {
    if (outcome.status === "deferred") {
      if (!closed) {
        deferredReason ??= outcome.reason;
        call.phase = "pending";
      }
      // Release the unused reservation even after the stop grace. The in-flight lane still holds the run lock.
      try {
        await saveDeferredLane(call.stepId, call.callInput, laneAttempt, outcome.reason);
      } catch {
        stop("journal_write_failed");
      }
      return;
    }
    if (closed) return;
    if (outcome.status === "detached") {
      // Keep the original started record for adoption and the lane cap.
      deferredReason ??= "detached";
      call.phase = "pending";
      return;
    }
    const seq = nextSeq;
    nextSeq += 1;
    const settlement: OrchestrationLaneSettlement = outcome;
    try {
      const saved = await input.journal.save(orchestrationAgentTerminalRecord({ runId, attempt: laneAttempt, stepId: call.stepId, call: call.callInput, seq, settlement }));
      if (outcome.status === "succeeded") counts.succeeded += 1;
      else counts.failed += 1;
      available.set(call.stepId, { stepId: call.stepId, seq, outcome: orchestrationRecordOutcome(saved), replayed: false });
    } catch {
      stop("journal_write_failed");
    }
  };

  /** Asks a yes/no callback; a callback that throws or answers anything but false counts as yes (fail closed). */
  const holds = (check: (() => boolean) | undefined): boolean => {
    if (check === undefined) return false;
    try {
      return check() !== false;
    } catch {
      return true;
    }
  };
  const offSwitchSet = (): boolean => holds(input.resume?.isOffSwitchSet);

  /** Why the parent refuses to start a lane for `call` against the roster read at launch time, or undefined to start it. */
  const laneRefusal = (call: Call): string | undefined => {
    let roster: unknown;
    if (rosterBinding !== undefined) {
      roster = readApprovedOrchestrationRoster(getRoster, rosterBinding);
    } else {
      try {
        roster = getRoster();
      } catch (rosterError) {
        return `the roster could not be read: ${errorText(rosterError)}`;
      }
    }
    if (!Array.isArray(roster)) return "the roster is not a list";
    const matches = (roster as readonly ChatSubAgentDescriptor[]).filter((descriptor) => descriptor?.id === call.request.agent);
    if (matches.length === 0) return "it is not in the roster";
    if (matches.length > 1) return "the roster lists it more than once";
    const descriptor = matches[0]!;
    if (descriptor.scope !== "read-only") return `its scope is ${String(descriptor.scope)}, and a lane must be read-only`;
    let fingerprint: string;
    try {
      fingerprint = orchestrationAgentFingerprint(descriptor);
    } catch (fingerprintError) {
      return `its definition could not be read: ${errorText(fingerprintError)}`;
    }
    if (fingerprint !== call.callInput.agentFingerprint) return "its definition changed after the call was made";
    const request = call.request as unknown as Record<PropertyKey, unknown>;
    for (const field of Reflect.ownKeys(request)) {
      if (typeof field !== "string" || !laneCaps.requestFields.includes(field)) return `the request has a field ${String(field)} that lanes do not take`;
    }
    if (typeof request.prompt !== "string" || request.prompt.length === 0) return "the prompt is empty";
    if (Buffer.byteLength(request.prompt, "utf8") > laneCaps.maxPromptBytes) return `the prompt is over ${laneCaps.maxPromptBytes} bytes`;
    if (request.label !== undefined && (typeof request.label !== "string" || request.label.length > laneCaps.maxLabelChars)) return `the label is over ${laneCaps.maxLabelChars} characters`;
    if (request.key !== undefined && (typeof request.key !== "string" || request.key.length > laneCaps.maxKeyChars)) return `the key is over ${laneCaps.maxKeyChars} characters`;
    return undefined;
  };

  const isPermissionApprovalRequired = (): boolean => holds(input.isPermissionApprovalRequired);
  const permissionRefusal = (): RunEnd | undefined => isPermissionApprovalRequired()
    ? new RunEnd("refused", SCRIPT_NOT_APPROVED, SCRIPT_PERMISSION_APPROVAL_MESSAGE)
    : undefined;

  /** Live operator gates, read before each lane admission and again before its launcher call. */
  const laneAdmissionRefusal = (): RunEnd | undefined => {
    if (offSwitchSet()) return new RunEnd("refused", "orchestration_scripts_off", "orchestration scripts are switched off, so no new lane is started");
    if (bound && holds(input.resume?.isApprovalRevoked)) return new RunEnd("refused", "approval_revoked", "the approval of this script was withdrawn, so no new lane is started");
    return permissionRefusal();
  };
  const checkLaunchAllowance = (adopting: boolean): void => {
    const refusal = laneAdmissionRefusal();
    if (refusal !== undefined) throw refusal;
    if (freshApprovalNeeded !== undefined) throw new RunEnd("refused", "fresh_approval_required", freshApprovalNeeded);
    const laneCap = Math.min(laneCaps.maxLanesPerRun, approvedLaneCap);
    if (!adopting && journaledLanes + counts.launched >= laneCap) {
      throw new RunEnd("failed", "cap_exceeded:lanes", `the run has started ${journaledLanes + counts.launched} lanes over all its attempts, and its cap is ${laneCap}`);
    }
  };

  const launch = (call: Call, adoption?: { lane: OrchestrationLaneAdoption; attempt: number }): void => {
    call.phase = "launched";
    inFlight += 1;
    if (adoption === undefined) counts.launched += 1;
    void (async () => {
      try {
        if (adoption === undefined) {
          try {
            await input.journal.save(orchestrationAgentStartedRecord({
              runId, attempt, stepId: call.stepId, call: call.callInput,
              ...(runLock !== undefined ? { owner: runLock.holder } : {})
            }));
          } catch {
            stop("journal_write_failed");
            return;
          }
        }
        // A live operator gate can close while the started record is written.
        const refusal = controller.signal.aborted ? undefined : laneAdmissionRefusal();
        if (refusal !== undefined) {
          refusedStop ??= refusal;
          stop(refusal.endReason);
        }
        let outcome: OrchestrationLaneOutcome;
        if (controller.signal.aborted) {
          if (adoption !== undefined) return;
          // The started record reserved a slot, but this attempt did not call the launcher.
          counts.launched -= 1;
          outcome = { status: "deferred", reason: "stopped_before_dispatch" };
        } else if (adoption !== undefined) {
          try {
            outcome = await adoption.lane.adopt(controller.signal);
          } catch {
            stop("lane_adoption_failed");
            return;
          }
        } else {
          try {
            // Saving the started record yielded; check the approved set again before invoking the launcher.
            if (rosterBinding !== undefined) readApprovedOrchestrationRoster(getRoster, rosterBinding);
            outcome = await input.launcher.launch({
              runId,
              stepId: call.stepId,
              agentId: call.request.agent,
              agentFingerprint: call.callInput.agentFingerprint,
              prompt: call.request.prompt,
              ...(call.request.label !== undefined ? { label: call.request.label } : {}),
              ...(rosterBinding !== undefined ? { approvedRoster: rosterBinding } : {}),
              ...(input.isPermissionApprovalRequired !== undefined ? { isPermissionApprovalRequired } : {})
            }, controller.signal, { adoptExisting: false, attempt });
          } catch (launchError) {
            outcome = launchError instanceof OrchestrationRosterChangedError
              ? { status: "refused", reason: AGENT_DEFINITION_CHANGED, error: launchError.message }
              : { status: "failed", error: `the lane launcher failed: ${errorText(launchError)}` };
          }
        }
        if (outcome.status === "refused") {
          if (adoption === undefined && outcome.dispatchAdmitted !== true) counts.launched -= 1;
          refusedStop ??= new RunEnd("refused", outcome.reason, outcome.error);
          stop(outcome.reason);
          // A refused first dispatch costs no lane; a refusal during retry still accounts for the earlier dispatch.
          outcome = outcome.dispatchAdmitted === true
            ? { status: "cancelled", error: outcome.error }
            : { status: "deferred", reason: outcome.reason };
        }
        const settledOutcome = outcome;
        // Adoption settles the original started record because it did not start another lane.
        // Journal writes run one at a time, so seq order is settle order.
        const turn = journalChain.then(() => settleLane(call, settledOutcome, adoption?.attempt ?? attempt));
        journalChain = turn.catch(() => undefined);
        await turn;
      } finally {
        inFlight -= 1;
        wake();
      }
    })();
  };

  const pickDeliverable = (): { readonly call: Call; readonly deliverable: Deliverable } | undefined => {
    let best: { call: Call; deliverable: Deliverable } | undefined;
    for (const [stepId, i] of pendingByStep) {
      const deliverable = available.get(stepId);
      if (deliverable === undefined) continue;
      if (best === undefined || deliverable.seq < best.deliverable.seq) best = { call: calls.get(i)!, deliverable };
    }
    return best;
  };

  const waitForLanes = async (graceMs: number): Promise<void> => {
    const deadline = Date.now() + graceMs;
    while (inFlight > 0 && Date.now() < deadline) {
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([sleep(), new Promise<void>((resolve) => { timer = setTimeout(resolve, Math.max(1, deadline - Date.now())); })]);
      if (timer !== undefined) clearTimeout(timer);
    }
  };

  let session: OrchestrationInterpreterSession | undefined;

  // One driver per run: an in-process mark on the journal object, plus the run lock file when there is a path.
  const lockPath = input.lockPath ?? journalRunLockPath(input.journal);
  let runLock: OrchestrationRunLock | undefined;
  let journalMarked = false;
  const takeRunLock = async (): Promise<void> => {
    const active = activeRunsByJournal.get(input.journal) ?? new Set<string>();
    if (active.has(runId)) throw new RunEnd("refused", "run_locked", `another driver (pid ${process.pid}) is running orchestration run ${runId} on this journal`);
    active.add(runId);
    activeRunsByJournal.set(input.journal, active);
    journalMarked = true;
    if (lockPath === undefined) return;
    try {
      runLock = await acquireOrchestrationRunLock(lockPath, runId);
    } catch (lockError) {
      if (lockError instanceof OrchestrationRunLockedError) throw new RunEnd("refused", "run_locked", lockError.message);
      throw new RunEnd("paused", "run_lock_failed", errorText(lockError));
    }
  };
  const releaseRunLock = async (): Promise<void> => {
    const held = runLock;
    runLock = undefined;
    await held?.release().catch(() => undefined);
    if (!journalMarked) return;
    journalMarked = false;
    const active = activeRunsByJournal.get(input.journal);
    active?.delete(runId);
    if (active?.size === 0) activeRunsByJournal.delete(input.journal);
  };

  const drive = async (): Promise<void> => {
    // A lone surrogate encodes as U+FFFD, so the sha256 of the UTF-8 bytes would not identify the string sent to the host.
    if (Buffer.from(input.script, "utf8").toString("utf8") !== input.script) {
      const why = "the script holds a lone surrogate, so its sha256 does not identify it";
      throw bound ? new RunEnd("refused", "script_not_approved", why) : new RunEnd("refused", "script_refused", why);
    }
    // First gate: an approval for other bytes stops the run before any lock, journal read, header or spawn.
    if (!approvalMatches) throw new RunEnd("refused", "script_not_approved", "the script's sha256 differs from the approved sha256; approve this exact script to run it");
    const argsSha256 = orchestrationArgsSha256(input.args);
    const approvedArgsSha256 = input.approval === undefined ? undefined : ownField(input.approval, "argsSha256");
    if (approvedArgsSha256 !== undefined && approvedArgsSha256 !== argsSha256) {
      throw new RunEnd("refused", "script_not_approved", "the args' sha256 differs from the approved sha256; approve these exact args to run the script");
    }
    // The off switch stops a run, bound or not, before the lock, the journal and the interpreter; it is read again before each new lane.
    if (offSwitchSet()) throw new RunEnd("refused", "orchestration_scripts_off", "orchestration scripts are switched off");
    if (input.unsafeSkipStaticScanForTests !== true) {
      const found = scanOrchestrationScript(input.script);
      if (found.length > 0) {
        findings = found;
        const networkError = orchestrationNetworkScanError(found);
        if (networkError !== undefined) throw new RunEnd("refused", "network_disabled", networkError);
        throw new RunEnd("refused", "script_refused", `the script uses ${found.map((finding) => finding.token).join(", ")}`);
      }
    }
    if (Buffer.byteLength(input.script, "utf8") > ORCHESTRATION_SCRIPT_BOUNDS.scriptBytes) throw new RunEnd("refused", "script_too_large", "the script is over 64 KiB");
    // The shape gate parses the text the engine compiles; unsafeSkipStaticScanForTests does not skip it.
    await loadOrchestrationScriptParser();
    const shape = checkOrchestrationScriptShape(input.script);
    if (shape.length > 0) {
      shapeFindings = shape;
      const first = shape[0]!;
      const where = `${first.message} (line ${first.line}, column ${first.column})`;
      if (first.reason === "syntax") throw new RunEnd("failed", "script_syntax_error", `the script does not parse: ${where}`);
      if (first.reason === "parser_unavailable") throw new RunEnd("refused", "parser_unavailable", `the script cannot be checked: ${first.message}`);
      throw new RunEnd("refused", "script_refused", `the script leaves its wrapper: ${where}`);
    }
    const argsText = JSON.stringify(input.args ?? null);
    if (Buffer.byteLength(argsText, "utf8") > ORCHESTRATION_SCRIPT_BOUNDS.argsBytes) throw new RunEnd("refused", "args_too_large", "args are over 64 KiB serialized");

    // The run lock comes after every refusal above and before the journal is read, written or the script started.
    await takeRunLock();

    let replay;
    try {
      replay = await loadOrchestrationReplay(input.journal, runId, { retryFailed });
    } catch (loadError) {
      if (loadError instanceof OrchestrationJournalError) {
        throw new RunEnd(loadError.code === "journal_binding_mismatch" ? "refused" : "failed", loadError.code, loadError.message);
      }
      throw new RunEnd("paused", "journal_read_failed", errorText(loadError));
    }
    // A missing journal replays as empty. An explicit relaunch cannot create its first attempt.
    if (input.requireExistingRun === true && replay.attempt === 1) {
      throw new RunEnd("refused", ORCHESTRATION_RUN_NOT_FOUND,
        `The journal for orchestration script run ${runId} is missing. ${ORCHESTRATION_RUN_NOT_FOUND_NEXT_STEP}`);
    }
    const permissionChanged = permissionRefusal();
    if (permissionChanged !== undefined) throw permissionChanged;
    journaledLanes = replay.journaledLanes;
    const resumeSessionId = input.resume === undefined ? undefined : ownField(input.resume, "sessionId");
    const resumePrincipalId = input.resume === undefined ? undefined : ownField(input.resume, "principalId");
    const approverIdentity = {
      ...(resumeSessionId !== undefined ? { sessionId: resumeSessionId } : {}),
      ...(resumePrincipalId !== undefined ? { principalId: resumePrincipalId } : {})
    };
    // A journal that ran under an approval does not continue without one.
    if (!bound && replay.headers.some((header) => header.approvedScriptSha256 !== undefined || header.malformed)) {
      throw new RunEnd("refused", "fresh_approval_required", "this run was started under an approval; resume it with an approval of its script");
    }
    // (e) is checked here, before the header and the interpreter; a fresh approval does not override it.
    if (bound && replay.recordBindingMismatch !== undefined) {
      throw new RunEnd("refused", "journal_binding_mismatch", replay.recordBindingMismatch);
    }
    if (bound && replay.headers.length > 0) {
      const mismatch = journalBindingMismatch(replay.headers, runId, scriptHash);
      if (mismatch !== undefined) throw new RunEnd("refused", "journal_binding_mismatch", mismatch);
      // Carry-forward checks apply at lane admission; replaying journaled answers needs no new approval.
      freshApprovalNeeded = input.resume?.freshApproval === true ? undefined : approvalCarryRefusal(replay.headers, {
        ...approverIdentity,
        processInstance: input.resume?.processInstance ?? ORCHESTRATION_PROCESS_INSTANCE
      }, argsSha256);
      // (d) under the original approval: the lane cap is the smallest maxAgents a bound attempt ran under since the
      // approval was last given.
      if (input.resume?.freshApproval !== true) {
        for (const header of replay.headers) {
          if (header.approvedScriptSha256 === undefined) continue;
          if (header.freshApproval === true) approvedLaneCap = Number.POSITIVE_INFINITY;
          if (header.maxAgents !== undefined) approvedLaneCap = Math.min(approvedLaneCap, header.maxAgents);
        }
      }
    }
    const priorLanes = new Map<string, { lane: OrchestrationLaneAdoption; attempt: number; call: OrchestrationAgentCallInput }>();
    // The driver lock is released on pause, but a detached lane can still run in the original process.
    // While it can hold the lane or its answer, only that process can reconcile it through the local launcher.
    if (runLock !== undefined) {
      const holder = runLock.holder;
      for (const [stepId, unfinished] of replay.unfinishedLanes) {
        const { owner } = unfinished;
        if (owner === undefined) {
          const lane = input.launcher.findPriorLane?.(stepId, unfinished.attempt);
          if (lane?.status !== undefined) {
            priorLanes.set(stepId, { lane, ...unfinished });
          } else if (input.launcher.hasLocalTerminalLane?.(stepId, unfinished.attempt, !replay.repeatedLaneSteps.has(stepId)) !== true) {
            throw new RunEnd("refused", "run_locked", `ownership of an unfinished lane of orchestration run ${runId} is unknown; no local lane can be reconciled`);
          }
          continue;
        }
        if (owner.pid === holder.pid && owner.startTime === holder.startTime) continue;
        if (!orchestrationProcessIsGone(owner)) {
          throw new RunEnd("refused", "run_locked", `another process (pid ${owner.pid}) holds an unfinished lane of orchestration run ${runId}`);
        }
      }
    }
    // A new approval does not change the roster identity of an existing journal.
    rosterBinding = replay.headers.find((header) => header.approvedRoster !== undefined)?.approvedRoster ?? callRosterBinding;
    const roster = rosterBinding === undefined ? input.roster ?? getRoster() : readApprovedOrchestrationRoster(getRoster, rosterBinding);
    if (callRosterBinding !== undefined && callRosterBinding.fingerprint !== rosterBinding?.fingerprint) {
      readApprovedOrchestrationRoster(() => roster, callRosterBinding);
    }
    for (const descriptor of roster) {
      fingerprints.set(descriptor.id, orchestrationAgentFingerprint(descriptor));
      if (descriptor.scope === "read-only") allowed.add(descriptor.id);
    }
    const interpreterRoster = roster.map((descriptor) => ({ id: descriptor.id, allowed: allowed.has(descriptor.id) }));
    attempt = replay.attempt;
    nextSeq = replay.nextSeq;
    scriptChanged = replay.previousScriptHash !== undefined && replay.previousScriptHash !== scriptHash;
    for (const entry of replay.deliverable) available.set(entry.stepId, { ...entry, replayed: true });
    const header = orchestrationRunHeaderRecord({
      runId, attempt, scriptHash, argsHash: orchestrationArgsHash(input.args ?? null), limits, rosterIds: [...allowed], opening: true,
      ...(bound
        ? {
            approvedScriptSha256: scriptHash,
            ...(freshApprovalNeeded === undefined ? { approvedArgsSha256: argsSha256 } : {}),
            ...(rosterBinding !== undefined ? { approvedRoster: rosterBinding } : {}),
            approver: input.approval?.approver ?? "operator",
            ...(input.approval?.approvedBy !== undefined ? { approvedBy: input.approval.approvedBy, approvedSurface: "console" as const } : {}),
            processInstance: input.resume?.processInstance ?? ORCHESTRATION_PROCESS_INSTANCE,
            ...approverIdentity,
            ...(input.resume?.freshApproval !== undefined ? { freshApproval: input.resume.freshApproval } : {})
          }
        : {})
    });
    try {
      await input.journal.save(header);
      headerSaved = true;
    } catch (saveError) {
      throw new RunEnd("paused", "journal_write_failed", errorText(saveError));
    }
    let sandbox: OrchestrationSandboxReceipt = { backend: null, image: null, network: null, probe: "not_run" };
    try {
      await hostExchange(async () => {
        const refusal = permissionRefusal();
        if (refusal !== undefined) throw refusal;
        session = await input.host.open({ script: input.script, args: input.args ?? null, limits, roster: interpreterRoster }, {
          signal: controller.signal,
          onSandboxReceipt: (receipt) => { sandbox = receipt; }
        });
        if (input.host.kind === "inline") sandbox = { backend: "inline", image: null, network: "none", probe: "inline" };
      });
    } finally {
      // The header's approval-bound input stays fixed; the probe result is durable before the script is sent.
      try {
        await input.journal.save({ ...header, status: "succeeded", result: { sandbox: { ...sandbox } } });
      } catch (saveError) {
        throw new RunEnd("paused", "journal_write_failed", errorText(saveError));
      }
    }
    let state = await engineStep(() => {
      const refusal = permissionRefusal();
      if (refusal !== undefined) throw refusal;
      return session!.start();
    });
    for (const [stepId, unfinished] of replay.unfinishedLanes) {
      if (priorLanes.has(stepId)) continue;
      const lane = input.launcher.findPriorLane?.(stepId, unfinished.attempt);
      if (lane !== undefined) priorLanes.set(stepId, { lane, ...unfinished });
    }
    const reconcileRefusedLane = (): Promise<void> | undefined => {
      for (const [stepId, prior] of priorLanes) {
        if (prior.lane.status !== "refused_before_dispatch") continue;
        // The prior attempt detached before it could record the refusal. Return its slot before admitting another lane.
        const refusal = prior.lane.refusalReason ?? AGENT_DEFINITION_CHANGED;
        const turn = journalChain.then(() => saveDeferredLane(stepId, prior.call, prior.attempt, refusal));
        journalChain = turn.then(() => undefined, () => undefined);
        return turn.then(() => {
          journaledLanes -= 1;
          priorLanes.delete(stepId);
        }, (saveError) => {
          throw new RunEnd("paused", "journal_write_failed", errorText(saveError));
        });
      }
      return undefined;
    };
    for (;;) {
      const reconciled = reconcileRefusedLane();
      if (reconciled !== undefined) {
        await reconciled;
        continue;
      }
      if (state.status === "done") {
        result = state.result ?? null;
        status = "done";
        return;
      }
      if (state.status === "failed") {
        throw new RunEnd("failed", state.reason ?? "script_error", state.error !== undefined ? `${state.error.name}: ${state.error.message}` : undefined);
      }
      throwIfStopped();
      const next = pickDeliverable();
      if (next !== undefined) {
        next.call.phase = "delivered";
        pendingByStep.delete(next.call.stepId);
        available.delete(next.call.stepId);
        if (next.deliverable.replayed) counts.replayed += 1;
        state = await engineStep(() => session!.deliver(next.call.request.i, next.deliverable.outcome));
        continue;
      }
      let blockedByDetachedLane = false;
      if (deferredReason === undefined) {
        for (const i of pendingByStep.values()) {
          const call = calls.get(i)!;
          if (call.phase === "pending") {
            call.phase = "queued";
            queue.push(i);
          }
        }
        queue.sort((a, b) => a - b);
        while (queue.length > 0 && stopReason === undefined) {
          const call = calls.get(queue[0]!)!;
          const prior = priorLanes.get(call.stepId);
          const adoption = prior?.lane.status === "running" || prior?.lane.status === "done" ? prior : undefined;
          if (adoption === undefined && inFlight >= laneCaps.maxConcurrentLanes) break;
          checkLaunchAllowance(adoption !== undefined);
          if (adoption === undefined) {
            let otherRunning = 0;
            for (const { lane } of priorLanes.values()) {
              if (lane.status === "running") otherRunning += 1;
            }
            if (inFlight + otherRunning >= laneCaps.maxConcurrentLanes) {
              blockedByDetachedLane = true;
              break;
            }
          }
          const refusal = laneRefusal(call);
          if (refusal !== undefined) throw new RunEnd("failed", "lane_refused", `the lane for agent ${call.request.agent} was refused: ${refusal}`);
          queue.shift();
          priorLanes.delete(call.stepId);
          launch(call, adoption);
        }
      }
      if (inFlight === 0) {
        if (deferredReason !== undefined) throw new RunEnd("paused", deferredReason, "a lane could not start in this call; call again with runId to resume");
        if (queue.length === 0) throw new RunEnd("failed", "script_stalled", "the script is waiting on a promise that nothing can settle");
      }
      await sleep(blockedByDetachedLane ? DETACHED_LANE_POLL_MS : undefined);
    }
  };

  // Waits for every lane of this attempt to end (however long past the stop grace), then lets the run go.
  const releaseRunLockAfterLanes = async (): Promise<void> => {
    while (inFlight > 0) await sleep();
    await releaseRunLock();
  };

  const settled = (async (): Promise<OrchestrationRunSnapshot> => {
    try {
      try {
        await drive();
      } catch (end) {
        if (end instanceof RunEnd) {
          status = end.endStatus;
          reason = end.endReason;
          if (end.endError !== undefined) error = end.endReason === "journal_binding_mismatch" ? journalBindingMismatchMessage(end.endError) : end.endError;
        } else if (end instanceof OrchestrationRosterChangedError) {
          status = "refused";
          reason = AGENT_DEFINITION_CHANGED;
          error = end.message;
        } else if (end instanceof OrchestrationHostError) {
          // The host also checks the off switch. At the run surface it is the same refusal as the driver's check.
          const disabled = end.code === "scripts_disabled";
          status = disabled ? "refused" : "failed";
          reason = disabled ? "orchestration_scripts_off" : end.code;
          error = end.message;
        } else {
          status = "failed";
          reason = "engine_error";
          error = errorText(end);
        }
      } finally {
        input.signal?.removeEventListener("abort", onSignal);
        try {
          session?.dispose();
        } catch {
          // A session that fails to clean up (a work directory rmSync refuses) does not change how the run ended.
        }
        if (inFlight > 0) {
          controller.abort();
          await waitForLanes(STOP_GRACE_MS);
        }
        await journalChain;
        closed = true;
        queue.length = 0;
      }
      if (attempt > 0 && headerSaved) {
        await input.journal.save(orchestrationRunFinalRecord({
          runId, attempt, status,
          ...(result !== undefined ? { value: result } : {}),
          ...(error !== undefined ? { error } : {}),
          ...(reason !== undefined ? { reason } : {})
        })).catch(() => undefined);
      }
    } finally {
      // Released after the final record, so a next driver reads a complete attempt. A lane that ignored the abort
      // past the stop grace keeps the lock (and the in-process mark) held while it runs, so no second driver
      // launches its step again while it runs; the run settles without waiting for it.
      if (inFlight === 0) await releaseRunLock();
      else void releaseRunLockAfterLanes();
    }
    return snapshot();
  })();

  return {
    runId,
    snapshot,
    settled,
    abort: (why) => stop(why ?? "aborted")
  };
}

function journalBindingMismatchMessage(detail: string): string {
  return "journal_binding_mismatch: Call run_orchestration_script without runId to start a new run. " +
    `See https://docs.futureagi.com/docs/omega/chat/orchestration-script-runs#refusal-codes for recovery options. Details: ${detail}.`;
}
import { textStart } from "../society/text-start.js";
