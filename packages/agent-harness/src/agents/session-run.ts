import { askAnswerProblem } from "./ask.js";
import type { JsonObject } from "@omega/core";
import { ZERO_SPEND, type OmegaSpend, acquireProcessClaim, OmegaModelSelectionError, ORGANIZED_COMPACTION_PINNED_METADATA_KEY, ProcessClaimBusyError, type Message, type ProcessClaim } from "@omega/core";
import { OmegaAgentSessionError } from "./session-errors.js"; import { fenceStoredSummary } from "./context.js";
import {
  configFingerprint, fingerprintMatches, OMEGA_AGENT_SESSION_BATTERIES_PROTOCOL, OMEGA_AGENT_SESSION_PROTOCOL, parseStoredSession, persistableTranscript, SESSION_ID_PATTERN, SessionSchemaError, sessionProtocolFor, sessionText,
  type SessionBrowserHold, type SessionConfig, type SessionExecution, type SessionMessage, type SessionTodos, type StoredSession
} from "./session-schema.js";
import { preparePrivateDirectories, readStateFile, sessionPaths, sessionRefusal, underMutationLock, workspaceIdentity, writeStateFile, type SessionPaths } from "./session-store.js";
import { WORKSPACE_WRITE_TOOLS } from "./tools.js";
import { assertExtendsHistory, readDecision, type DecisionRecord } from "./decision-record.js";
import { deadTurnLabels } from "./journal.js";
import { recordSessionCheckpoint } from "./session-checkpoints.js";
import type { OmegaAgentResume } from "./decision-types.js";
import type { OmegaAgentRunStatus, OmegaAgentSessionStatus } from "./types.js";

export interface SessionLimits {
  readonly maxMessages: number; readonly maxBytes: number; readonly maxTodoItems: number;
  /** Set when compaction is configured: the hard cap's recovery names it instead of "no compaction". */
  readonly compaction?: string;
}
const limitRecovery = (limits: SessionLimits): string | undefined => limits.compaction === undefined ? undefined
  : `This is the hard storage cap; compaction is configured (${limits.compaction}) but did not keep the session below it. Start a new session id, or raise maxSessionMessages/maxSessionBytes. Raising a cap does not bypass an interrupted-session refusal.`;
/** How long an open or a commit waits for the session's mutation lock (a cancellation stops the wait at once). */
const OPEN_LOCK_MS = 5_000;
/** How long recording a run's outcome (or rolling back an open) waits for that lock, cancellation or not. */
const FINISH_LOCK_MS = 2_000;
const errorText = (error: unknown): string => error instanceof Error ? error.message : String(error);

export function validateSessionId(value: unknown): string {
  if (typeof value !== "string" || !SESSION_ID_PATTERN.test(value)) {
    throw new OmegaAgentSessionError("invalid_id", String(value).slice(0, 80), "session ids are 1-64 characters of A-Z, a-z, 0-9, '_' or '-', starting with a letter or digit",
      "Choose an opaque id; it never names a path.");
  }
  return value;
}

/**
 * Claim, validate and mark one named session as running. Refusals throw before any model/tool call
 * and leave corrupt, foreign or newer state byte-for-byte untouched.
 *
 * Cancellation never strands a `running` marker: the marker is written only after a synchronous check
 * that the run is not aborted and still holds its claim, with no `await` between that check and the
 * write. A cancel before it leaves the session as it was; a cancel after it is recorded by the run's
 * own `finish()`. If the open fails after the marker may have been written, it is rolled back under the
 * lock before the claim is released, and the claim is never released while a state operation is
 * still in flight.
 */
