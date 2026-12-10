import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { canonicalJson, type JsonObject, type JsonValue, type OmegaSpendBudgetPolicy } from "@omega/core";
import { parseAgentSpendPolicy } from "./budgets.js";
import { readStateFile, writeStateFile, type SessionPaths } from "./session-store.js";
import { parseTranscript, SessionSchemaError, type SessionMessage } from "./session-schema.js";
import type { OmegaAgentSessionErrorCode } from "./session-errors.js";
import type { OmegaAgentPendingApproval, OmegaAgentPendingRequest } from "./decision-types.js";
import type { OmegaAgentAskPrompt } from "./ask.js";

export const OMEGA_AGENT_DECISION_PROTOCOL = "omega-agents-decision/v1";

/** The run limits a suspension carries; a resume continues under exactly these, never the new handle's. */
export interface DecisionLimits {
  readonly maxTurns: number; readonly maxModelCalls: number; readonly maxToolCalls: number;
  readonly maxDurationMs: number; readonly toolTimeoutMs: number;
  readonly spendBudget?: OmegaSpendBudgetPolicy;
  /** Native transfer cap of the suspended invocation, not the resuming handle. Absent in older records. */
  readonly maxHandoffs?: number;
}
/** What the suspended run had spent. Time is active time only: a suspension does not count. */
export interface DecisionUsage { readonly modelCalls: number; readonly toolCalls: number; readonly activeMs: number; readonly delegationsStarted?: number }

/** Observations for just this specialist invocation, not its descendants or the entire run. */
export interface ChildObservations { readonly modelCalls: number; readonly toolCalls: number; readonly toolsUsed: readonly string[] }

/** Only Core's pre-turn allocation state is durable, never arbitrary assistant metadata. */
export type JournalCheckpoint = { protocol: "omega-runtime-tool-journal-checkpoint/v1"; occurrences: [string, number][] };

/** A host-owned child continuation; prompts are regenerated and checked, never loaded as instructions. */
export interface DelegatedCheckpoint {
  readonly observed?: ChildObservations;
  readonly parentSessionId: string;
  readonly callId: string;
  readonly agent: string;
  readonly sessionId: string;
  readonly tagCallId: string;
  readonly depth: number;
  readonly task: string;
  readonly turn: number;
  readonly transcript: readonly SessionMessage[];
  readonly systemDigest: string;
  readonly decided: Readonly<Record<string, boolean>>;
  readonly argumentErrors?: Readonly<Record<string, string>>;
  readonly journalCheckpoint?: JournalCheckpoint;
}
export interface DelegatedDecision {
  readonly version: 1;
  /** Run policy is pinned only while this continuation is pending; absent in older records. */
  readonly configDigest?: string;
  /** Outer to inner; the final checkpoint owns the public pending requests. */
  readonly checkpoints: readonly DelegatedCheckpoint[];
}

/**
 * `<session>/decision.json`: everything a fresh process needs to continue one suspended turn, and nothing it may
 * promote to instructions. The system prompt is regenerated from the resuming handle's configuration and must
 * hash to `systemDigest`; stored messages are data and must extend the session's committed history.
 */
export interface DecisionRecord {
  readonly protocol: typeof OMEGA_AGENT_DECISION_PROTOCOL;
  readonly sessionId: string;
  readonly approvalId: string;
  /** The logical run: the session's `running`/`suspended` invocation id, kept across every resume. */
  readonly invocationId: string;
  readonly startedAt: string;
  readonly suspendedAt: string;
  readonly task: string;
  readonly turn: number;
  readonly requests: readonly OmegaAgentPendingRequest[];
  /** Write calls of the same turn the approval callback already decided in process; a resume keeps those answers. */
  readonly decided: Readonly<Record<string, boolean>>;
  /**
   * Calls of the same turn whose arguments did not parse, with core's reason; present only when there is one. The transcript
   * keeps just their `{}`, so a resume puts the reason back and core refuses them again. Refused before approval: never requests.
   */
  readonly argumentErrors?: Readonly<Record<string, string>>;
  readonly journalCheckpoint?: JournalCheckpoint;
  /** The suspended turn without system messages: committed history, maybe the task's user message, then the assistant's calls. */
  readonly transcript: readonly SessionMessage[];
  readonly systemDigest: string;
  readonly limits: DecisionLimits;
  readonly used: DecisionUsage;
  /** Absolute paths the file tools and sandbox refuse; a resume protects these AND its own. */
  readonly protectedFiles: readonly string[];
  /** Absent in old records and direct approvals. */
  readonly delegated?: DelegatedDecision;
}

