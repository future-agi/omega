import { createHash } from "node:crypto";
import { parseAgentSpend } from "./budgets.js";
import type { OmegaSpend } from "@omega/core";
import { isDeepStrictEqual } from "node:util";
import { GoalStack, GoalStackSnapshotError, ORGANIZED_COMPACTION_PINNED_METADATA_KEY, type GoalStackSnapshot, type JsonObject, type JsonValue, type Message } from "@omega/core";

/**
 * Persisted named-session schemas. `omega-agents-session/v1` is the Phase 2a layout with an optional
 * cumulative model-call and tool-execution counters. `omega-agents-session-batteries/v1` is
 * written only for sessions configured with them (it adds `config.features` and a pinned compaction
 * summary); a Phase 2a binary refuses it as an unsupported version. Any other protocol (including a
 * future `omega-agents-session/v2`) is refused, never migrated.
 */
export const OMEGA_AGENT_SESSION_PROTOCOL = "omega-agents-session/v1";
export const OMEGA_AGENT_SESSION_BATTERIES_PROTOCOL = "omega-agents-session-batteries/v1";
export type SessionProtocol = typeof OMEGA_AGENT_SESSION_PROTOCOL | typeof OMEGA_AGENT_SESSION_BATTERIES_PROTOCOL;
/** Opaque caller-chosen id: no dots, separators or hidden names, so it can never name a path. */
export const SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

export type SessionContent = string | readonly { readonly type: "text"; readonly text: string }[];
export interface SessionToolCall { readonly id: string; readonly name: string; readonly arguments: JsonObject; readonly providerMetadata?: JsonValue }
export type SessionMessage =
  | { readonly role: "user"; readonly content: SessionContent; readonly pinned?: true; readonly runtimeContinuation?: string }
  | { readonly role: "assistant"; readonly content: SessionContent; readonly toolCalls?: readonly SessionToolCall[] }
  | { readonly role: "tool"; readonly content: SessionContent; readonly toolCallId: string; readonly name?: string };
export interface SessionTodos { readonly ordinal: number; readonly goals: GoalStackSnapshot }
export interface SessionConfig {
  readonly profileId: string; readonly modelId: string; readonly tools: readonly string[];
  readonly todoProtocol: string; readonly maxTodoItems: number;
  /** Battery configuration (batteries schema only). A session never continues under different features. */
  readonly features?: JsonObject;
}
export type SessionExecution =
  | { readonly state: "idle" }
  | { readonly state: "running"; readonly invocationId: string; readonly startedAt: string }
  /** Durable approvals only: waiting for one decision per pending call of `decision.json` (`approvalId`). */
  | { readonly state: "suspended"; readonly invocationId: string; readonly startedAt: string; readonly suspendedAt: string; readonly approvalId: string }
  | { readonly state: "interrupted"; readonly invocationId: string; readonly startedAt: string; readonly detectedAt: string;
      readonly reason: "run-did-not-finish" | "uncommitted-write"; readonly uncommittedTools: readonly string[] };
export interface StoredSession {
  readonly protocol: SessionProtocol;
  readonly sessionId: string;
  readonly workspace: { readonly root: string; readonly device: string; readonly inode: string };
  readonly config: SessionConfig;
  readonly fingerprint: string;
  readonly revision: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly claim: { readonly generation: number; readonly token: string | null };
  readonly execution: SessionExecution;
  readonly lastRun: { readonly invocationId: string; readonly status: string; readonly finishedAt: string } | null;
  readonly history: readonly SessionMessage[];
  readonly todos: SessionTodos;
  /** Mutable conversation choice; missing/null uses the current handle's default. */
  readonly sessionModel?: string | null;
  /** Frozen at invocation admission and kept across suspensions; legacy runs use config.modelId. */
  readonly invocationModel?: string;
  /** Cumulative model calls, independent of config identity; older sessions omit it and start at zero. */
  readonly modelCalls?: number;
  /** Cumulative tool executions, independent of planned-call run limits; omitted until nonzero. */
  readonly toolCalls?: number;
  /** Required for spend-budget sessions; includes reservations persisted before dispatch. */
  readonly spend?: OmegaSpend;
  /** Origins whose flagged page text still holds a question for the next run's browser, with the classes of the findings; omitted when none. */
  readonly browserHolds?: readonly SessionBrowserHold[];
  /** Present (true) when more origins were held than `browserHolds` stores: the next run asks before every page-changing call, and one approval ends it. */
  readonly browserHoldsOverflow?: true;
  /** Origins where a secret fill asks beyond `browserHolds` (answered or `credential_prompt` findings); omitted when none. */
  readonly browserSecretOrigins?: readonly string[];
  /** Present (true) when the secret-fill origins did not all fit, when the blocking holds did not all fit, or when a restored page-content `overflow` set the mark: every secret fill asks, no approval ends it, and it lasts for the session. */
  readonly browserSecretOverflow?: true;
}