export async function openNamedSession(input: {
  readonly workspaceRoot: string; readonly sessionId: string; readonly config: SessionConfig; readonly limits: SessionLimits;
  /** A configuration a session stored before a default battery (the browser) existed also opens; the run then goes without it. */
  readonly legacyConfig?: SessionConfig;
  readonly task: string; readonly invocationId: string; readonly signal: AbortSignal;
  readonly model?: string;
  readonly validateModel?: (model: string) => void;
  /** Optional first-task context, computed under the session claim before byte admission or its running marker. */
  readonly prepareTask?: () => Promise<string>;
  /** Durable approvals: claim the suspended run this answers instead of starting a new one. */
  readonly resume?: OmegaAgentResume;
  /** With `resume`: the digest of this handle's regenerated system prompt, which must equal the suspended run's. */
  readonly systemDigest?: string;
  /** The caller passed `delegatedApprovals` explicitly; otherwise an idle pre-default session migrates in place. */
  readonly explicitDelegated?: boolean;
}): Promise<NamedSessionRun> {
  const paths = sessionPaths(input.workspaceRoot, input.sessionId);
  const refuse = sessionRefusal(input.sessionId, paths.state, "open");
  await preparePrivateDirectories(paths, refuse).catch((error: unknown) => {
    if (error instanceof OmegaAgentSessionError) throw error;
    return refuse("storage", `its private directories could not be prepared (${errorText(error)})`, openStorageRecovery(paths));
  });
  input.signal.throwIfAborted();
  let claim: ProcessClaim;
  try { claim = acquireProcessClaim(paths.claim); } catch (error) {
    if (!(error instanceof ProcessClaimBusyError)) {
      // EACCES, EROFS, ENOSPC...: a storage refusal like any other, before anything is read or sent.
      return refuse("storage", `its claim file ${paths.claim} could not be created (${errorText(error)})`, openStorageRecovery(paths));
    }
    return refuse("busy", error.owner ? `another run (pid ${error.owner.pid}${error.owner.acquiredAt ? `, since ${error.owner.acquiredAt}` : ""}) holds it` : `its claim is unusable (${error.reason}); remove ${paths.claim} only if no process uses this session`);
  }
  // Set just BEFORE the marker write: an atomic replace can still throw after its rename.
  let marker: { readonly prior: StoredSession; readonly running: StoredSession } | undefined;
  try {
    const identity = await workspaceIdentity(input.workspaceRoot);
    let decision: DecisionRecord | undefined;
    const opened = await underMutationLock(paths, input.signal, OPEN_LOCK_MS, async () => {
      const read = await readStateFile(paths.state, input.limits.maxBytes, refuse);
      let stored: StoredSession | undefined = read === undefined ? undefined : validStored(read.value, input, identity, refuse);
      // A run that never finished may have left an effect in flight: the journal names it (durable approvals only).
      const uncertain = stored?.execution.state === "running" ? await deadTurnLabels(paths, input.limits.maxBytes) : [];
      if (input.resume !== undefined && stored === undefined) refuse("not_suspended", "it does not exist, so nothing waits for a decision", "Start a run with a task instead.");
      if (input.resume !== undefined && stored?.execution.state === "suspended" && stored.execution.approvalId === input.resume.approvalId) {
        decision = await readDecision(paths, input.limits.maxBytes, input.limits.maxMessages, refuse);
      }
      const admittedTask = input.prepareTask && input.resume === undefined && (stored?.history.length ?? 0) === 0
        && (stored === undefined || stored.execution.state === "idle") ? await input.prepareTask() : input.task;
      // The last await before any write. From here to the marker write everything is synchronous, so an
      // abort either lands before this check (nothing is written) or after the write (finish() records it).
      input.signal.throwIfAborted();
      if (!claim.isHeld()) {
        refuse("claim_lost", "its claim was taken over while it was being opened; nothing was written",
          "Nothing was sent to the model. Another process now owns this session: wait for it to finish, or use a different session id.");
      }
      const now = new Date().toISOString();
      if (stored === undefined) {
        stored = initialSession(input, identity, now);
      } else {
        if (stored.execution.state === "running") {
          // We hold the claim, so the run that marked it is gone without a clean finish.
          const marked: SessionExecution = { state: "interrupted", invocationId: stored.execution.invocationId, startedAt: stored.execution.startedAt,
            detectedAt: now, reason: "run-did-not-finish", uncommittedTools: uncertain };
          writeStateFile(paths.state, JSON.stringify({ ...stored, execution: marked, revision: stored.revision + 1, updatedAt: now }));
          stored = { ...stored, execution: marked, revision: stored.revision + 1 };
        }
        if (stored.execution.state === "interrupted") refuse("interrupted", interruptedProblem(stored), interruptedRecovery(stored, paths));
        if (input.resume === undefined && stored.execution.state === "suspended") {
          refuse("suspended", `run ${stored.execution.invocationId} is waiting for decisions on approval ${stored.execution.approvalId} (since ${stored.execution.suspendedAt})`,
            "Answer it with run({ sessionId, resume: { approvalId, decisions } }) (see the run result's pendingApproval), or continue in a new session id.");
        }
      }
      if (input.resume !== undefined) {
        const answered = decision;
        if (answered === undefined || stored.execution.state !== "suspended") {
          return refuse("not_suspended", stored.execution.state === "suspended" ? `it waits on approval ${stored.execution.approvalId}, not ${input.resume.approvalId}` : `it is ${stored.execution.state}, not waiting on approval ${input.resume.approvalId}; nothing was run`,
            "Each suspension is answered once. Read the session's current state before deciding again.");
        }
        checkDecision(answered, stored, input.resume, refuse);
        // Older handoff suspensions did not record the depth ceiling. Never infer authority from a new handle.
        if (input.config.features?.handoffs && answered.limits.maxHandoffs === undefined) {
          refuse("mismatch", "the suspended handoff run has no recorded depth cap; nothing was run",
            "Keep this session for inspection and start a new session; its original handoff limit cannot be recovered safely.");
        }
        // The resumed turn adds a result per call and at least one answer: refuse now, before any effect runs.
        const turnCalls = answered.transcript.at(-1)?.role === "assistant" ? (answered.transcript.at(-1) as { toolCalls?: readonly unknown[] }).toolCalls?.length ?? 0 : 0;
        if (answered.transcript.length + turnCalls + 1 > input.limits.maxMessages) {
          refuse("limit", `the suspended turn needs ${answered.transcript.length + turnCalls + 1} messages, above maxSessionMessages ${input.limits.maxMessages}; nothing was run`,
            "Resume with a larger maxSessionMessages, or continue in a new session id.");
        }
        if (answered.systemDigest !== input.systemDigest) {
          refuse("mismatch", "this handle's instructions or skills differ from the suspended run's, so its turn would continue under other instructions; nothing was run",
            "Resume with the original instructions and skills, or continue in a new session id.");
        }
      }
      const invocationModel = input.resume !== undefined ? stored.invocationModel ?? stored.config.modelId
        : input.model ?? stored.sessionModel ?? input.config.modelId;
      input.validateModel?.(invocationModel);
      // Optional recall is deterministic input, not an unbounded future answer. Reserve its serialized
      // UTF-8 bytes with the session skeleton (including for a new session), before any provider/effect.
      const bytes = admittedTask !== input.task
        ? Buffer.byteLength(JSON.stringify(stored)) + Buffer.byteLength(JSON.stringify({ role: "user", content: admittedTask })) + 1024
        : (read?.bytes ?? 0) + Buffer.byteLength(input.task) + 1024;
      // A completed run adds at least the user turn and an answer; refuse now rather than after a model call.
      if (input.resume === undefined && (stored.history.length + 2 > input.limits.maxMessages || bytes > input.limits.maxBytes)) {
        refuse("limit", `it holds ${stored.history.length} messages / ${read?.bytes ?? 0} bytes; another turn would exceed maxSessionMessages ${input.limits.maxMessages} or maxSessionBytes ${input.limits.maxBytes}`, limitRecovery(input.limits));
      }
      // A resume continues the suspended logical run: same invocation id and start, so the journal and outcome match.
      const execution: SessionExecution = decision !== undefined ? { state: "running", invocationId: decision.invocationId, startedAt: decision.startedAt }
        : { state: "running", invocationId: input.invocationId, startedAt: now };
      const running: StoredSession = { ...stored, invocationModel, revision: stored.revision + 1, updatedAt: now,
        claim: { generation: stored.claim.generation + 1, token: claim.token }, execution };
      const serialized = JSON.stringify(running);
      if (Buffer.byteLength(serialized) > input.limits.maxBytes) refuse("limit", "the running state would exceed maxSessionBytes");
      marker = { prior: stored, running };
      writeStateFile(paths.state, serialized);
      return running;
    });
    return new NamedSessionRun(paths, claim, opened, input.limits, decision, foldsIntoBatteries(opened.config, input.config));
  } catch (error) {
    // Restore the prior state BEFORE the claim is released, so no other run can see this run's marker.
    const restored = marker === undefined || await rollBackMarker(paths, claim, marker, input.limits.maxBytes);
    releaseQuietly(claim);
    if (error instanceof OmegaAgentSessionError || error instanceof OmegaModelSelectionError || input.signal.aborted) throw error;
    return refuse("storage", `its state could not be prepared (${errorText(error)})`, restored ? openStorageRecovery(paths)
      : `Nothing was sent to the model, but this run's start marker could not be rolled back, so the next run refuses the session as interrupted. ${openStorageRecovery(paths)}`);
  }
}