export const systemDigest = (system: string): string => createHash("sha256").update(system).digest("hex");
/** The longest `argumentErrors` reason a record holds; a suspension cuts a longer one, so its own record always parses. */
export const ARGUMENT_ERROR_CHARS = 1000;

/**
 * A suspension's id is derived from everything else in its record, so a record edited on disk no longer
 * matches the id the session state (and the host) know: it is refused as corrupt, never resumed.
 */
export function decisionId(record: Omit<DecisionRecord, "approvalId">): string {
  const { approvalId: _ignored, ...content } = record as DecisionRecord;
  return `appr_${createHash("sha256").update(canonicalJson(content as unknown as JsonValue)).digest("hex").slice(0, 32)}`;
}

export function pendingApprovalOf(record: DecisionRecord): OmegaAgentPendingApproval {
  return { approvalId: record.approvalId, sessionId: record.sessionId, suspendedAt: record.suspendedAt, turn: record.turn,
    requests: structuredClone(record.requests) as OmegaAgentPendingRequest[],
    agent: (Object.hasOwn(record, "delegated") ? record.delegated?.checkpoints.at(-1)?.agent : undefined) ?? "main" };
}

type Refuse = (code: OmegaAgentSessionErrorCode, problem: string, recovery?: string) => never;
const fail = (message: string): never => { throw new SessionSchemaError(message); };
function exact(value: unknown, where: string, keys: readonly string[], optional: readonly string[] = []): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return fail(`${where} must be an object`);
  for (const key of Object.keys(value)) if (!keys.includes(key) && !optional.includes(key)) fail(`${where} has unknown field ${JSON.stringify(key)}`);
  for (const key of keys) if (!Object.hasOwn(value, key)) fail(`${where}.${key} is missing`);
  return Object.assign(Object.create(null), value) as Record<string, unknown>;
}
const str = (value: unknown, where: string, max: number): string =>
  typeof value === "string" && value.length > 0 && value.length <= max ? value : fail(`${where} must be a string of at most ${max} characters`);
// JSON Schema string length counts Unicode code points, not UTF-16 code units.
export function validDelegatedTask(value: unknown): value is string {
  return typeof value === "string" && value.length <= 16_000 && value.trim().length > 0 && (value.length <= 8_000 || [...value].length <= 8_000);
}
const int = (value: unknown, where: string, min = 0): number => Number.isSafeInteger(value) && (value as number) >= min ? value as number : fail(`${where} must be an integer >= ${min}`);

export function parseJournalCheckpoint(value: unknown): JournalCheckpoint {
  const c = exact(value, "journal checkpoint", ["protocol", "occurrences"]);
  if (c.protocol !== "omega-runtime-tool-journal-checkpoint/v1" || !Array.isArray(c.occurrences)) return fail("invalid journal checkpoint");
  const seen = new Set<string>();
  const occurrences = c.occurrences.map((pair: unknown): [string, number] => {
    if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== "string" || !/^[0-9a-f]{64}$/.test(pair[0]) || seen.has(pair[0])) return fail("invalid journal occurrence");
    seen.add(pair[0]);
    return [pair[0], int(pair[1], "journal occurrence count", 1)];
  });
  return { protocol: c.protocol, occurrences };
}

function parseChildObservations(value: unknown): ChildObservations {
  const o = exact(value, "delegated observed", ["modelCalls", "toolCalls", "toolsUsed"]);
  const toolCalls = int(o.toolCalls, "child toolCalls");
  if (!Array.isArray(o.toolsUsed) || new Set(o.toolsUsed).size !== o.toolsUsed.length) return fail("invalid child toolsUsed");
  return { modelCalls: int(o.modelCalls, "child modelCalls"), toolCalls, toolsUsed: o.toolsUsed.map((name) => str(name, "tool name", 200)) };
}