/** One held origin and the classes of its unanswered findings, as a named session stores them. */
export interface SessionBrowserHold { readonly origin: string; readonly classes: readonly string[] }
const BROWSER_HOLD_CLASSES: ReadonlySet<string> = new Set(["instruction_override", "imperative_to_agent", "exfiltration", "credential_prompt"]);
const MAX_BROWSER_HOLDS = 256;

/** Thrown for any shape violation; callers map it to a `corrupt` refusal and never write. */
export class SessionSchemaError extends Error {}
const fail = (message: string): never => { throw new SessionSchemaError(message); };

export function configFingerprint(config: SessionConfig): string {
  const base: JsonValue[] = [config.profileId, config.modelId, [...config.tools], config.todoProtocol, config.maxTodoItems];
  return createHash("sha256").update(JSON.stringify(config.features === undefined ? base : [...base, config.features])).digest("hex");
}
export function sessionProtocolFor(config: SessionConfig): SessionProtocol {
  return config.features === undefined ? OMEGA_AGENT_SESSION_PROTOCOL : OMEGA_AGENT_SESSION_BATTERIES_PROTOCOL;
}

function exact(value: unknown, where: string, required: readonly string[], optional: readonly string[] = []): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return fail(`${where} must be an object`);
  const allowed = new Set([...required, ...optional]);
  for (const key of Object.keys(value)) if (!allowed.has(key)) fail(`${where} has unknown field ${JSON.stringify(key)}`);
  for (const key of required) if (!(key in value)) fail(`${where}.${key} is missing`);
  return value as Record<string, unknown>;
}
function text(value: unknown, where: string, max: number, allowEmpty = false): string {
  if (typeof value !== "string" || value.length > max || (!allowEmpty && value.length === 0)) return fail(`${where} must be a string of at most ${max} characters`);
  return value;
}
function count(value: unknown, where: string, min = 0): number {
  if (!Number.isSafeInteger(value) || (value as number) < min) return fail(`${where} must be an integer >= ${min}`);
  return value as number;
}
function json(value: unknown, where: string, depth = 0): JsonValue {
  if (depth > 64) return fail(`${where} is nested too deeply`);
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : fail(`${where} is not finite`);
  if (Array.isArray(value)) return value.map((item, i) => json(item, `${where}[${i}]`, depth + 1));
  if (typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, json(item, `${where}.${key}`, depth + 1)]));
  }
  return fail(`${where} is not JSON`);
}
function content(value: unknown, where: string): SessionContent {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return fail(`${where} must be text`);
  return value.map((part, i) => {
    const p = exact(part, `${where}[${i}]`, ["type", "text"]);
    if (p.type !== "text") fail(`${where}[${i}] is not a text part`);
    return { type: "text" as const, text: text(p.text, `${where}[${i}].text`, 2_000_000, true) };
  });
}