/**
 * The local compaction default adds an empty feature set. Such a session is stored in the featureless v1 format, which
 * the prior release reads, and moves to the batteries format with its first pinned summary (see `foldsIntoBatteries`).
 */
function storedConfig(config: SessionConfig): SessionConfig {
  if (config.features === undefined || Object.keys(config.features).length > 0) return config;
  const { features: _empty, ...plain } = config;
  return plain;
}
/** A featureless v1 session opened with only the compaction default: its first pinned summary moves it to the batteries format. */
function foldsIntoBatteries(stored: SessionConfig, config: SessionConfig): boolean {
  return stored.features === undefined && config.features !== undefined && Object.keys(config.features).length === 0;
}

function initialSession(input: Pick<Parameters<typeof openNamedSession>[0], "sessionId" | "config">, identity: StoredSession["workspace"], now: string): StoredSession {
  const config = storedConfig(input.config);
  return { protocol: sessionProtocolFor(config), sessionId: input.sessionId, workspace: identity, config, fingerprint: configFingerprint(config),
    revision: 1, createdAt: now, updatedAt: now, claim: { generation: 0, token: null }, execution: { state: "idle" }, lastRun: null, history: [],
    todos: { ordinal: 0, goals: { protocol: "omega-goal-stack-snapshot/v1", counter: 0, open: [], closed: [] } },
    ...(input.config.features?.budgets !== undefined ? { spend: { ...ZERO_SPEND } } : {}) };
}