function parseDelegated(value: unknown, root: readonly SessionMessage[], sessionId: string, maxMessages: number): DelegatedDecision {
  const d = exact(value, "decision.delegated", ["version", "checkpoints"], ["configDigest"]);
  const configDigest = Object.hasOwn(d, "configDigest") ? str(d.configDigest, "delegated configDigest", 64) : undefined;
  if (configDigest !== undefined && !/^[0-9a-f]{64}$/.test(configDigest)) fail("invalid delegated config digest");
  if (d.version !== 1 || !Array.isArray(d.checkpoints) || d.checkpoints.length < 1 || d.checkpoints.length > 3) fail("invalid delegated checkpoint version or chain");
  let parentTranscript = root, parentSessionId = sessionId;
  const sessions = new Set([sessionId]);
  const checkpoints = (d.checkpoints as unknown[]).map((value, index): DelegatedCheckpoint => {
    const c = exact(value, "delegated checkpoint", ["parentSessionId", "callId", "agent", "sessionId", "tagCallId", "depth", "task", "turn", "transcript", "systemDigest", "decided"], ["argumentErrors", "journalCheckpoint", "observed"]);
    const agent = str(c.agent, "agent", 48), task = validDelegatedTask(c.task) ? c.task : fail("invalid child task"), callId = str(c.callId, "delegate callId", 200);
    const childSessionId = str(Object.hasOwn(c, "sessionId") ? c.sessionId : undefined, "child sessionId", 100), tagCallId = str(c.tagCallId, "tagCallId", 100);
    if (c.parentSessionId !== parentSessionId || c.depth !== index + 1 || sessions.has(childSessionId) || childSessionId !== `delegation-${tagCallId}`) fail("invalid delegated ancestry");
    const parentLast = parentTranscript.at(-1);
    const parentCall = parentLast?.role === "assistant" ? parentLast.toolCalls?.find((call) => call.id === callId) : undefined;
    if (!parentCall || parentCall.name !== "omega_delegate" || !isDeepStrictEqual(parentCall.arguments, { agent, task })) fail("delegated checkpoint does not match its parent call");
    const transcript = parseTranscript(c.transcript, "delegated transcript", maxMessages + 2, true);
    const last = transcript.at(-1);
    const calls = last?.role === "assistant" ? last.toolCalls : undefined;
    if (transcript.at(-1)?.role !== "assistant" || !calls?.length || new Set(calls.map((call) => call.id)).size !== calls.length) fail("invalid delegated pending turn");
    const decided = exact(c.decided, "delegated decided", [], calls!.map((call) => call.id));
    for (const answer of Object.values(decided)) if (typeof answer !== "boolean") fail("invalid delegated decision");
    const errors = c.argumentErrors === undefined ? undefined : exact(c.argumentErrors, "delegated argumentErrors", [], calls!.map((call) => call.id));
    for (const [id, reason] of Object.entries(errors ?? {})) if (typeof reason !== "string" || reason.length > ARGUMENT_ERROR_CHARS || Object.hasOwn(decided, id)) fail("invalid delegated argument error");
    const checkpoint: DelegatedCheckpoint = { parentSessionId, callId, agent, sessionId: childSessionId, tagCallId, depth: index + 1, task,
      ...(Object.hasOwn(c, "observed") ? { observed: parseChildObservations(c.observed) } : {}),
      turn: int(c.turn, "child turn"), transcript, systemDigest: str(c.systemDigest, "child systemDigest", 64), decided: decided as Record<string, boolean>,
      ...(Object.hasOwn(c, "journalCheckpoint") ? { journalCheckpoint: parseJournalCheckpoint(c.journalCheckpoint) } : {}),
      ...(errors ? { argumentErrors: errors as Record<string, string> } : {}) };
    parentTranscript = transcript; parentSessionId = childSessionId; sessions.add(childSessionId);
    return checkpoint;
  });
  return { version: 1, checkpoints, ...(configDigest === undefined ? {} : { configDigest }) };
}

