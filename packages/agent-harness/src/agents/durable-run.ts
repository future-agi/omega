import { rm } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import { RuntimeToolJournalSequencer, resolveOutputTruncationLimit, type JsonValue, type OmegaAppRunOptions, type OmegaDurableTaskJournalStore, type OmegaDurableTaskJournalRecord, type Message, type RuntimePendingToolTurn, type RuntimeTurnCommittedHandler, type ToolApprovalRequest } from "@omega/core";
import type { DurableApprovalPort } from "./approvals.js";
import {
  ARGUMENT_ERROR_CHARS, assertExtendsHistory, decisionId, OMEGA_AGENT_DECISION_PROTOCOL, parseDecision, parseJournalCheckpoint, pendingApprovalOf, systemDigest, writeDecision,
  type DecisionLimits, type DecisionRecord, type DecisionUsage, type DelegatedCheckpoint
} from "./decision-record.js";
import { RunJournal, uncertainLabel } from "./journal.js";
import { normalizeTranscript } from "./session-schema.js";
import { runtimeMessages, type NamedSessionRun } from "./session-run.js";
import { sessionRefusal } from "./session-store.js";
import type { OmegaAgentPendingApproval, OmegaAgentResume } from "./decision-types.js";
import type { OmegaAgentInput } from "./types.js";
import type { OmegaAgentAskPrompt } from "./ask.js";

/** Thrown by the approval port to stop the run; core checkpoints the turn before it propagates. */
export class OmegaAgentSuspension extends Error {
  constructor(readonly callId: string) {
    super(`Run suspended at the approval of call ${callId}`);
    this.name = "OmegaAgentSuspension";
  }
}

/** The configured run's fixed parts a suspension records and a resume must match. */
export interface DurableRunConfig {
  readonly session: NamedSessionRun;
  readonly task: string;
  /** The system prompt this handle's configuration produces (regenerated, never read from storage). */
  readonly system: string;
  readonly writes: ReadonlySet<string>;
  /** Ask tools by name: the question and answer schema a pending request carries. */
  readonly asks?: ReadonlyMap<string, OmegaAgentAskPrompt>;
  readonly reads: (tool: string) => boolean;
  readonly limits: DecisionLimits;
  readonly protectedFiles: readonly string[];
  readonly maxBytes: number;
  readonly maxMessages: number;
  /** What the run has spent so far, prior segments included. */
  readonly usage: () => Promise<DecisionUsage>;
}

/**
 * One named-session run with durable approvals. A main-agent write request suspends the run: core hands over the
 * exact turn, every write-class call of that turn becomes a pending request, and the decision record is written
 * before the run returns `suspended`. A resume restores that turn without another model call; core's journal
 * replays a step that already succeeded and refuses one whose effect is unknown.
 */
export class DurableRun {
  readonly journal: RunJournal;
  /** Shared with the delegation port; persists across both direct and delegated suspensions. */
  readonly delegationStarts: { count: number };
  private triggered: ToolApprovalRequest | undefined;
  private written: DecisionRecord | undefined;
  /** All authorized answers for the root turn, including resume decisions not yet reached. */
  private readonly answered = new Map<string, boolean>();
  /** Restored-turn calls whose recorded in-process answer was already given. */
  private readonly used = new Set<string>();
  /** The resume's validated answers to ask calls, by call id. Held in memory and kept out of the decision record. */
  private readonly asked = new Map<string, JsonValue>();
  private readonly askUsed = new Set<string>();
  private turnCommitted = false;
  private readonly children = new Map<string, DelegatedCheckpoint>();
  private readonly childAnswers = new Map<string, Map<string, boolean>>();
  private readonly childUsed = new Map<string, Set<string>>();
  private readonly childCommitted = new Set<string>();
  private triggerSession: string | undefined;
  private delegationDigest: string | undefined;

  /** Validate the entire continuation before the root can execute or consume any pending call. */
  validateDelegation(digest: string, prompt: (agent: string) => string | undefined): void {
    const delegated = this.resumed && Object.hasOwn(this.resumed, "delegated") ? this.resumed.delegated : undefined;
    if (delegated && Object.hasOwn(delegated, "configDigest") && delegated.configDigest !== digest) {
      throw new Error("Delegated resume configuration does not match the suspended run");
    }
    for (const child of this.delegatedCheckpoints) {
      const system = prompt(child.agent);
      if (system === undefined || systemDigest(system) !== child.systemDigest) {
        throw new Error("Delegated resume configuration does not match the suspended specialist");
      }
    }
    this.delegationDigest = digest;
  }