/** The handle validates the choice first. A live run excludes this mutation; a suspension keeps its frozen model. */
export async function setNamedSessionModel(input: Pick<Parameters<typeof openNamedSession>[0], "workspaceRoot" | "sessionId" | "config" | "legacyConfig" | "limits" | "explicitDelegated"> & { readonly model: string | null }): Promise<void> {
  const paths = sessionPaths(input.workspaceRoot, input.sessionId), refuse = sessionRefusal(input.sessionId, paths.state, "open");
  let claim: ProcessClaim | undefined;
  try {
    await preparePrivateDirectories(paths, refuse);
    claim = acquireProcessClaim(paths.claim);
    const held = claim, identity = await workspaceIdentity(input.workspaceRoot);
    await underMutationLock(paths, undefined, OPEN_LOCK_MS, async () => {
      const read = await readStateFile(paths.state, input.limits.maxBytes, refuse);
      const now = new Date().toISOString();
      const stored = read === undefined ? initialSession(input, identity, now) : validStored(read.value, input, identity, refuse);
      const next: StoredSession = { ...stored, sessionModel: input.model, revision: stored.revision + 1, updatedAt: now };
      const serialized = JSON.stringify(next);
      if (Buffer.byteLength(serialized) > input.limits.maxBytes) refuse("limit", "the model update would exceed maxSessionBytes");
      if (!held.isHeld()) refuse("claim_lost", "its claim was taken over; the model was not changed");
      writeStateFile(paths.state, serialized);
    });
  } catch (error) {
    if (error instanceof OmegaAgentSessionError) throw error;
    if (error instanceof ProcessClaimBusyError) return refuse("busy", "another operation holds this session");
    return refuse("storage", `its model could not be updated (${errorText(error)})`);
  } finally { if (claim) releaseQuietly(claim); }
}

/** Parse and identify stored state: corrupt, foreign or differently configured state is refused untouched. */
function validStored(value: unknown, input: { readonly sessionId: string; readonly limits: SessionLimits; readonly config: SessionConfig; readonly legacyConfig?: SessionConfig; readonly explicitDelegated?: boolean },
  identity: { root: string; device: string; inode: string }, refuse: ReturnType<typeof sessionRefusal>): StoredSession {
  let stored: StoredSession;
  try { stored = parseStoredSession(value, { maxMessages: input.limits.maxMessages, maxTodoItems: input.config.maxTodoItems }); }
  catch (error) {
    if (!(error instanceof SessionSchemaError)) throw error;
    return refuse(/unsupported protocol/.test(error.message) ? "unsupported_version" : "corrupt", `stored state is invalid (${error.message})`);
  }
  if (stored.sessionId !== input.sessionId) refuse("corrupt", "stored state names a different session id");
  if (stored.workspace.root !== identity.root || stored.workspace.device !== identity.device || stored.workspace.inode !== identity.inode) {
    refuse("mismatch", `it was created for workspace ${stored.workspace.root} (device ${stored.workspace.device}, inode ${stored.workspace.inode}), not this one`);
  }
  // Verify the original hash in parseStoredSession; normalize only modelId for compatibility, without rewriting legacy identity.
  if (!fingerprintMatches(stored, input.config, input.legacyConfig)) {
    // Created before delegated approvals became the default: same identity apart from that one default. Upgrade in
    // place, idle sessions only. A session stored before the browser default as well keeps its browser-less tool set.
    for (const candidate of [input.config, ...(input.legacyConfig ? [input.legacyConfig] : [])]) {
      const legacy = withoutDefaultedDelegation(candidate, input.explicitDelegated === true);
      if (legacy !== undefined && stored.execution.state === "idle" && stored.fingerprint === configFingerprint({ ...legacy, modelId: stored.config.modelId })) {
        const config = { ...candidate, modelId: stored.config.modelId };
        return { ...stored, config, fingerprint: configFingerprint(config) };
      }
    }
    const legacyHint = withoutDefaultedDelegation(input.config, input.explicitDelegated === true) === undefined ? "" : "; a session created before delegated approvals became the default resumes with delegatedApprovals: 'deny'";
    refuse("mismatch", `it was created with model ${stored.config.modelId}, profile ${stored.config.profileId}, ${stored.config.maxTodoItems} todos, tools [${stored.config.tools.join(", ")}] and ${stored.config.features ? `features ${JSON.stringify(stored.config.features)}` : "no context/memory features"}${legacyHint}`);
  }
  return stored;
}

/** The config without the defaulted `decisions.delegatedApprovals`, or undefined when the caller set it or it is not there. */
function withoutDefaultedDelegation(config: SessionConfig, explicit: boolean): SessionConfig | undefined {
  const features = config.features as { decisions?: { delegatedApprovals?: unknown } } | undefined;
  const decisions = features?.decisions;
  if (explicit || decisions === undefined || decisions.delegatedApprovals !== "suspend") return undefined;
  const { delegatedApprovals: _dropped, ...rest } = decisions;
  return { ...config, features: { ...(features as object), decisions: rest } as JsonObject };
}