/** Strict shape check of a parsed decision file; the transcript uses the session history's own rules. */
export function parseDecision(value: unknown, maxMessages: number): DecisionRecord {
  const d = exact(value, "decision", ["protocol", "sessionId", "approvalId", "invocationId", "startedAt", "suspendedAt", "task", "turn", "requests", "decided", "transcript", "systemDigest", "limits", "used", "protectedFiles"], ["argumentErrors", "delegated", "journalCheckpoint"]);
  if (d.protocol !== OMEGA_AGENT_DECISION_PROTOCOL) fail(`unsupported decision protocol ${JSON.stringify(d.protocol)}`);
  if (!Array.isArray(d.requests) || d.requests.length === 0 || d.requests.length > 100) fail("decision.requests must hold 1..100 requests");
  const requests = (d.requests as unknown[]).map((item, i) => {
    const r = exact(item, `decision.requests[${i}]`, ["callId", "toolName", "arguments", "reason"], ["ask"]);
    if (r.arguments === null || typeof r.arguments !== "object" || Array.isArray(r.arguments)) fail(`decision.requests[${i}].arguments must be an object`);
    let ask: OmegaAgentAskPrompt | undefined;
    if (Object.hasOwn(r, "ask")) {
      const a = exact(r.ask, `decision.requests[${i}].ask`, ["question", "schema"]);
      if (a.schema === null || typeof a.schema !== "object" || Array.isArray(a.schema)) fail(`decision.requests[${i}].ask.schema must be an object`);
      ask = { question: str(a.question, "question", 2000), schema: a.schema as JsonObject };
    }
    return { callId: str(r.callId, "callId", 200), toolName: str(r.toolName, "toolName", 200), arguments: r.arguments as JsonObject, reason: str(r.reason, "reason", 1000), ...(ask ? { ask } : {}) };
  });
  if (new Set(requests.map((r) => r.callId)).size !== requests.length) fail("decision.requests repeats a call id");
  const l = exact(d.limits, "decision.limits", ["maxTurns", "maxModelCalls", "maxToolCalls", "maxDurationMs", "toolTimeoutMs"], ["spendBudget", "maxHandoffs"]);
  const maxHandoffs = l.maxHandoffs === undefined ? undefined : int(l.maxHandoffs, "maxHandoffs");
  if (maxHandoffs !== undefined && maxHandoffs > 8) fail("maxHandoffs must be at most 8");
  let spendBudget: OmegaSpendBudgetPolicy | undefined;
  if (l.spendBudget !== undefined) {
    try { spendBudget = parseAgentSpendPolicy(l.spendBudget); } catch (error) { fail(`invalid decision spendBudget (${String(error)})`); }
  }
  const u = exact(d.used, "decision.used", ["modelCalls", "toolCalls", "activeMs"], ["delegationsStarted"]);
  const delegationsStarted = Object.hasOwn(u, "delegationsStarted") ? int(u.delegationsStarted, "delegationsStarted") : undefined;
  if (delegationsStarted !== undefined && delegationsStarted > 64) fail("delegationsStarted must be at most 64");
  if (!Array.isArray(d.protectedFiles) || d.protectedFiles.length > 64) fail("decision.protectedFiles must be a bounded array");
  const transcript = parseTranscript(d.transcript, "decision.transcript", maxMessages + 2, true);
  const last = transcript.at(-1);
  if (last?.role !== "assistant" || !last.toolCalls?.length) fail("decision.transcript must end with the assistant's tool calls");
  const delegated = d.delegated === undefined ? undefined : parseDelegated(d.delegated, transcript, str(Object.hasOwn(d, "sessionId") ? d.sessionId : undefined, "sessionId", 64), maxMessages);
  const pendingLast = delegated?.checkpoints.at(-1)?.transcript.at(-1) ?? last;
  for (const r of requests) {
    const call = pendingLast!.role === "assistant" ? pendingLast!.toolCalls?.find((c) => c.id === r.callId) : undefined;
    if (!call || call.name !== r.toolName || !isDeepStrictEqual(call.arguments, r.arguments)) fail(`decision request ${r.callId} is not a call of the suspended turn`);
  }
  const decided = d.decided as Record<string, unknown>;
  if (decided === null || typeof decided !== "object" || Array.isArray(decided)) fail("decision.decided must be an object");
  for (const [callId, answer] of Object.entries(decided)) {
    const inTurn = last!.role === "assistant" && last!.toolCalls?.some((c) => c.id === callId);
    if (typeof answer !== "boolean" || !inTurn || (!delegated && requests.some((r) => r.callId === callId))) fail(`decision.decided.${callId} is not a decided call of the suspended turn`);
  }
  // A reason may be empty: core refuses any call that carries one.
  const unparsed = d.argumentErrors as Record<string, unknown> | undefined;
  if (unparsed !== undefined && (unparsed === null || typeof unparsed !== "object" || Array.isArray(unparsed) || Object.keys(unparsed).length === 0)) fail("decision.argumentErrors must be a non-empty object");
  for (const [callId, reason] of Object.entries(unparsed ?? {})) {
    const inTurn = last!.role === "assistant" && last!.toolCalls?.some((c) => c.id === callId);
    if (typeof reason !== "string" || reason.length > ARGUMENT_ERROR_CHARS || !inTurn || (!delegated && requests.some((r) => r.callId === callId)) || Object.hasOwn(decided, callId)) {
      fail(`decision.argumentErrors.${callId} is not an unparsed call of the suspended turn`);
    }
  }
  if (delegated) {
    if (delegationsStarted !== undefined && delegationsStarted < delegated.checkpoints.length) fail("delegationsStarted does not cover the active specialists");
    const leaf = delegated.checkpoints.at(-1)!;
    for (const request of requests) if (Object.hasOwn(leaf.decided, request.callId) || Object.hasOwn(leaf.argumentErrors ?? {}, request.callId)) fail("delegated request is already decided or unparsed");
  }
  const record: DecisionRecord = {
    ...(delegated ? { delegated } : {}),
    ...(Object.hasOwn(d, "journalCheckpoint") ? { journalCheckpoint: parseJournalCheckpoint(d.journalCheckpoint) } : {}),
    protocol: OMEGA_AGENT_DECISION_PROTOCOL, sessionId: str(d.sessionId, "sessionId", 64), approvalId: str(d.approvalId, "approvalId", 100),
    invocationId: str(d.invocationId, "invocationId", 100), startedAt: str(d.startedAt, "startedAt", 40), suspendedAt: str(d.suspendedAt, "suspendedAt", 40),
    task: str(d.task, "task", 2_000_000), turn: int(d.turn, "turn"), requests, decided: { ...(decided as Record<string, boolean>) },
    ...(unparsed !== undefined ? { argumentErrors: { ...(unparsed as Record<string, string>) } } : {}), transcript, systemDigest: str(d.systemDigest, "systemDigest", 64),
    limits: { maxTurns: int(l.maxTurns, "maxTurns", 1), maxModelCalls: int(l.maxModelCalls, "maxModelCalls", 1), maxToolCalls: int(l.maxToolCalls, "maxToolCalls"),
      maxDurationMs: int(l.maxDurationMs, "maxDurationMs", 1), toolTimeoutMs: int(l.toolTimeoutMs, "toolTimeoutMs", 1), ...(spendBudget ? { spendBudget } : {}),
      ...(maxHandoffs !== undefined ? { maxHandoffs } : {}) },
    used: { modelCalls: int(u.modelCalls, "modelCalls"), toolCalls: int(u.toolCalls, "toolCalls"), activeMs: int(u.activeMs, "activeMs"),
      ...(delegationsStarted === undefined ? {} : { delegationsStarted }) },
    protectedFiles: (d.protectedFiles as unknown[]).map((file, i) => str(file, `protectedFiles[${i}]`, 4096))
  };
  if (decisionId(record) !== record.approvalId) fail("decision content does not match its approval id (edited on disk)");
  return record;
}