  get delegatedCheckpoints(): readonly DelegatedCheckpoint[] {
    const record = this.resumed;
    return record && Object.hasOwn(record, "delegated") ? record.delegated?.checkpoints ?? [] : [];
  }

  childCheckpoint(parentSessionId: string, callId: string): DelegatedCheckpoint | undefined {
    return this.delegatedCheckpoints.find((child) => child.parentSessionId === parentSessionId && child.callId === callId && !this.childCommitted.has(child.sessionId));
  }

  /** Every child shares the crash-safe store, but has a distinct stable journal namespace. */
  childRun(identity: Pick<DelegatedCheckpoint, "parentSessionId" | "callId" | "agent" | "sessionId" | "tagCallId" | "depth" | "task">,
    system: string, observed: () => NonNullable<DelegatedCheckpoint["observed"]>): OmegaAppRunOptions {
    const saved = this.childCheckpoint(identity.parentSessionId, identity.callId);
    if (saved && (saved.agent !== identity.agent || saved.task !== identity.task || saved.systemDigest !== systemDigest(system))) {
      throw new Error("Delegated resume configuration does not match the suspended specialist");
    }
    return {
      journal: {
        // Keep core's idempotency keys (and legacy replay), but namespace the persisted step
        // itself: reconciliation labels intentionally do not include the journal task id.
        store: {
          save: (record) => this.journal.save({ ...record, stepId: childStepId(identity.sessionId, record.stepId) }),
          get: (key) => this.journal.get(key),
          list: (filter) => this.journal.list(filter)
        } satisfies OmegaDurableTaskJournalStore,
        runId: `${this.config.session.invocation.id}/${identity.sessionId}`
      },
      ...(saved ? { pendingToolTurn: restoreTurn(saved, system) } : {}),
      onTurnCommitted: () => { this.childCommitted.add(identity.sessionId); this.childAnswers.delete(identity.sessionId); },
      onToolApprovalPending: (turn) => {
        if (!this.triggered) return;
        const actualSystem = turn.messages[0];
        if (actualSystem?.role !== "system" || actualSystem.content !== system) throw new Error("Delegated suspension cannot regenerate the specialist's system prompt");
        const transcript = normalizeTranscript(turn.messages, true, "delegated suspended turn");
        const errors = argumentErrors(turn.messages);
        this.children.set(identity.sessionId, { ...identity, observed: observed(), turn: turn.index, transcript, journalCheckpoint: allocationCheckpoint(turn.messages), systemDigest: systemDigest(system),
          decided: Object.fromEntries(this.childAnswers.get(identity.sessionId) ?? []), ...(errors ? { argumentErrors: errors } : {}) });
      }
    };
  }

  constructor(private readonly config: DurableRunConfig, resume?: OmegaAgentResume) {
    const { session } = config;
    const used = session.resumed?.used;
    this.delegationStarts = { count: (used && Object.hasOwn(used, "delegationsStarted") ? used.delegationsStarted : undefined) ?? this.delegatedCheckpoints.length };
    this.journal = new RunJournal(session.sessionPaths, config.reads, config.maxBytes, sessionRefusal(session.id, session.sessionPaths.journal, "commit"));
    for (const [callId, approved] of Object.entries(this.resumed?.decided ?? {})) this.answered.set(callId, approved);
    for (const child of this.delegatedCheckpoints) this.childAnswers.set(child.sessionId, new Map(Object.entries(child.decided)));
    // Session open validated the decisions against exactly this turn's requests. Record them
    // on their owner before replay: an intervening delegation can suspend before a later call.
    const leaf = this.delegatedCheckpoints.at(-1);
    const ownerAnswers = leaf ? this.childAnswers.get(leaf.sessionId)! : this.answered;
    for (const [callId, approved] of Object.entries(resume?.decisions ?? {})) ownerAnswers.set(callId, approved);
    for (const [callId, value] of Object.entries(resume?.answers ?? {})) this.asked.set(callId, structuredClone(value));
  }