/** The decision record must be this suspension's, continue the committed history, and get exactly one decision per request. */
function checkDecision(record: DecisionRecord, stored: StoredSession, resume: OmegaAgentResume, refuse: ReturnType<typeof sessionRefusal>): void {
  const e = stored.execution as Extract<SessionExecution, { state: "suspended" }>;
  if (record.sessionId !== stored.sessionId || record.approvalId !== e.approvalId || record.invocationId !== e.invocationId) refuse("corrupt", "the decision record belongs to another suspension");
  try { assertExtendsHistory({ ...record, transcript: fenceStoredSummaries(record.transcript) }, fenceStoredSummaries(stored.history)); }
  catch (error) { return refuse("corrupt", `the decision record is invalid (${errorText(error)})`); }
  const keys = Object.keys(resume.decisions ?? {}).sort();
  const expected = record.requests.filter((r) => r.ask === undefined).map((r) => r.callId).sort();
  if (keys.length !== expected.length || keys.some((key, i) => key !== expected[i]) || keys.some((key) => typeof resume.decisions[key] !== "boolean")) {
    refuse("not_suspended", `the resume must decide exactly the pending calls [${expected.join(", ")}] with true or false; it named [${keys.join(", ")}]. Nothing was run`,
      "Send one boolean decision per pending callId that does not ask a question.");
  }
  const asked = record.requests.filter((r) => r.ask !== undefined);
  const answers = Object.hasOwn(resume, "answers") ? resume.answers : undefined;
  if (answers !== undefined && (answers === null || typeof answers !== "object" || Array.isArray(answers))) {
    refuse("not_suspended", "the resume's answers must be an object keyed by callId. Nothing was run", "Send one JSON answer per pending call that asks a question.");
  }
  const answered = Object.keys(answers ?? {}).sort();
  const wanted = asked.map((r) => r.callId).sort();
  if (answered.length !== wanted.length || answered.some((key, i) => key !== wanted[i])) {
    refuse("not_suspended", `the resume must answer exactly the pending questions [${wanted.join(", ")}]; it answered [${answered.join(", ")}]. Nothing was run`,
      "Send one JSON answer per pending call that asks a question, under its callId.");
  }
  // The answer is untrusted: size and schema are checked before anything runs, and the refusal never repeats the value.
  for (const request of asked) {
    const problem = askAnswerProblem(request.ask!.schema, Object.hasOwn(answers!, request.callId) ? answers![request.callId] : undefined);
    if (problem) refuse("not_suspended", `the answer for ${request.callId} is refused: ${problem}. Nothing was run and the session still waits`, "Send an answer that matches the question's schema.");
  }
}

function openStorageRecovery(paths: SessionPaths): string {
  return `Nothing was sent to the model and the committed conversation is unchanged. Make sure ${paths.dir} is writable by this user and has free space, ` +
    `and that no other process holds ${paths.lock}, then retry; remove ${paths.dir} only to discard the session.`;
}

/**
 * An open that failed after its `running` marker may have been written puts the prior state back, fenced
 * on this claim's token (a marker that was never written, or that another owner replaced, is left alone).
 * Returns false only when a marker of this run may remain; the next open then reports it as interrupted.
 */
async function rollBackMarker(paths: SessionPaths, claim: ProcessClaim, marker: { readonly prior: StoredSession; readonly running: StoredSession }, maxBytes: number): Promise<boolean> {
  try {
    return await underMutationLock(paths, undefined, FINISH_LOCK_MS, async () => {
      const read = await readStateFile(paths.state, maxBytes, sessionRefusal(marker.running.sessionId, paths.state, "open"));
      if ((read?.value as { claim?: { token?: unknown } } | undefined)?.claim?.token !== claim.token) return true;
      if (!claim.isHeld()) return false;
      writeStateFile(paths.state, JSON.stringify({ ...marker.prior, revision: marker.running.revision + 1, updatedAt: new Date().toISOString(),
        claim: { generation: marker.running.claim.generation, token: null } }));
      return true;
    });
  } catch { return false; }
}

/**
 * An unremovable claim (for example an unwritable directory) stays on disk naming this live process:
 * other processes are refused until it exits, and this process may retake it. Never a second owner.
 */
function releaseQuietly(claim: ProcessClaim): void {
  try { claim.release(); } catch { /* reported by the failed state write, if any */ }
}

function interruptedProblem(stored: StoredSession): string {
  const e = stored.execution as Extract<SessionExecution, { state: "interrupted" }>;
  const tools = e.uncommittedTools.length ? `; uncommitted tool calls: ${e.uncommittedTools.join(", ")}` : "";
  return `run ${e.invocationId} (started ${e.startedAt}) was interrupted (${e.reason}${tools}); its effects after the last committed turn are unknown and are never replayed`;
}
function interruptedRecovery(stored: StoredSession, paths: SessionPaths): string {
  const kept = `The committed conversation (revision ${stored.revision}, ${stored.history.length} messages) is kept at ${paths.state}. `;
  if (stored.config.features?.decisions !== undefined) {
    return kept + "Inspect the workspace and every effect named above, then call reconcile({ sessionId, outcomes }) declaring each one applied, not_applied or unknown " +
      `(nothing is re-run; the session continues from the committed conversation), or continue in a new session id; remove ${paths.dir} to discard this session.`;
  }
  return kept + `Inspect the workspace, then continue in a new session id (--session <new-id>); remove ${paths.dir} to discard this session.`;
}