/** Normalize one runtime or stored message. System/developer roles are excluded by the caller. */
function message(value: unknown, where: string, pinnedAllowed = false): SessionMessage {
  const role = (value as { role?: unknown } | null)?.role;
  if (role === "user") {
    const m = exact(value, where, ["role", "content"], pinnedAllowed ? ["runtimeContinuation", "pinned"] : ["runtimeContinuation"]);
    if (m.pinned !== undefined && m.pinned !== true) fail(`${where}.pinned must be true when present`);
    return { role, content: content(m.content, `${where}.content`), ...(m.pinned === true ? { pinned: true as const } : {}),
      ...(m.runtimeContinuation !== undefined ? { runtimeContinuation: text(m.runtimeContinuation, `${where}.runtimeContinuation`, 200) } : {}) };
  }
  if (role === "tool") {
    const m = exact(value, where, ["role", "content", "toolCallId"], ["name"]);
    return { role, content: content(m.content, `${where}.content`), toolCallId: text(m.toolCallId, `${where}.toolCallId`, 200),
      ...(m.name !== undefined ? { name: text(m.name, `${where}.name`, 200) } : {}) };
  }
  if (role === "assistant") {
    const m = exact(value, where, ["role", "content"], ["toolCalls"]);
    if (m.toolCalls === undefined) return { role, content: content(m.content, `${where}.content`) };
    if (!Array.isArray(m.toolCalls) || m.toolCalls.length === 0 || m.toolCalls.length > 100) fail(`${where}.toolCalls must hold 1..100 calls`);
    const toolCalls = (m.toolCalls as unknown[]).map((call, i) => {
      const c = exact(call, `${where}.toolCalls[${i}]`, ["id", "name", "arguments"], ["providerMetadata"]);
      const args = json(c.arguments, `${where}.toolCalls[${i}].arguments`);
      if (args === null || typeof args !== "object" || Array.isArray(args)) fail(`${where}.toolCalls[${i}].arguments must be an object`);
      return { id: text(c.id, `${where}.toolCalls[${i}].id`, 200), name: text(c.name, `${where}.toolCalls[${i}].name`, 200), arguments: args as JsonObject,
        ...(c.providerMetadata !== undefined ? { providerMetadata: json(c.providerMetadata, `${where}.toolCalls[${i}].providerMetadata`) } : {}) };
    });
    return { role, content: content(m.content, `${where}.content`), toolCalls };
  }
  return fail(`${where}.role ${JSON.stringify(role)} is not persisted`);
}

/** Every tool call is answered before the next user/assistant turn; no orphan or duplicate results. */
export function assertToolPairs(history: readonly SessionMessage[]): void {
  if (history.length > 0 && history[0]!.role !== "user") fail("history must start with a user message");
  // A compaction summary is only ever the first message: it replaces the turns before it.
  if (history.some((m, i) => i > 0 && m.role === "user" && m.pinned === true)) fail("a pinned compaction summary may only lead the history");
  let pending = new Set<string>();
  history.forEach((m, i) => {
    if (m.role === "tool") {
      if (!pending.delete(m.toolCallId)) fail(`history[${i}] answers a tool call that is not pending (orphan result)`);
      return;
    }
    if (pending.size > 0) fail(`history[${i}] follows tool calls without results (${[...pending].join(", ")})`);
    if (m.role === "assistant" && m.toolCalls) {
      pending = new Set(m.toolCalls.map((call) => call.id));
      if (pending.size !== m.toolCalls.length) fail(`history[${i}] repeats a tool call id`);
    }
  });
  if (pending.size > 0) fail(`history ends with tool calls without results (${[...pending].join(", ")})`);
}

/** Runtime messages in stored form, system/developer roles dropped; no pairing or extension check. */
export function normalizeTranscript(messages: readonly Message[], pinnedAllowed: boolean, where = "transcript"): SessionMessage[] {
  return messages.filter((m) => m.role !== "system" && m.role !== "developer").map((m, i) => {
    const { role, content: body, toolCalls, toolCallId, name } = m;
    const pinned = role === "user" && m.metadata?.[ORGANIZED_COMPACTION_PINNED_METADATA_KEY] === true;
    return message({ role, content: body, ...(toolCalls?.length ? { toolCalls: toolCalls.map(({ id, name: tool, arguments: args, providerMetadata }) =>
      ({ id, name: tool, arguments: args, ...(providerMetadata !== undefined ? { providerMetadata } : {}) })) } : {}),
      ...(role === "tool" ? { toolCallId } : {}), ...(role === "tool" && name !== undefined ? { name } : {}),
      ...(pinned ? { pinned: true } : {}),
      ...(role === "user" && m.metadata?.runtimeContinuation !== undefined ? { runtimeContinuation: m.metadata.runtimeContinuation } : {}) }, `${where}[${i}]`, pinnedAllowed);
  });
}
/** Validate stored messages (JSON from disk) with the same rules as a session's history. */
export function parseTranscript(value: unknown, where: string, max: number, pinnedAllowed: boolean): SessionMessage[] {
  if (!Array.isArray(value) || value.length > max) return fail(`${where} must hold at most ${max} messages`);
  return value.map((m, i) => message(m, `${where}[${i}]`, pinnedAllowed));
}