  /** The resumed record, when this run answers a suspension. */
  get resumed(): DecisionRecord | undefined { return this.config.session.resumed; }
  /** Set once the decision record is on disk (a new suspension), or for a resume that was put back. */
  get pendingApproval(): OmegaAgentPendingApproval | undefined {
    const record = this.written ?? (this.restored ? this.resumed : undefined);
    return record ? pendingApprovalOf(record) : undefined;
  }
  /** Set when `restorable()` was used for the session's outcome. */
  restored = false;

  /** A fresh logical run starts with no journal or decision left from an earlier, finished one. */
  async begin(): Promise<void> {
    if (this.resumed) return this.validateJournal(this.resumed, this.delegatedCheckpoints);
    await this.journal.clear();
    await rm(this.config.session.sessionPaths.decision, { force: true });
  }

  private async validateJournal(root: PendingCheckpoint, children: readonly DelegatedCheckpoint[]): Promise<void> {
    const runId = this.config.session.invocation.id;
    const checks = new Map([[runId, replayCheck(root)]]);
    for (const child of children) checks.set(`${runId}/${child.sessionId}`, replayCheck(child, child.sessionId));
    for (const record of await this.journal.list()) {
      if (checks.get(record.taskId)?.(record) === false) throw new Error(`Journaled effect would not be recognized on resume (${uncertainLabel(record)})`);
    }
  }

  port(childSessionId?: string): DurableApprovalPort {
    let answers = this.answered, used = this.used;
    const saved = childSessionId === undefined ? this.resumed : this.delegatedCheckpoints.find((child) => child.sessionId === childSessionId);
    if (childSessionId !== undefined) {
      answers = this.childAnswers.get(childSessionId) ?? new Map<string, boolean>();
      this.childAnswers.set(childSessionId, answers);
      used = this.childUsed.get(childSessionId) ?? new Set<string>();
      this.childUsed.set(childSessionId, used);
    }
    return {
      decided: (request) => {
        // A provider can reuse the same call id, tool and arguments in a later turn.
        const committed = childSessionId === undefined ? this.turnCommitted : this.childCommitted.has(childSessionId);
        if (!saved || committed || used.has(request.callId) || !answers.has(request.callId)) return undefined;
        const last = saved.transcript.at(-1);
        const call = last?.role === "assistant" ? last.toolCalls?.find((c) => c.id === request.callId) : undefined;
        if (!call || call.name !== request.toolName || !isDeepStrictEqual(call.arguments, request.arguments)) return undefined;
        used.add(request.callId);
        return answers.get(request.callId);
      },
      suspend: (request) => {
        this.triggered ??= request;
        this.triggerSession = childSessionId;
        throw new OmegaAgentSuspension(request.callId);
      },
      answered: (request, approved) => { answers.set(request.callId, approved); used.add(request.callId); },
      answerFor: (request) => {
        if (childSessionId !== undefined || !saved || this.turnCommitted || this.askUsed.has(request.callId) || !this.asked.has(request.callId)) return undefined;
        const last = saved.transcript.at(-1);
        const call = last?.role === "assistant" ? last.toolCalls?.find((c) => c.id === request.callId) : undefined;
        if (!call || call.name !== request.toolName || !isDeepStrictEqual(call.arguments, request.arguments)) return undefined;
        this.askUsed.add(request.callId);
        return this.asked.get(request.callId);
      }
    };
  }

  /** The exact suspended turn for core, under this handle's regenerated system prompt. */
  pendingTurn(): RuntimePendingToolTurn | undefined {
    const record = this.resumed;
    return record && restoreTurn(record, this.config.system);
  }