/** Restore only the runtime metadata represented in the session schema. */
export function runtimeMessages(messages: readonly SessionMessage[]): Message[] {
  return structuredClone(fenceStoredSummaries(messages)).map(message => {
    if (message.role !== "user") return message;
    const { pinned, runtimeContinuation, ...m } = message as SessionMessage & { pinned?: true; runtimeContinuation?: string };
    if (!pinned && runtimeContinuation === undefined) return m;
    return { ...m, metadata: { ...(pinned ? { [ORGANIZED_COMPACTION_PINNED_METADATA_KEY]: true } : {}),
      ...(runtimeContinuation !== undefined ? { runtimeContinuation } : {}) } };
  }) as unknown as Message[];
}

/** One claimed, running named session: commits turn boundaries and records the outcome. */
export class NamedSessionRun {
  readonly restored: readonly SessionMessage[];
  readonly restoredTodos: SessionTodos;
  /** The origins the browser held a question for when the previous run ended; empty for a new session. */
  readonly restoredBrowserHolds: readonly SessionBrowserHold[];
  /** True when the previous run's held origins did not all fit in the stored list. */
  readonly restoredBrowserHoldsOverflow: boolean;
  /** The origins where a secret fill asks that the previous run stored beside its holds. */
  readonly restoredBrowserSecretOrigins: readonly string[];
  /** True when the previous run set the secret-fill overflow mark: every secret fill asks, whatever the host has approved. */
  readonly restoredBrowserSecretOverflow: boolean;
  private browserHolds: () => BrowserHoldsNow;
  private history: readonly SessionMessage[];
  private todos: SessionTodos;
  private revision: number;
  private spent: OmegaSpend | undefined;
  private segmentModelCalls: () => number = () => 0;
  private segmentToolCalls: () => number = () => 0;
  private uncommitted: string[] = [];
  private readonly token: string;
  /** Compaction summaries this run produced; only these may replace committed history. */
  private readonly summaries = new Set<string>();

  constructor(private readonly paths: SessionPaths, private readonly claim: ProcessClaim, private state: StoredSession, private readonly limits: SessionLimits,
    /** Set when this run resumes a suspension: its validated record. */
    readonly resumed?: DecisionRecord,
    /** A featureless v1 session under the compaction default: the write that first stores a pinned summary moves it to the batteries format. */
    private readonly foldable = false) {
    this.history = fenceStoredSummaries(state.history); this.restored = this.history;
    this.restoredTodos = state.todos; this.todos = state.todos;
    this.restoredBrowserHolds = state.browserHolds ?? []; this.restoredBrowserHoldsOverflow = state.browserHoldsOverflow === true;
    this.restoredBrowserSecretOrigins = state.browserSecretOrigins ?? []; this.restoredBrowserSecretOverflow = state.browserSecretOverflow === true;
    this.browserHolds = () => ({ holds: this.restoredBrowserHolds, overflow: this.restoredBrowserHoldsOverflow, secretOrigins: this.restoredBrowserSecretOrigins, secretOverflow: this.restoredBrowserSecretOverflow });
    this.revision = state.revision; this.token = claim.token; this.spent = state.spend;
  }

  /** The opening total plus this segment, never the already-counted part of a resumed logical run. */
  get modelCalls(): number { return (this.state.modelCalls ?? 0) + this.segmentModelCalls(); }
  get modelId(): string { return this.state.invocationModel ?? this.state.config.modelId; }
  /** The tool names this session was created with (a legacy session lacks the browser's). */
  get configTools(): readonly string[] { return this.state.config.tools; }
  trackModelCalls(segment: () => number): void { this.segmentModelCalls = segment; }
  get toolCalls(): number { return (this.state.toolCalls ?? 0) + this.segmentToolCalls(); }
  trackToolCalls(segment: () => number): void { this.segmentToolCalls = segment; }
  /** From now on this run writes the browser's held origins (read at each write) in place of the restored ones. */
  trackBrowserHolds(current: () => BrowserHoldsNow): void { this.browserHolds = current; }
  get spend(): OmegaSpend | undefined { return this.spent && { ...this.spent }; }
  /** Reservation/settlement durability shares the existing fenced session writer and claim. */
  async recordSpend(spend: OmegaSpend): Promise<void> {
    const refuse = sessionRefusal(this.id, this.paths.state, "commit");
    await this.write(undefined, OPEN_LOCK_MS, refuse, (current) => ({ ...current, spend }));
    this.spent = { ...spend };
  }
  get id(): string { return this.state.sessionId; }
  get dir(): string { return this.paths.dir; }
  get sessionPaths(): SessionPaths { return this.paths; }
  /** The logical run id (kept across resumes) and when it started. */
  get invocation(): { readonly id: string; readonly startedAt: string } {
    const e = this.state.execution as { invocationId: string; startedAt: string };
    return { id: e.invocationId, startedAt: e.startedAt };
  }
  /** Committed history in stored form. */
  get committedHistory(): readonly SessionMessage[] { return this.history; }
  get committedTodos(): SessionTodos { return this.todos; }
  /** Committed messages right now (after any compaction this run committed). */
  get committedMessages(): number { return this.history.length; }
  /** Committed history in the runtime's message shape (passed as `history`, never as instructions). */
  historyMessages(): Message[] { return runtimeMessages(this.history); }
  /** Register a summary this run produced, so a commit led by it is accepted as a compaction. */
  acceptSummary(text: string): void { this.summaries.add(text); }