/** The text of a stored message, for matching a compaction summary. */
export function sessionText(content: SessionContent): string {
  return typeof content === "string" ? content : content.map((part) => part.text).join("");
}

/**
 * The persistable part of a runtime transcript: user/assistant/tool turns. Runtime system messages
 * are dropped (instructions are regenerated from current configuration, never promoted from storage).
 * The result must extend `base` (the last committed history) exactly, OR be a compaction produced by
 * THIS run: led by a pinned summary whose text is in `summaries`. Nothing else may rewrite history.
 */
export function persistableTranscript(messages: readonly Message[], base: readonly SessionMessage[],
  compaction: { readonly pinnedAllowed: boolean; readonly summaries: ReadonlySet<string> } = { pinnedAllowed: false, summaries: new Set() }): SessionMessage[] {
  const history = normalizeTranscript(messages, compaction.pinnedAllowed);
  const extendsBase = history.length >= base.length && isDeepStrictEqual(history.slice(0, base.length), base);
  const lead = history[0];
  const compacted = lead?.role === "user" && lead.pinned === true && compaction.summaries.has(sessionText(lead.content));
  if (!extendsBase && !compacted) fail("the runtime transcript neither extends the committed history nor is a compaction made by this run");
  assertToolPairs(history);
  return history;
}

const ISO = 40;
/** Battery configuration: a small plain JSON object naming only known batteries. */
function features(value: unknown): JsonObject {
  const f = exact(value, "config.features", [], ["compaction", "offload", "memory", "delegation", "skills", "mcp", "sandbox", "decisions", "handoffs", "budgets", "workspaceRetrieval", "ask", "askAgents"]);
  const parsed = json(f, "config.features");
  if (JSON.stringify(parsed).length > 4096) fail("config.features is too large");
  for (const key of Object.keys(f)) if (f[key] === null || typeof f[key] !== "object" || Array.isArray(f[key])) fail(`config.features.${key} must be an object`);
  return parsed as JsonObject;
}
function execution(value: unknown): SessionExecution {
  const state = (value as { state?: unknown } | null)?.state;
  if (state === "idle") { exact(value, "execution", ["state"]); return { state }; }
  if (state === "running") {
    const e = exact(value, "execution", ["state", "invocationId", "startedAt"]);
    return { state, invocationId: text(e.invocationId, "execution.invocationId", 100), startedAt: text(e.startedAt, "execution.startedAt", ISO) };
  }
  if (state === "suspended") {
    const e = exact(value, "execution", ["state", "invocationId", "startedAt", "suspendedAt", "approvalId"]);
    return { state, invocationId: text(e.invocationId, "execution.invocationId", 100), startedAt: text(e.startedAt, "execution.startedAt", ISO),
      suspendedAt: text(e.suspendedAt, "execution.suspendedAt", ISO), approvalId: text(e.approvalId, "execution.approvalId", 100) };
  }
  if (state !== "interrupted") return fail("execution.state is unknown");
  const e = exact(value, "execution", ["state", "invocationId", "startedAt", "detectedAt", "reason", "uncommittedTools"]);
  if (e.reason !== "run-did-not-finish" && e.reason !== "uncommitted-write") fail("execution.reason is unknown");
  if (!Array.isArray(e.uncommittedTools) || e.uncommittedTools.length > 100) fail("execution.uncommittedTools must be a bounded array");
  return { state, invocationId: text(e.invocationId, "execution.invocationId", 100), startedAt: text(e.startedAt, "execution.startedAt", ISO),
    detectedAt: text(e.detectedAt, "execution.detectedAt", ISO), reason: e.reason as "run-did-not-finish" | "uncommitted-write",
    uncommittedTools: (e.uncommittedTools as unknown[]).map((tool, i) => text(tool, `execution.uncommittedTools[${i}]`, 300)) };
}

/** Only a session configured with durable approvals can be suspended. */
function suspendable(e: SessionExecution, config: SessionConfig): SessionExecution {
  if (e.state === "suspended" && config.features?.decisions === undefined) fail("execution is suspended but durable approvals are not configured");
  return e;
}