  /** Core calls this with the exact turn when the approval port throws; a throw here fails the run instead. */
  readonly onToolApprovalPending: RuntimeTurnCommittedHandler = async (turn) => {
    const trigger = this.triggered;
    if (!trigger) return;
    const { session, writes, limits } = this.config;
    const system = turn.messages[0];
    if (system?.role !== "system" || typeof system.content !== "string" || systemDigest(system.content) !== systemDigest(this.config.system)) {
      throw new Error("Durable approvals could not suspend: the runtime's system prompt is not the one this configuration regenerates");
    }
    const unknown = await this.journal.uncertain();
    if (unknown.length > 0) {
      throw new Error(`Durable approvals could not suspend: earlier calls of this turn have unknown effects (${unknown.map(uncertainLabel).join("; ")})`);
    }
    const transcript = normalizeTranscript(turn.messages, true, "suspended turn");
    const last = transcript.at(-1);
    const calls = last?.role === "assistant" ? last.toolCalls ?? [] : [];
    const decided = Object.fromEntries(calls.filter((call) => this.answered.has(call.id)).map((call) => [call.id, this.answered.get(call.id)!]));
    // The stored transcript keeps only `{}` for a call whose arguments did not parse (core's `ToolCall` has the reason): the
    // reason is recorded so a resume refuses the call again. Core refused it before approval, so it is not a request.
    const unparsed = new Map((turn.messages.at(-1)?.toolCalls ?? []).flatMap((call) =>
      call.argumentsError === undefined ? [] : [[call.id, call.argumentsError.slice(0, ARGUMENT_ERROR_CHARS)] as const]));
    const checkpoints = [...this.children.values()].sort((a, b) => a.depth - b.depth);
    const leaf = checkpoints.at(-1);
    if (this.triggerSession && leaf?.sessionId !== this.triggerSession) throw new Error("Missing delegated approval checkpoint");
    const leafLast = leaf?.transcript.at(-1);
    const pendingCalls = leafLast?.role === "assistant" ? leafLast.toolCalls ?? [] : calls;
    const pendingDecided = leaf?.decided ?? decided;
    const pendingErrors = leaf ? (Object.hasOwn(leaf, "argumentErrors") ? leaf.argumentErrors : undefined) : Object.fromEntries(unparsed);
    const requests = pendingCalls.filter((call) => writes.has(call.name) && !Object.hasOwn(pendingDecided, call.id) && !Object.hasOwn(pendingErrors ?? {}, call.id)).map((call) => ({ callId: call.id, toolName: call.name, arguments: structuredClone(call.arguments),
      reason: call.id === trigger.callId ? trigger.reason : "Writes require approval",
      ...(this.config.asks?.has(call.name) ? { ask: structuredClone(this.config.asks.get(call.name)!) } : {}) }));
    if (!requests.some((r) => r.callId === trigger.callId) || new Set(pendingCalls.map((c) => c.id)).size !== pendingCalls.length || new Set(calls.map((c) => c.id)).size !== calls.length) {
      throw new Error("Durable approvals could not suspend: the pending call is not a unique write of this turn");
    }
    const journalCheckpoint = allocationCheckpoint(turn.messages);
    await this.validateJournal({ transcript, turn: turn.index, journalCheckpoint }, checkpoints);
    const { id: invocationId, startedAt } = session.invocation;
    const content: Omit<DecisionRecord, "approvalId"> = { protocol: OMEGA_AGENT_DECISION_PROTOCOL, sessionId: session.id, invocationId, startedAt,
      suspendedAt: new Date().toISOString(), task: this.resumed?.task ?? this.config.task, turn: turn.index, requests, decided,
      ...(unparsed.size > 0 ? { argumentErrors: Object.fromEntries(unparsed) } : {}), transcript, journalCheckpoint,
      ...(checkpoints.length ? { delegated: { version: 1 as const, checkpoints,
        ...(this.delegationDigest ? { configDigest: this.delegationDigest } : {}) } } : {}),
      systemDigest: systemDigest(this.config.system), limits, used: { ...await this.config.usage(),
        ...(this.delegationStarts.count ? { delegationsStarted: this.delegationStarts.count } : {}) }, protectedFiles: [...this.config.protectedFiles] };
    const record: DecisionRecord = { ...content, approvalId: decisionId(content) };
    assertExtendsHistory(record, session.committedHistory);
    // A child has no independent session commit enforcing the transcript cap. Never publish a
    // suspension that a fresh process would reject (including ancestry and version invariants).
    if (checkpoints.length) parseDecision(record, this.config.maxMessages);
    writeDecision(session.sessionPaths, record, this.config.maxBytes, sessionRefusal(session.id, session.sessionPaths.decision, "commit"));
    this.written = record;
  };

  /** A turn boundary was committed: its outcomes are in the conversation, so the journal starts over. */
  async committed(): Promise<void> {
    this.turnCommitted = true; this.asked.clear(); this.answered.clear(); this.children.clear(); this.triggered = undefined; this.triggerSession = undefined;
    await this.journal.clear();
  }