  /** `write` is the run's own write class (MCP tools and the sandboxed shell included). */
  toolStarted(name: string, callId: string, write = WORKSPACE_WRITE_TOOLS.has(name)): void {
    if (write) this.uncommitted.push(`${name}:${callId}`.slice(0, 300));
  }

  /** Persist one committed turn boundary and its matching todo snapshot. Throws; never half-writes. */
  async commit(messages: readonly Message[], todos: SessionTodos, signal: AbortSignal): Promise<void> {
    const refuse = sessionRefusal(this.id, this.paths.state, "commit");
    const history = this.transcript(messages, refuse);
    await this.write(signal, OPEN_LOCK_MS, refuse, (current) => ({ ...current, history, todos }), "committed");
    this.history = history; this.todos = todos; this.uncommitted = [];
  }

  /**
   * Record the run's outcome and release the claim. `completed` also commits the final answer.
   * Never throws: a failed write is reported as non-durable, and the stored `running` marker then
   * makes the next open report the run as interrupted.
   */
  async finish(outcome: {
    readonly status: OmegaAgentRunStatus; readonly messages?: readonly Message[]; readonly todos: SessionTodos;
    /** Writes whose outcome is unknown however the run ended (`memory_remember:<callId>`); a commit never clears them. */
    readonly unresolved?: readonly string[];
    /** Durable approvals: the run stopped at a pending approval whose decision record is already written. */
    readonly suspended?: { readonly approvalId: string; readonly at: string };
  }): Promise<{ status: OmegaAgentSessionStatus; error?: OmegaAgentSessionError }> {
    const refuse = sessionRefusal(this.id, this.paths.state, "finish");
    let error: OmegaAgentSessionError | undefined;
    let history = this.history, todos = this.todos;
    const unresolved = outcome.unresolved ?? [];
    // A run with an unresolved write never completes: its final answer is not committed.
    if (outcome.status === "completed" && unresolved.length === 0) {
      try { history = this.transcript(outcome.messages ?? [], refuse); todos = outcome.todos; }
      catch (caught) { error = caught as OmegaAgentSessionError; }
    }
    const completed = outcome.status === "completed" && unresolved.length === 0 && error === undefined;
    const now = new Date().toISOString();
    const uncommitted = [...new Set([...unresolved, ...this.uncommitted])];
    const { id: invocationId, startedAt } = this.invocation;
    // A suspension is clean only with nothing unknown: its calls wait for decisions and nothing of the turn's writes ran.
    const execution: SessionExecution = outcome.suspended && unresolved.length === 0
      ? { state: "suspended", invocationId, startedAt, suspendedAt: outcome.suspended.at, approvalId: outcome.suspended.approvalId }
      : !completed && uncommitted.length > 0
        ? { state: "interrupted", invocationId, startedAt, detectedAt: now, reason: "uncommitted-write", uncommittedTools: uncommitted.slice(0, 100) }
        : { state: "idle" };
    let durable = false;
    try {
      await this.write(undefined, FINISH_LOCK_MS, refuse, (current) => ({ ...current, history, todos, execution,
        claim: { generation: current.claim.generation, token: null },
        lastRun: { invocationId, status: completed ? "completed" : outcome.status === "completed" ? "failed" : outcome.status, finishedAt: now } }),
        completed ? "completed" : undefined);
      durable = true; this.history = history; this.todos = todos;
    } catch (caught) {
      error ??= caught instanceof OmegaAgentSessionError ? caught : new OmegaAgentSessionError("storage", this.id, `the outcome could not be recorded (${String(caught)})`, "Inspect the workspace; the next open reports this run as interrupted.", "finish", this.paths.state);
    } finally { releaseQuietly(this.claim); }
    return { status: { id: this.id, persistence: "local", semantics: "conversation-continuation", durable,
      revision: this.revision, restoredMessages: this.restored.length, messages: this.history.length,
      execution: durable ? execution.state : "unrecorded", uncommittedTools: execution.state === "interrupted" ? execution.uncommittedTools : [] },
      ...(error ? { error } : {}) };
  }

  private transcript(messages: readonly Message[], refuse: ReturnType<typeof sessionRefusal>): SessionMessage[] {
    let history: SessionMessage[];
    try { history = persistableTranscript(messages, this.history, { pinnedAllowed: this.foldable || this.state.protocol === OMEGA_AGENT_SESSION_BATTERIES_PROTOCOL, summaries: this.summaries }); }
    catch (error) { return refuse("integrity", `the transcript cannot be persisted (${error instanceof Error ? error.message : String(error)})`); }
    if (history.length > this.limits.maxMessages) refuse("limit", `the transcript reached ${history.length} messages, above maxSessionMessages ${this.limits.maxMessages}; the previous boundary is kept`, limitRecovery(this.limits));
    return history;
  }