/**
 * Strictly validate a parsed state file. The protocol check runs first so newer schemas are named; a value
 * without a string protocol (`{}`, `null`, `[]`, ...) is not a session file of any version: corrupt.
 */
export function parseStoredSession(value: unknown, limits: { readonly maxMessages: number; readonly maxTodoItems: number }): StoredSession {
  const protocol = (value as { protocol?: unknown } | null)?.protocol;
  if (typeof protocol !== "string") fail("state is not a session object with a protocol");
  if (protocol !== OMEGA_AGENT_SESSION_PROTOCOL && protocol !== OMEGA_AGENT_SESSION_BATTERIES_PROTOCOL) throw new SessionSchemaError(`unsupported protocol ${JSON.stringify(protocol)}`);
  const batteries = protocol === OMEGA_AGENT_SESSION_BATTERIES_PROTOCOL;
  const s = exact(value, "session", ["protocol", "sessionId", "workspace", "config", "fingerprint", "revision", "createdAt", "updatedAt", "claim", "execution", "lastRun", "history", "todos"], ["sessionModel", "invocationModel", "modelCalls", "toolCalls", "browserHolds", "browserHoldsOverflow", "browserSecretOrigins", "browserSecretOverflow", ...(batteries ? ["spend"] : [])]);
  const sessionId = text(s.sessionId, "sessionId", 64);
  if (!SESSION_ID_PATTERN.test(sessionId)) fail("sessionId is invalid");
  const w = exact(s.workspace, "workspace", ["root", "device", "inode"]);
  const c = exact(s.config, "config", ["profileId", "modelId", "tools", "todoProtocol", "maxTodoItems", ...(batteries ? ["features"] : [])]);
  if (!Array.isArray(c.tools) || c.tools.length > 64) fail("config.tools must be a bounded array");
  const config: SessionConfig = { profileId: text(c.profileId, "config.profileId", 200), modelId: text(c.modelId, "config.modelId", 300),
    tools: (c.tools as unknown[]).map((tool, i) => text(tool, `config.tools[${i}]`, 200)), todoProtocol: text(c.todoProtocol, "config.todoProtocol", 100),
    maxTodoItems: count(c.maxTodoItems, "config.maxTodoItems", 1), ...(batteries ? { features: features(c.features) } : {}) };
  if (s.fingerprint !== configFingerprint(config)) fail("fingerprint does not match config");
  let spend: OmegaSpend | undefined;
  if (config.features?.budgets !== undefined) {
    try { spend = parseAgentSpend(s.spend); } catch (error) { fail(`session spend is invalid (${String(error)})`); }
  } else if (s.spend !== undefined) fail("spend requires the budgets feature");
  const browserHolds = s.browserHolds === undefined ? [] : browserHoldList(s.browserHolds);
  if (s.browserHoldsOverflow !== undefined && s.browserHoldsOverflow !== true) fail("browserHoldsOverflow must be true when present");
  const browserSecretOrigins = s.browserSecretOrigins === undefined ? [] : browserSecretOriginList(s.browserSecretOrigins);
  if (s.browserSecretOverflow !== undefined && s.browserSecretOverflow !== true) fail("browserSecretOverflow must be true when present");
  const claim = exact(s.claim, "claim", ["generation", "token"]);
  if (claim.token !== null) text(claim.token, "claim.token", 200);
  const lastRun = s.lastRun === null ? null : exact(s.lastRun, "lastRun", ["invocationId", "status", "finishedAt"]);
  if (!Array.isArray(s.history) || s.history.length > limits.maxMessages) fail(`history must hold at most ${limits.maxMessages} messages`);
  const history = (s.history as unknown[]).map((m, i) => message(m, `history[${i}]`, batteries));
  assertToolPairs(history);
  const t = exact(s.todos, "todos", ["ordinal", "goals"]);
  let goals: GoalStackSnapshot;
  try {
    goals = GoalStack.restore(t.goals, { maxOpenFrames: limits.maxTodoItems, maxClosedHistory: limits.maxTodoItems * 2 }).snapshotState();
  } catch (error) { throw error instanceof GoalStackSnapshotError ? new SessionSchemaError(`todos: ${error.message}`) : error; }
  const ordinal = count(t.ordinal, "todos.ordinal");
  const toolCalls = !Object.hasOwn(s, "toolCalls") || s.toolCalls === undefined ? 0 : count(s.toolCalls, "toolCalls");
  if ([...goals.open, ...goals.closed].some((f) => f.lastProgressTurn > ordinal)) fail("todos.ordinal precedes a recorded todo turn");
  return {
    protocol: protocol as SessionProtocol, sessionId,
    workspace: { root: text(w.root, "workspace.root", 4096), device: text(w.device, "workspace.device", 40), inode: text(w.inode, "workspace.inode", 40) },
    config, fingerprint: s.fingerprint as string, revision: count(s.revision, "revision", 1),
    createdAt: text(s.createdAt, "createdAt", ISO), updatedAt: text(s.updatedAt, "updatedAt", ISO),
    claim: { generation: count(claim.generation, "claim.generation"), token: claim.token as string | null },
    execution: suspendable(execution(s.execution), config),
    lastRun: lastRun === null ? null : { invocationId: text(lastRun.invocationId, "lastRun.invocationId", 100),
      status: text(lastRun.status, "lastRun.status", 40), finishedAt: text(lastRun.finishedAt, "lastRun.finishedAt", ISO) },
    ...(s.sessionModel === undefined ? {} : { sessionModel: s.sessionModel === null ? null : text(s.sessionModel, "sessionModel", 300) }),
    ...(s.invocationModel === undefined ? {} : { invocationModel: text(s.invocationModel, "invocationModel", 300) }),
    history, todos: { ordinal, goals }, modelCalls: s.modelCalls === undefined ? 0 : count(s.modelCalls, "modelCalls"),
    ...(toolCalls > 0 ? { toolCalls } : {}), ...(spend ? { spend } : {}), ...(browserHolds.length > 0 ? { browserHolds } : {}), ...(s.browserHoldsOverflow === true ? { browserHoldsOverflow: true as const } : {}),
    ...(browserSecretOrigins.length > 0 ? { browserSecretOrigins } : {}), ...(s.browserSecretOverflow === true ? { browserSecretOverflow: true as const } : {})
  };
}