  /**
   * Labels of effects the session must not forget when the run stops. The journal holds only the turn not yet
   * committed, so every step in it (succeeded or not) is an effect outside the conversation, unless the stop is
   * clean: a suspension, or a resume put back, keeps the turn for a later resume, so only unknown steps count.
   * (This run's own writes are named here, not by the session's write tracking.)
   */
  async unresolved(cleanStop: boolean): Promise<string[]> {
    const records = cleanStop ? await this.journal.uncertain() : await this.journal.list();
    return [...new Set(records.map(uncertainLabel))];
  }

  /**
   * A resume that was canceled or failed before any effect of its turn started (e.g. a server failed to start)
   * goes back to the same suspension, so it can be answered again; nothing of the turn ran.
   */
  restorable(status: string, effectStarted: boolean): { readonly approvalId: string; readonly at: string } | undefined {
    const record = this.resumed;
    if (!record || effectStarted || this.turnCommitted || (status !== "canceled" && status !== "failed")) return undefined;
    return { approvalId: record.approvalId, at: record.suspendedAt };
  }

  /** After the session recorded the outcome: a finished logical run keeps nothing; a suspension or an unknown effect keeps both files. */
  async settle(execution: string): Promise<void> {
    if (execution !== "idle") return;
    await this.journal.clear().catch(() => undefined);
    await rm(this.config.session.sessionPaths.decision, { force: true }).catch(() => undefined);
  }
}

function childStepId(sessionId: string, stepId: string): string {
  // The complete namespace and effect identity fit inside uncertainLabel's 40-character cap.
  return `child-${systemDigest(`${sessionId}\u0000${stepId}`).slice(0, 32)}`;
}

function argumentErrors(messages: readonly Message[]): Readonly<Record<string, string>> | undefined {
  const errors = (messages.at(-1)?.toolCalls ?? []).flatMap((call) => Object.hasOwn(call, "argumentsError") && call.argumentsError !== undefined
    ? [[call.id, call.argumentsError.slice(0, ARGUMENT_ERROR_CHARS)] as const] : []);
  return errors.length ? Object.fromEntries(errors) : undefined;
}
type PendingCheckpoint = Pick<DecisionRecord, "transcript" | "turn" | "argumentErrors" | "journalCheckpoint">;
const ALLOCATION_KEY = "omegaRuntimeToolJournalCheckpoint";
function allocationCheckpoint(messages: readonly Message[]) {
  const metadata = messages.at(-1)?.metadata;
  return parseJournalCheckpoint(metadata && Object.hasOwn(metadata, ALLOCATION_KEY) ? metadata[ALLOCATION_KEY] : undefined);
}

/** The root journal is cleared at commit. A child's journal also contains earlier committed turns. */
function replayCheck(saved: PendingCheckpoint, childId?: string): (record: OmegaDurableTaskJournalRecord) => boolean {
  const checkpoint = Object.hasOwn(saved, "journalCheckpoint") ? saved.journalCheckpoint : undefined;
  const history = saved.transcript.slice(0, -1);
  const priorPlans = history.flatMap((m) => m.role === "assistant" && m.toolCalls ? [m.toolCalls] : []);
  const sequence = checkpoint ? new RuntimeToolJournalSequencer([], checkpoint.occurrences) : new RuntimeToolJournalSequencer(priorPlans.flat());
  const before = new Map(sequence.snapshotOccurrences());
  const last = saved.transcript.at(-1);
  const pending = (last?.role === "assistant" ? last.toolCalls ?? [] : []).map((call) => sequence.identify(call));
  // With no allocation checkpoint, missing history or an earlier identical plan (possibly capped)
  // makes a pending journal match ambiguous: don't guess from tool-result prose or rerun a write.
  const legacyMissingHistory = !checkpoint && (priorPlans.length < saved.turn || history.some((m) => m.role === "user" && m.pinned));
  return (record) => {
    const metadata = record.metadata;
    const fp = metadata && Object.hasOwn(metadata, "fingerprint") ? metadata.fingerprint : undefined;
    const occurrence = metadata && Object.hasOwn(metadata, "occurrence") ? metadata.occurrence : undefined;
    if (typeof fp !== "string" || typeof occurrence !== "number" || !Number.isSafeInteger(occurrence) || occurrence < 1) return false;
    const step = `tool-${fp}-${occurrence}`;
    if (record.stepId !== step && (childId === undefined || record.stepId !== childStepId(childId, step))) return false;
    if (!checkpoint && pending.some((id) => id.fingerprint === fp)) {
      // Clipped or pinned history: plan-derived occurrences are unreliable.
      if (legacyMissingHistory) return false;
      // An earlier identical plan (possibly capped) can shift numbering. A child journal also holds earlier committed
      // turns, so any such overlap stays ambiguous there. The root journal is cleared at commit (only this turn's
      // effects), so a root step is unambiguous when exactly one pending call has this fingerprint; the exact stepId
      // match below then decides (review #3490).
      if (before.has(fp) && (childId !== undefined || pending.filter((id) => id.fingerprint === fp).length > 1)) return false;
    }
    if (childId !== undefined && occurrence <= (before.get(fp) ?? 0)) return true;
    return pending.some((id) => id.stepId === step);
  };
}