/**
 * The stored turn must continue the committed conversation: the committed history exactly, then at most the
 * task's own user message, then the assistant's calls. Anything else is refused, never promoted.
 */
export function assertExtendsHistory(record: DecisionRecord, history: readonly SessionMessage[]): void {
  const prefix = record.transcript.slice(0, -1);
  const extra = prefix.slice(history.length);
  const ok = isDeepStrictEqual(prefix.slice(0, history.length), history) &&
    (extra.length === 0 || (extra.length === 1 && extra[0]!.role === "user" && extra[0]!.content === record.task));
  if (!ok) fail("the suspended turn does not continue the committed conversation");
}

export async function readDecision(paths: SessionPaths, maxBytes: number, maxMessages: number, refuse: Refuse): Promise<DecisionRecord> {
  const read = await readStateFile(paths.decision, maxBytes, refuse);
  if (read === undefined) return refuse("corrupt", `the session is suspended but ${paths.decision} is missing`);
  try { return parseDecision(read.value, maxMessages); }
  catch (error) {
    if (error instanceof SessionSchemaError) return refuse("corrupt", `the decision record is invalid (${error.message})`);
    throw error;
  }
}

export function writeDecision(paths: SessionPaths, record: DecisionRecord, maxBytes: number, refuse: Refuse): void {
  const serialized = JSON.stringify(record);
  if (Buffer.byteLength(serialized) > maxBytes) refuse("limit", `the decision record would be ${Buffer.byteLength(serialized)} bytes, above maxSessionBytes ${maxBytes}`);
  writeStateFile(paths.decision, serialized);
}