  /** Fenced read-modify-write: refuse if another owner took the claim or the stored token changed. */
  private async write(signal: AbortSignal | undefined, timeoutMs: number, refuse: ReturnType<typeof sessionRefusal>, update: (current: StoredSession) => StoredSession, checkpoint?: "committed" | "completed"): Promise<void> {
    try {
      await underMutationLock(this.paths, signal, timeoutMs, async () => {
        const read = await readStateFile(this.paths.state, this.limits.maxBytes, refuse);
        // The last await before the write: an abort lands here (nothing written) or after the write.
        signal?.throwIfAborted();
        if (!this.claim.isHeld()) refuse("claim_lost", "another process took over its claim; this run's later state was not written");
        const token = (read?.value as { claim?: { token?: unknown } } | undefined)?.claim?.token;
        if (read === undefined || (read.value as { protocol?: unknown }).protocol !== this.state.protocol || token !== this.token) {
          refuse("claim_lost", "the stored state is no longer owned by this run (fenced); nothing was overwritten");
        }
        let next = { ...update(this.stateWith(read!.value as StoredSession)), revision: this.revision + 1, updatedAt: new Date().toISOString() };
        // The prior release reads the v1 format; only a pinned summary, which v1 cannot hold, moves the session on.
        const folded = this.foldable && next.protocol === OMEGA_AGENT_SESSION_PROTOCOL && next.history.some((m) => m.role === "user" && m.pinned === true);
        if (folded) {
          const config = { ...next.config, features: {} };
          next = { ...next, config, protocol: sessionProtocolFor(config), fingerprint: configFingerprint(config) };
        }
        const serialized = JSON.stringify(next);
        if (Buffer.byteLength(serialized) > this.limits.maxBytes) refuse("limit", `the state would be ${Buffer.byteLength(serialized)} bytes, above maxSessionBytes ${this.limits.maxBytes}; the previous boundary is kept`, limitRecovery(this.limits));
        writeStateFile(this.paths.state, serialized);
        this.revision = next.revision;
        if (folded) this.state = { ...this.state, config: next.config, protocol: next.protocol, fingerprint: next.fingerprint };
        if (checkpoint !== undefined) recordSessionCheckpoint(this.paths, next, checkpoint, next.updatedAt);
      });
    } catch (error) {
      if (error instanceof OmegaAgentSessionError || signal?.aborted) throw error;
      refuse("storage", `the state could not be written (${error instanceof Error ? error.message : String(error)})`);
    }
  }

  /** Keep this run's validated view; only the claim generation is read back from disk. */
  private stateWith(current: StoredSession): StoredSession {
    const { browserHolds: _stored, browserHoldsOverflow: _storedOverflow, browserSecretOrigins: _storedSecret, browserSecretOverflow: _storedSecretOverflow, ...state } = this.state;
    return { ...state, claim: { generation: current.claim?.generation ?? this.state.claim.generation, token: this.token },
      history: this.history, todos: this.todos, revision: this.revision, modelCalls: this.modelCalls,
      ...(this.toolCalls > 0 ? { toolCalls: this.toolCalls } : {}), ...(this.spent ? { spend: this.spent } : {}), ...withHolds(this.browserHolds()) };
  }
}

/** The browser's holds as a run reads them now: page-content holds and their overflow mark, secret-fill origins and their overflow mark. */
interface BrowserHoldsNow {
  readonly holds: readonly SessionBrowserHold[];
  readonly overflow: boolean;
  readonly secretOrigins: readonly string[];
  readonly secretOverflow: boolean;
}

/** The stored form of the held origins: absent when there are none. */
function withHolds({ holds, overflow, secretOrigins, secretOverflow }: BrowserHoldsNow): { browserHolds?: readonly SessionBrowserHold[]; browserHoldsOverflow?: true; browserSecretOrigins?: readonly string[]; browserSecretOverflow?: true } {
  return {
    ...(holds.length > 0 ? { browserHolds: holds.map((hold) => ({ origin: hold.origin, classes: [...hold.classes] })) } : {}), ...(overflow ? { browserHoldsOverflow: true as const } : {}),
    ...(secretOrigins.length > 0 ? { browserSecretOrigins: [...secretOrigins] } : {}), ...(secretOverflow ? { browserSecretOverflow: true as const } : {})
  };
}

// At the end so that no cited line above moves. A pinned compaction summary is model-written. One stored by an earlier
// version without the fence (the progress-summary header, a blank line and the raw text) is fenced here, at restore,
// however it was stored: role user, the progress-summary header, the fence header and the text as one JSON string. The run
// keeps this form as its committed base, so the rendered history extends it and the next write stores the fenced form. A
// summary already in the fenced form passes as it is (fenced once).
function fenceStoredSummaries(messages: readonly SessionMessage[]): SessionMessage[] {
  return messages.map((message) => message.role === "user" && message.pinned === true
    ? { role: "user", content: fenceStoredSummary(sessionText(message.content)), pinned: true } : message);
}