function restoreTurn(record: PendingCheckpoint, system: string): RuntimePendingToolTurn {
  const messages = runtimeMessages(record.transcript);
  const last = messages.pop()!;
  const errors = Object.hasOwn(record, "argumentErrors") ? record.argumentErrors : undefined;
  const toolCalls = last.toolCalls!.map((call) => errors && Object.hasOwn(errors, call.id) ? { ...call, argumentsError: errors[call.id]! } : call);
  const checkpoint = Object.hasOwn(record, "journalCheckpoint") ? record.journalCheckpoint : undefined;
  return { index: record.turn, messages: [{ role: "system", content: system }, ...messages,
    { ...last, toolCalls, ...(checkpoint ? { metadata: { [ALLOCATION_KEY]: checkpoint } } : {}) }] };
}

/** One invocation's input, validated before anything runs: a new task, or a resume of a suspended session. */
export function parseRunInput(input: OmegaAgentInput, durableApprovals: boolean): {
  readonly task: string; readonly sessionId?: string; readonly signal?: AbortSignal; readonly resume?: OmegaAgentResume; readonly model?: string; /** Caps each answer at this many UTF-8 bytes; `false` turns the cap off. */ readonly outputTruncation?: number | false;
} {
  if (typeof input === "string") {
    if (!input.trim()) throw new Error("task must be a non-empty string");
    return { task: input };
  }
  if (input === null || typeof input !== "object" || Array.isArray(input)) throw new Error("task must be a non-empty string");
  const signal = input.signal;
  const model = input.model;
  if (model !== undefined && (typeof model !== "string" || !model.trim())) throw new Error("model must be a non-empty string");
  // Own property only, validated like the core run option: a bad value throws a TypeError before anything runs.
  const limit = resolveOutputTruncationLimit(Object.hasOwn(input, "outputTruncation") ? input.outputTruncation : undefined);
  const selection = { ...(model === undefined ? {} : { model }), ...(limit === undefined ? {} : { outputTruncation: limit }) };
  if ("resume" in input) {
    if (!durableApprovals) throw new Error("resume requires a handle created with durableApprovals: true");
    const { resume } = input;
    if (typeof input.sessionId !== "string") throw new Error("resume requires the suspended session's sessionId");
    if (typeof resume?.approvalId !== "string" || !resume.approvalId || resume.decisions === null || typeof resume.decisions !== "object" || Array.isArray(resume.decisions)) {
      throw new Error("resume requires an approvalId and a decisions object keyed by callId");
    }
    const answers = Object.hasOwn(resume, "answers") ? resume.answers : undefined;
    if (answers !== undefined && (answers === null || typeof answers !== "object" || Array.isArray(answers))) throw new Error("resume answers must be an object keyed by callId");
    return { task: "", sessionId: input.sessionId, resume: { approvalId: resume.approvalId, decisions: { ...resume.decisions }, ...(answers !== undefined ? { answers: { ...answers } } : {}) },
      ...(signal ? { signal } : {}), ...selection };
  }
  if (typeof input.task !== "string" || !input.task.trim()) throw new Error("task must be a non-empty string");
  return { task: input.task, ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}), ...(signal ? { signal } : {}), ...selection };
}