function browserSecretOriginList(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > MAX_BROWSER_HOLDS) return fail(`browserSecretOrigins must be an array of at most ${MAX_BROWSER_HOLDS} origins`);
  return value.map((entry, i) => text(entry, `browserSecretOrigins[${i}]`, 2048));
}

function browserHoldList(value: unknown): SessionBrowserHold[] {
  if (!Array.isArray(value) || value.length > MAX_BROWSER_HOLDS) return fail(`browserHolds must be an array of at most ${MAX_BROWSER_HOLDS} origins`);
  return value.map((entry, i) => {
    const hold = exact(entry, `browserHolds[${i}]`, ["origin", "classes"]);
    const classes = hold.classes;
    if (!Array.isArray(classes) || classes.length === 0 || classes.length > BROWSER_HOLD_CLASSES.size) return fail(`browserHolds[${i}].classes must name 1..${BROWSER_HOLD_CLASSES.size} classes`);
    return { origin: text(hold.origin, `browserHolds[${i}].origin`, 2048),
      classes: (classes as unknown[]).map((cls, j) => BROWSER_HOLD_CLASSES.has(String(cls)) && typeof cls === "string" ? cls : fail(`browserHolds[${i}].classes[${j}] is not a known class`)) };
  });
}

/** The stored fingerprint is this configuration's (only modelId normalized), or the legacy one's when given. */
export function fingerprintMatches(stored: StoredSession, config: SessionConfig, legacy?: SessionConfig): boolean {
  return [config, ...(legacy ? [legacy] : [])].some((candidate) => {
    const expected = { ...candidate, modelId: stored.config.modelId };
    if (stored.fingerprint === configFingerprint(expected)) return true;
    // The batteries format supports pinned summaries. An empty feature set adds no tools or privileges.
    if (Object.keys(stored.config.features ?? {}).length === 0 && Object.keys(expected.features ?? {}).length === 0) {
      const { features: _empty, ...plain } = expected;
      return stored.fingerprint === configFingerprint({ ...plain, ...(stored.config.features ? { features: {} } : {}) });
    }
    return false;
  });
}
