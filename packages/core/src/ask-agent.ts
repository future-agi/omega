/**
 * Agents asking agents: the `ask_agent` and `ask_agent_result` tools.
 *
 * An agent asks another agent of its workspace for something and gets the answer back, without building a team. The
 * asked agent answers in a run of its own: its own instructions, memory, tools, sandbox and approval policy. The
 * caller's run records `agent.ask.started` and `agent.ask.finished`, and the asked agent's run records
 * `agent.ask.received`, so each run links to the other.
 *
 * The tools work over an {@link AskAgentDirectory}: `resolve` finds the agent a call names and `run` runs it. An app
 * made with `createOmega` gives its registered agents a directory of the app's agents (ask-agent-app.ts). A host
 * with agents of its own, such as a workspace service, passes its directory to {@link createAskAgentTools}.
 *
 * Every ask is checked before the asked agent runs, in this order: the name resolves to exactly one agent, that agent
 * is not the caller, the tenancy matches (an ask never leaves the caller's org and workspace), the asked agent's
 * `askPolicy` admits the caller, and the depth, concurrency and per-run limits hold. A refusal is a result with
 * `status: "refused"`, and an ask a depth, concurrency or per-run limit held back is a result with `status: "not_sent"`:
 * each with a code and a plain message, and no run of the asked agent.
 */
import { randomUUID } from "node:crypto";
import { ownField } from "./own-fields.js";
import { OmegaSpendBudgetExceededError } from "./spend-budget.js";
import { askRunMade, noteAskRunMade } from "./ask-agent-count.js";
import { collectedByStore, hasHandleCapacity, noteCollected } from "./ask-agent-collected-handles.js";
import { secondsText } from "./ask-agent-trace.js";
import { askAgentHandleScopesMatch, InMemoryAskAgentHandleStore, type AskAgentHandleRecord, type AskAgentHandleScope, type AskAgentHandleStore } from "./ask-agent-handle-store.js";
import { askAgentServerScope } from "./ask-agent-handle-scope.js";
import { traceEvent } from "./tracing.js";
import { ToolSuspension, suspendableTool } from "./tool-suspension.js";
import type { AgentAskPolicy } from "./ask-agent-policy.js";
import type { AgentId, JsonObject, JsonValue, ModelUsage, ToolDefinition, ToolExecutionContext, TraceSink } from "./types.js";

/** The tool an agent asks another agent with. */
export const ASK_AGENT_TOOL_NAME = "ask_agent";
/** The tool an agent collects an ask's answer with, after `ask_agent` returned a handle or timed out. */
export const ASK_AGENT_RESULT_TOOL_NAME = "ask_agent_result";
/** The `protocol` of the state an ask's tool suspension journals. */
export const OMEGA_ASK_AGENT_SUSPENSION_PROTOCOL = "omega-ask-agent-suspension/v1";

/** The limits an ask runs under when the options set none. */
export const ASK_AGENT_DEFAULT_LIMITS = Object.freeze({
  /** How long `wait: "answer"` waits for the answer. */
  timeoutMs: 120_000,
  /** How long the asked agent's run may take in all, also after the caller stopped waiting. */
  maxRunMs: 600_000,
  /** How deep a chain of asks may go: the first ask is depth 1. */
  maxDepth: 3,
  /** How many asks may run at once under one top-level run. */
  maxConcurrent: 4,
  /** How many asks one run may make. */
  maxPerRun: 10
});

/** The most a `timeoutMs` may be, for the options and for one `ask_agent_result` call. */
export const ASK_AGENT_MAX_TIMEOUT_MS = 600_000;
const MAX_REQUEST_CHARS = 16_000;
const MAX_AGENT_REF_CHARS = 200;
const MAX_CONTEXT_ITEMS = 32;
const MAX_CONTEXT_ITEM_CHARS = 2_000;
const MAX_TRACE_REQUEST_CHARS = 500;
const MAX_CONTACT_CHARS = 200;
/** Said of every answer, in the model's copy of a result and in the `done` message. */
const ANSWER_SOURCE = "from its own memory and tools";
const MAX_SUSPENSION_STATE_BYTES = 256 * 1024;
const MAX_HANDLES = 256;
// Set by the runtime on a journaled call of a suspendable tool (runtime.ts and agent-as-tool.ts read the same symbol): only
// there can a ToolSuspension pause the caller's run instead of failing the call.
const SUSPENSION_JOURNALED = Symbol.for("omega.tool.suspension-journaled");

function journaled(context: ToolExecutionContext): boolean {
  return Object.hasOwn(context, SUSPENSION_JOURNALED) && (context as unknown as Record<symbol, unknown>)[SUSPENSION_JOURNALED] === true;
}

function needsApproval(askId: string, agent: AskAgentPeer): AskAgentResult {
  return {
    askId, status: "failed", agent, code: "ask_needs_approval",
    message: `${agent.name} stopped at an approval a person has to give, and this run cannot wait for it because it has no durable journal. Ask again once the approval is given.`
  };
}

/**
 * `answer` (default) waits for the answer within the timeout; `handle` returns at once with an id to collect it by.
 * If the execution host cannot assign a handle scope, `handle` is refused with `ask_invalid_request` without sending the ask.
 */
export type AskAgentWait = "answer" | "handle";

/** What `ask_agent` is called with. */
export interface AskAgentInput {
  /** The asked agent's id, or its name when no agent has that id. A name two agents share is refused. */
  readonly agent: string;
  /** What the caller asks for, in plain words. */
  readonly request: string;
  /** Files and references the asked agent may use. They are passed as text; the asked agent reads them with its own tools. */
  readonly context?: AskAgentContextInput;
  readonly wait?: AskAgentWait;
}

/** Files and references an ask passes along. */
export interface AskAgentContextInput {
  readonly files?: readonly string[];
  readonly refs?: readonly string[];
}

/**
 * How an ask ended: `done` (answered), `refused` (the call, the tenancy or the asked agent's settings refused it),
 * `not_sent` (a depth, concurrency or per-run limit held it back: `ask_depth_limit`, `ask_concurrency_limit`,
 * `ask_run_limit`), `failed`, or `timed_out`.
 */
export type AskAgentStatus = "done" | "refused" | "not_sent" | "failed" | "timed_out";


/**
 * Why an ask was refused, not sent, failed or timed out.
 * `ask_ambiguous_handle` means several open asks match a collection without an askId.
 */
export type AskAgentCode =
  | "ask_invalid_request"
  | "ask_unknown_agent"
  | "ask_ambiguous_agent"
  | "ask_self"
  | "ask_cross_workspace"
  | "ask_no_workspace"
  | "ask_refused_by_target"
  | "ask_depth_limit"
  | "ask_concurrency_limit"
  | "ask_run_limit"
  | "ask_target_failed"
  | "ask_budget_exceeded"
  | "ask_cancelled"
  | "ask_needs_approval"
  | "ask_timeout"
  | "ask_unknown_handle"
  | "ask_ambiguous_handle";

/**
 * The agent an ask went to, or the agent named in a collection. The fixed marker
 * `{ id: "unknown", name: "unknown agent" }` indicates that no single agent was identified.
 */
export interface AskAgentPeer {
  readonly id: AgentId;
  readonly name: string;
}

/** A file or object the asked agent produced for the caller. */
export interface AskAgentArtifact {
  readonly name: string;
  readonly uri?: string;
  readonly mediaType?: string;
}

/** What `ask_agent` (with `wait: "answer"`) and `ask_agent_result` return once the ask ended. */
export interface AskAgentResult {
  readonly askId: string;
  readonly status: AskAgentStatus;
  /** The asked agent, or the fixed marker `{ id: "unknown", name: "unknown agent" }` when none resolved (see {@link AskAgentPeer}). */
  readonly agent: AskAgentPeer;
  /** The asked agent's answer, when `status` is `done`. */
  readonly answer?: string;
  readonly artifacts?: readonly AskAgentArtifact[];
  /** The asked agent's run, once it ran. */
  readonly runId?: string;
  readonly traceId?: string;
  /** Set for every status but `done`. */
  readonly code?: AskAgentCode;
  /** A plain sentence saying what happened, for every status but `done`. */
  readonly message?: string;
  /** The asked agent's token usage, when its provider reports it. */
  readonly usage?: ModelUsage;
  /**
   * The asks sent for this request when this result was made, and askAgents.maxPerRun. A result `ask_agent_result`
   * returns counts the asks of the request that collects it.
   */
  readonly asks?: AskAgentCount;
  /** True if the wait timed out with a stored ask that `ask_agent_result` can collect in the same scope. */
  readonly open?: true;
  /**
   * For code `ask_refused_by_target` only: one line for a person on why the ask was not sent and whom to contact, as
   * Studio shows it on the ask's row: "Not sent · Payroll's settings don't allow Trip Planner to ask. Contact Dana
   * Okafor (Finance) to request access." The contact is the asked agent's `askPolicy.contact`, else the app's
   * askAgents contact, else "the app owner". The model's copy of the result leaves it out (it reads `message`).
   */
  readonly refusalSummary?: string;
}

/** The asks sent for one request, and how many it may send (askAgents.maxPerRun). */
export interface AskAgentCount {
  readonly sent: number;
  readonly limit: number;
}

/** What `ask_agent` with `wait: "handle"`, and `ask_agent_result` of an ask still running, return. */
export interface AskAgentHandle {
  readonly askId: string;
  readonly status: "running";
  readonly agent: AskAgentPeer;
  /** The asks sent for this request when the handle was made, and askAgents.maxPerRun: on the handle `ask_agent` returns. */
  readonly asks?: AskAgentCount;
}

export type { AgentAskPolicy } from "./ask-agent-policy.js";

/** The limits of the asks a run makes. Each is a positive whole number; see {@link ASK_AGENT_DEFAULT_LIMITS}. */
export interface AskAgentLimits {
  /** Milliseconds to wait for an answer before returning `timed_out`. Also the default collection wait. Whole number from 1 to 600,000. @default 120000 */ readonly timeoutMs?: number;
  /** Milliseconds the asked run can take, including after the caller stops waiting. Whole number from 1 to 86,400,000. @default 600000 */ readonly maxRunMs?: number;
  /** Maximum depth of an ask chain, with the first ask at depth 1. Whole number from 1 to 16. @default 3 */ readonly maxDepth?: number;
  /** Maximum asks running at once under a top-level run. Whole number from 1 to 64. @default 4 */ readonly maxConcurrent?: number;
  /** Maximum asks sent per run. Refused or unsent asks do not count. Whole number from 1 to 1,000. @default 10 */ readonly maxPerRun?: number;
}

/** `createOmega({ askAgents })`: the limits, and where handles are kept (default: in memory). */
export interface AskAgentAppOptions extends AskAgentLimits {
  /** Store for handles read by `ask_agent_result`. Defaults to an in-memory store. A custom store must expose `get`, `put` and `update`. */ readonly handles?: AskAgentHandleStore;
  /** Who manages this app's ask settings, as a person reads it: 1-200 characters. The `ask_run_limit` message names it. */
  readonly contact?: string;
}

/** The asking run, as the tool read it from its own execution context. */
export interface AskAgentCaller {
  readonly agentId: AgentId;
  readonly agentName: string;
  readonly runId: string;
  readonly traceId: string;
  readonly sessionId: string;
  readonly userId?: string;
  readonly orgId?: string;
  readonly workspaceId?: string;
  /** How deep the caller already is in a chain of asks: 0 for a run nobody asked. */
  readonly depth: number;
  /** The agents of the ask chain so far, ending with the caller. */
  readonly chain: readonly AgentId[];
}

/** An agent a directory can run for an ask. */
export interface AskAgentTarget {
  readonly id: AgentId;
  readonly name: string;
  readonly description?: string;
  /** The org the agent belongs to, when the directory binds it to one. An ask from another org is refused. */
  readonly orgId?: string;
  /** The workspace the agent belongs to, when the directory binds it to one. An ask from another workspace is refused. */
  readonly workspaceId?: string;
  /** Who may ask it. Absent: `{ from: "workspace" }`. */
  readonly askPolicy?: AgentAskPolicy;
}

/** One run of an asked agent, as a directory's `run` receives it. */
export interface AskAgentRunRequest {
  readonly askId: string;
  readonly caller: AskAgentCaller;
  /** The tool call that dispatched the ask. */
  readonly callId?: string;
  readonly request: string;
  readonly context?: AskAgentContextInput;
  /** Fires when the caller's run stops, or when the ask's `maxRunMs` passed. */
  readonly signal: AbortSignal;
  /** The state an earlier run of this ask suspended with (`AskAgentApprovalPending.state`): continue that run. */
  readonly resume?: JsonObject;
  /**
   * With `resume`: the decision a person gave, through the asking host, on the approval the asked agent stopped at. Absent
   * when the asking host did not decide it (the asked agent's own approvals decide it).
   */
  readonly decision?: boolean;
}

/** How a directory's run of an asked agent ended. */
export interface AskAgentRunOutcome {
  readonly status: "done" | "failed";
  readonly answer?: string;
  readonly artifacts?: readonly AskAgentArtifact[];
  readonly runId?: string;
  readonly traceId?: string;
  readonly usage?: ModelUsage;
  readonly code?: AskAgentCode;
  readonly message?: string;
}

/**
 * Thrown by a directory's `run` when the asked agent stopped at an approval that a person has to give. `state` is what
 * the directory needs to continue that run (it comes back as `AskAgentRunRequest.resume`); `reason` is the error the
 * approval suspended with. The ask tool turns it into a suspension of the caller's run, as a delegated approval is.
 */
export class AskAgentApprovalPending extends Error {
  constructor(readonly state: JsonObject, readonly reason: Error) {
    super(reason.message);
    this.name = "AskAgentApprovalPending";
  }
}

/** Finds and runs the agents an ask may go to. */
export interface AskAgentDirectory {
  /** The agents `ref` names for this caller: none for an unknown name, more than one for a name that is ambiguous. */
  resolve(ref: string, caller: AskAgentCaller): readonly AskAgentTarget[] | Promise<readonly AskAgentTarget[]>;
  /** Runs the asked agent in its own context: its own memory, tools, sandbox and approvals. */
  run(target: AskAgentTarget, request: AskAgentRunRequest): Promise<AskAgentRunOutcome>;
}

/** Where the asks of one top-level run are counted: every ask of its chain counts against `maxConcurrent`. */
export interface AskAgentRoot {
  live: number;
}

/** Where a run stands in a chain of asks. A host reads it from its own records of the run, not from the model. */
export interface AskAgentFrame {
  readonly depth: number;
  readonly chain: readonly AgentId[];
  readonly root: AskAgentRoot;
}

/** A new chain: depth 0, before any ask. */
export function askAgentRootFrame(agentId: AgentId): AskAgentFrame {
  return { depth: 0, chain: [agentId], root: { live: 0 } };
}

/** Options of {@link createAskAgentTools}. */
export interface AskAgentToolOptions {
  readonly directory: AskAgentDirectory;
  /** Where the calling run stands in its chain of asks. Default: a new chain (depth 0). */
  readonly frame?: AskAgentFrame;
  readonly limits?: AskAgentLimits;
  /**
   * Where handles are kept, so `ask_agent_result` can collect an ask that returned a handle or timed out. Pass one store
   * to every run that should collect another run's asks. Discovery without an `askId` tracks completed collections
   * per store within the process. Default: a new {@link InMemoryAskAgentHandleStore}.
   */
  readonly handles?: AskAgentHandleStore;
  /**
   * Where the caller-side events go: `agent.ask.started`, `agent.ask.finished`, `agent.ask.refused` (a refusal),
   * `agent.ask.not_sent` (a limit held the ask back), `agent.ask.collect` (an ask_agent_result call), and
   * `agent.ask.collected` (an ask_agent_result call returned how an earlier ask ended: the collecting call's id, the
   * asking call's id, and the milliseconds from the ask's start).
   */
  readonly trace?: TraceSink;
  /** The agents the tool description names, so the model knows whom it can ask. */
  readonly peers?: readonly AskAgentTarget[];
  /** The agent these tools were built for. A run of any other agent that reaches them is refused. */
  readonly agentId?: AgentId;
  /** Who manages the app's ask settings, as a person reads it. */
  readonly contact?: string;
  /**
   * The workspace agents that do not take this agent's asks. Used for the offered line and the trace only: they are never
   * added to the tool description the model reads.
   */
  readonly unavailable?: readonly AskAgentTarget[];
}

interface ResolvedLimits {
  readonly timeoutMs: number;
  readonly maxRunMs: number;
  readonly maxDepth: number;
  readonly maxConcurrent: number;
  readonly maxPerRun: number;
}

function limitValue(limits: AskAgentLimits | undefined, key: keyof ResolvedLimits, max: number): number {
  const value: unknown = limits === undefined ? undefined : ownField(limits, key);
  if (value === undefined) return ASK_AGENT_DEFAULT_LIMITS[key];
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > max) {
    throw new RangeError(`askAgents.${key} must be a whole number from 1 to ${max}, got ${String(value)}.`);
  }
  return value;
}

/** The limits `limits` sets, checked, over {@link ASK_AGENT_DEFAULT_LIMITS}. Throws a RangeError for a bad value. */
export function resolveAskAgentLimits(limits: AskAgentLimits | undefined): ResolvedLimits {
  return {
    timeoutMs: limitValue(limits, "timeoutMs", ASK_AGENT_MAX_TIMEOUT_MS),
    maxRunMs: limitValue(limits, "maxRunMs", 86_400_000),
    maxDepth: limitValue(limits, "maxDepth", 16),
    maxConcurrent: limitValue(limits, "maxConcurrent", 64),
    maxPerRun: limitValue(limits, "maxPerRun", 1_000)
  };
}

/** The caller as its run's own context holds it: own fields only, so `Object.prototype` names no tenancy. */
export function askAgentCaller(context: ToolExecutionContext, frame: AskAgentFrame): AskAgentCaller {
  const userId = ownField(context, "userId");
  const orgId = ownField(context, "orgId");
  const workspaceId = ownField(context, "workspaceId");
  const agentName = ownField(context.agent, "name");
  return {
    agentId: context.agent.id,
    agentName: typeof agentName === "string" ? agentName : context.agent.id,
    runId: context.runId,
    traceId: context.traceId,
    sessionId: context.sessionId,
    ...(typeof userId === "string" ? { userId } : {}),
    ...(typeof orgId === "string" ? { orgId } : {}),
    ...(typeof workspaceId === "string" ? { workspaceId } : {}),
    depth: frame.depth,
    chain: [...frame.chain]
  };
}

function handleScope(caller: AskAgentCaller): AskAgentHandleScope | undefined {
  const serverScope = askAgentServerScope();
  if (serverScope === null) return undefined;
  if (serverScope !== undefined) return { ...serverScope, agentId: caller.agentId, server: true };
  const userId = ownField(caller, "userId");
  const orgId = ownField(caller, "orgId");
  const workspaceId = ownField(caller, "workspaceId");
  return {
    agentId: caller.agentId,
    sessionId: caller.sessionId,
    ...(userId !== undefined ? { userId } : {}),
    ...(orgId !== undefined ? { orgId } : {}),
    ...(workspaceId !== undefined ? { workspaceId } : {})
  };
}

/** The answers of asks still running in this process, per store, so a collect can wait on them without polling. */
const waitingByStore = new WeakMap<AskAgentHandleStore, Map<string, Promise<AskAgentResult>>>();
// A store without list can discover handles this process has put, across all tool pairs sharing the store.
const indexedByStore = new WeakMap<AskAgentHandleStore, Map<string, Set<string>>>();

function waitingFor(store: AskAgentHandleStore): Map<string, Promise<AskAgentResult>> {
  let waiting = waitingByStore.get(store);
  if (waiting === undefined) { waiting = new Map(); waitingByStore.set(store, waiting); }
  return waiting;
}

async function readHandle(store: AskAgentHandleStore, askId: string, scope: AskAgentHandleScope): Promise<AskAgentHandleRecord | undefined> {
  const record = await store.get(askId, scope);
  return record?.askId === askId && askAgentHandleScopesMatch(record.scope, scope) ? record : undefined;
}

function scopeKey(scope: AskAgentHandleScope): string {
  // Encode each field on its own so an inherited array serializer cannot join distinct scopes.
  const fields = [ownField(scope, "server"), ownField(scope, "agentId"), ownField(scope, "sessionId"),
    ownField(scope, "userId"), ownField(scope, "orgId"), ownField(scope, "workspaceId")];
  return `[${fields.map((field) => JSON.stringify(field) ?? "null").join(",")}]`;
}

function indexHandle(store: AskAgentHandleStore, scope: AskAgentHandleScope, askId: string): void {
  if (store.list !== undefined) return;
  let index = indexedByStore.get(store);
  if (index === undefined) { index = new Map(); indexedByStore.set(store, index); }
  const key = scopeKey(scope);
  let ids = index.get(key);
  if (ids === undefined) { ids = new Set(); index.set(key, ids); }
  ids.add(askId);
}

async function scopedHandles(store: AskAgentHandleStore, scope: AskAgentHandleScope): Promise<AskAgentHandleRecord[]> {
  if (store.list !== undefined) return (await store.list(scope)).filter((held) => askAgentHandleScopesMatch(held.scope, scope));
  const index = indexedByStore.get(store);
  const key = scopeKey(scope);
  const ids = index?.get(key);
  if (ids === undefined) return [];
  const records = await Promise.all([...ids].map(async (id) => {
    const held = await readHandle(store, id, scope);
    if (held === undefined) ids.delete(id);
    return held;
  }));
  if (ids.size === 0 && index?.get(key) === ids) index.delete(key);
  return records.filter((held) => held !== undefined);
}

function askStartTime(held: AskAgentHandleRecord): number {
  const askedAt = ownField(held, "askedAt");
  return Date.parse(typeof askedAt === "string" ? askedAt : held.createdAt);
}

function openHandles(store: AskAgentHandleStore, records: readonly AskAgentHandleRecord[]): AskAgentHandleRecord[] {
  const collected = collectedByStore.get(store);
  return records.filter((held) => held.status === "running" || !collected?.has(held.askId))
    .reverse().sort((a, b) => askStartTime(b) - askStartTime(a));
}

function describeOpenHandles(open: readonly AskAgentHandleRecord[], label = "Open asks in this thread:"): string {
  if (open.length === 0) return "There are no open asks in this thread.";
  const lines = open.map((held) => {
    const question = ownField(held, "question");
    const text = typeof question === "string" ? JSON.stringify(textStart(question, MAX_TRACE_REQUEST_CHARS)) : "(question text not recorded)";
    return `- ${held.askId} (${held.agent.name}): ${text}`;
  });
  return `${label}\n${lines.join("\n")}`;
}

const COLLECT_BY_ID = "Call ask_agent_result again with the askId of the ask to collect.";

/** Reads the store until the ask has a result, `ms` passed or `signal` fired: for an ask another process runs. */
async function pollStore(store: AskAgentHandleStore, askId: string, scope: AskAgentHandleScope, ms: number, signal: AbortSignal | undefined): Promise<AskAgentResult | undefined> {
  const end = Date.now() + ms;
  while (Date.now() < end && signal?.aborted !== true) {
    await new Promise((resolve) => setTimeout(resolve, Math.max(1, Math.min(250, end - Date.now()))));
    const record = await readHandle(store, askId, scope);
    const result = record === undefined ? undefined : ownField(record, "result");
    if (result !== undefined) return result;
  }
  return undefined;
}

/**
 * Whether `target` is outside the caller's org or workspace (admission's `ask_cross_workspace` or `ask_no_workspace`). The
 * ask tools treat such a target as one that does not exist: the same code and sentence as an unknown agent, and no name, so
 * a directory that spans tenants does not tell the caller that an agent exists in another tenant.
 */
function outsideTenancy(caller: AskAgentCaller, target: AskAgentTarget): boolean {
  const code = askAgentAdmission(caller, target)?.code;
  return code === "ask_cross_workspace" || code === "ask_no_workspace";
}

/** The refusal an ask gets for `target`, or undefined when the ask is admitted. Tenancy fields are read as own fields. */
export function askAgentAdmission(caller: AskAgentCaller, target: AskAgentTarget, counts?: { readonly made: number; readonly maxPerRun: number }):
  { readonly code: AskAgentCode; readonly message: string } | undefined {
  if (target.id === caller.agentId) {
    return { code: "ask_self", message: `${caller.agentName} cannot ask itself. Answer it yourself, or ask another agent.` };
  }
  const callerOrg = ownField(caller, "orgId");
  const callerWorkspace = ownField(caller, "workspaceId");
  const targetOrg = ownField(target, "orgId");
  const targetWorkspace = ownField(target, "workspaceId");
  if ((targetWorkspace !== undefined && callerWorkspace === undefined) || (targetOrg !== undefined && callerOrg === undefined)) {
    return { code: "ask_no_workspace", message: `${target.name} belongs to a workspace, and this run is not in one, so it cannot ask ${target.name}. Run this agent in that workspace to ask it.` };
  }
  if ((targetWorkspace !== undefined && targetWorkspace !== callerWorkspace) || (targetOrg !== undefined && targetOrg !== callerOrg)) {
    return { code: "ask_cross_workspace", message: `${target.name} is in another workspace. An agent can ask only agents of its own workspace; ask one of those instead.` };
  }
  const policy = ownField(target, "askPolicy");
  const from: unknown = policy === undefined ? "workspace" : ownField(policy, "from");
  const admitted = from === "workspace" || (Array.isArray(from) && from.includes(caller.agentId)); // a policy without `from` admits nobody
  if (!admitted) {
    const list = Array.isArray(from);
    const clause = list ? `they don't list ${caller.agentName}` : "they take no asks from other agents";
    const tally = counts === undefined ? "" : `not counted, asks sent for this request: still ${counts.made} of ${counts.maxPerRun}; `;
    // Who manages the policy, on a line of its own; adding the caller is offered only where the fix is a list entry.
    const contact = askPolicyContact(target);
    const manages = contact === undefined ? "" : `${contact} manages who can ask ${target.name}${list ? ` and can add ${caller.agentName}` : ""}.\n`;
    return { code: "ask_refused_by_target", message: `${target.name}'s settings refused this ask: ${clause}, so ${target.name} didn't run or see the question.\n${manages}Detail: ask_refused_by_target; ${tally}setting: ${target.name}'s askPolicy.from${list ? ` (add ${caller.agentId})` : ""}.` };
  }
  return undefined;
}

/** Who manages `target`'s askPolicy, as a person reads it: a string of 1-200 characters, else undefined. */
export function askPolicyContact(target: AskAgentTarget): string | undefined {
  const policy = ownField(target, "askPolicy");
  const contact: unknown = policy === undefined || policy === null ? undefined : ownField(policy, "contact");
  return typeof contact === "string" && contact.length >= 1 && contact.length <= MAX_CONTACT_CHARS ? contact : undefined;
}

const askAgentInputSchema: JsonObject = {
  type: "object",
  properties: {
    agent: { type: "string", description: "The id or name of the agent to ask." },
    request: { type: "string", description: "What you need from that agent, in plain words. It answers from its own memory and tools." },
    context: {
      type: "object",
      properties: {
        files: { type: "array", items: { type: "string" }, description: "Paths of files the agent may read." },
        refs: { type: "array", items: { type: "string" }, description: "Links, ids or other references the agent may use." }
      },
      additionalProperties: false
    },
    wait: {
      type: "string",
      enum: ["answer", "handle"],
      description: "answer (default): wait for the answer. handle: return at once with an askId; collect the answer later with ask_agent_result."
    }
  },
  required: ["agent", "request"],
  additionalProperties: false
};

const askAgentResultInputSchema: JsonObject = {
  type: "object",
  properties: {
    /** The exact handle returned by `ask_agent`, not the tool call id. When omitted, a unique open ask is selected in scope. */
    askId: { type: "string", description: "The exact askId ask_agent returned. If omitted, collect the sole open ask to agent, or the sole open ask in this thread if agent is also omitted." },
    /** The asked agent's id, or its name when no agent has that id. Used only without `askId`. */
    agent: { type: "string", description: "The asked agent's id or name. Used if askId is omitted." },
    wait: { type: "string", enum: ["answer", "status"], description: "answer (default): wait for the answer. status: say at once whether it is ready." },
    timeoutMs: { type: "number", description: "How long to wait for the answer, in milliseconds." }
  },
  additionalProperties: false
};

function textList(value: unknown, label: string): string[] | string {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_CONTEXT_ITEMS) return `${label} must be a list of at most ${MAX_CONTEXT_ITEMS} strings.`;
  for (const item of value) {
    if (typeof item !== "string" || item.length === 0 || item.length > MAX_CONTEXT_ITEM_CHARS) return `Each of ${label} must be text of 1 to ${MAX_CONTEXT_ITEM_CHARS} characters.`;
  }
  return [...value] as string[];
}

/** The call's arguments, checked: own fields only. A string is a plain sentence for the model when they are not valid. */
function readAskInput(input: JsonObject): { readonly ref: string; readonly request: string; readonly context?: AskAgentContextInput; readonly wait: AskAgentWait } | string {
  const ref = ownField(input, "agent");
  const request = ownField(input, "request");
  const wait = ownField(input, "wait") ?? "answer";
  const context = ownField(input, "context");
  if (typeof ref !== "string" || ref.trim().length === 0 || ref.length > MAX_AGENT_REF_CHARS) return `agent must be an agent's id or name of 1 to ${MAX_AGENT_REF_CHARS} characters.`;
  if (typeof request !== "string" || request.trim().length === 0 || request.length > MAX_REQUEST_CHARS) return `request must be text of 1 to ${MAX_REQUEST_CHARS} characters.`;
  if (wait !== "answer" && wait !== "handle") return "wait must be answer or handle.";
  if (context !== undefined && (context === null || typeof context !== "object" || Array.isArray(context))) return "context must be an object with files and refs.";
  const files = context === undefined ? [] : textList(ownField(context, "files"), "context.files");
  const refs = context === undefined ? [] : textList(ownField(context, "refs"), "context.refs");
  if (typeof files === "string") return files;
  if (typeof refs === "string") return refs;
  const passed: AskAgentContextInput | undefined = files.length > 0 || refs.length > 0
    ? { ...(files.length > 0 ? { files } : {}), ...(refs.length > 0 ? { refs } : {}) }
    : undefined;
  return { ref: ref.trim(), request, wait, ...(passed !== undefined ? { context: passed } : {}) };
}

/** When an ask went out, and the id of the call that sent it (the model's tool call id), as its handle record keeps them. */
interface AskStart {
  readonly at: string;
  readonly callId: string | undefined;
}

/** The model's id for this tool call, when the runtime gave one. */
function callIdOf(context: ToolExecutionContext): string | undefined {
  const id = ownField(context, "toolCallId");
  return typeof id === "string" && id.length > 0 ? id : undefined;
}

/** The agent of an ask whose target did not resolve to one agent: a fixed marker, so the model's text is not run state. */
const UNKNOWN_PEER: AskAgentPeer = Object.freeze({ id: "unknown", name: "unknown agent" });

/** Text the model passed, as content in a message: cut at 200 characters. */
function quoted(text: string): string {
  return text.length > MAX_AGENT_REF_CHARS ? `${textStart(text, MAX_AGENT_REF_CHARS)}…` : text;
}

function peerOf(target: AskAgentTarget): AskAgentPeer {
  return { id: target.id, name: target.name };
}

/** The codes of an ask a limit held back: its status is `not_sent`, and its trace event `agent.ask.not_sent`. */
const NOT_SENT_CODES: ReadonlySet<AskAgentCode> = new Set<AskAgentCode>(["ask_run_limit", "ask_depth_limit", "ask_concurrency_limit"]);

/**
 * A refusal by `target`'s askPolicy with its {@link AskAgentResult.refusalSummary}: the contact is the target's
 * askPolicy contact, else `appContact` (the app's askAgents contact), else "the app owner".
 */
function refusedByTarget(askId: string, agent: AskAgentPeer, message: string, caller: AskAgentCaller, target: AskAgentTarget, appContact: string | undefined): AskAgentResult {
  const contact = askPolicyContact(target) ?? appContact ?? "the app owner";
  return { ...refusal(askId, agent, "ask_refused_by_target", message), refusalSummary: `Not sent · ${target.name}'s settings don't allow ${caller.agentName} to ask. Contact ${contact} to request access.` };
}

/** An ask that did not go out: `not_sent` for a limit's code, else `refused`. */
function refusal(askId: string, agent: AskAgentPeer, code: AskAgentCode, message: string): AskAgentResult {
  return { askId, status: NOT_SENT_CODES.has(code) ? "not_sent" : "refused", agent, code, message };
}

function resultJson(result: AskAgentResult | AskAgentHandle): JsonObject {
  return JSON.parse(JSON.stringify(result)) as JsonObject;
}

type AskTraceKind = "agent.ask.offered" | "agent.ask.started" | "agent.ask.finished" | "agent.ask.refused" | "agent.ask.not_sent" | "agent.ask.collect" | "agent.ask.collected";

async function record(trace: TraceSink | undefined, traceId: string, runId: string, kind: AskTraceKind, data: JsonObject): Promise<void> {
  if (trace === undefined) return;
  try {
    await trace.record(traceEvent(traceId, runId, kind, data));
  } catch {
    // tracing is best effort: a failing sink does not fail the ask
  }
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}

function isSpendBudgetError(error: unknown): boolean {
  return error instanceof OmegaSpendBudgetExceededError;
}

/** A linked signal: fires when the caller's signal fires or after `ms`. `clear` stops the timer once the run ended. */
function runSignal(parent: AbortSignal | undefined, ms: number): { readonly signal: AbortSignal; readonly clear: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`The asked agent ran past the ask's run limit of ${ms} ms.`)), ms);
  const onAbort = (): void => controller.abort(parent?.reason ?? new Error("The asking run stopped."));
  if (parent !== undefined) {
    if (parent.aborted) onAbort();
    else parent.addEventListener("abort", onAbort, { once: true });
  }
  return {
    signal: controller.signal,
    clear: () => {
      clearTimeout(timer);
      parent?.removeEventListener("abort", onAbort);
    }
  };
}

/** A limit as a person reads it: whole minutes when it is one, else seconds. */
function durationText(ms: number): string {
  return ms >= 60_000 && ms % 60_000 === 0 ? `${ms / 60_000} min` : `${secondsText(ms)} s`;
}

/** The message of an answer, with the count of asks sent for this request when one is known. */
function answeredMessage(name: string, sent: number | undefined, maxPerRun: number): string {
  return sent === undefined ? `${name} answered ${ANSWER_SOURCE}.` : `${name} answered ${ANSWER_SOURCE}.\nDetail: asks sent for this request: ${sent} of ${maxPerRun}.`;
}

/** The asked agent keeps working after the wait; its run is stopped at `maxRunMs` from the ask's start (see `runSignal` in `dispatch`). */
function timedOut(askId: string, agent: AskAgentPeer, limits: ResolvedLimits, callerName: string, sent: number, collectable: boolean, sharedStore: boolean): AskAgentResult {
  const lines = collectable
    ? [`${agent.name} was still working when ${callerName} stopped waiting, ${durationText(limits.timeoutMs)} after the ask. The ask stayed open for ${callerName} to collect.`]
    : [`${agent.name} was still working when ${callerName} stopped waiting, ${durationText(limits.timeoutMs)} after the ask. This run could not keep the ask for later collection.`];
  if (collectable && sharedStore) lines.push(`If ${callerName} replies before collecting it, ${agent.name} keeps working, and ${callerName} can collect the answer in a later request of this session.`);
  lines.push(`Detail: asks sent for this request: ${sent} of ${limits.maxPerRun}; settings askAgents.timeoutMs, askAgents.maxRunMs.`);
  return { askId, status: "timed_out", agent, code: "ask_timeout", message: lines.join("\n"), asks: { sent, limit: limits.maxPerRun }, ...(collectable ? { open: true as const } : {}) };
}

/** How many next steps wait for the model's copy of their result; past it, the oldest is dropped. */
const MAX_PENDING_NEXT_STEPS = 1_000;

/** The next step the model reads for an ask that was not sent, by code: what to tell the person, and who can act. */
function nextStepFor(code: AskAgentCode, target: AskAgentTarget, caller: AskAgentCaller, maxPerRun: number): string | undefined {
  if (code === "ask_refused_by_target") {
    return `${target.name}'s settings don't let ${caller.agentName} ask it. Tell the person what is missing and why: they can give you the information, or ask ${askPolicyContact(target) ?? `${target.name}'s owner`} to let ${caller.agentName} ask ${target.name}.`;
  }
  if (code === "ask_run_limit") {
    const asks = maxPerRun === 1 ? "ask" : "asks";
    return `${caller.agentName} has sent its ${maxPerRun} ${asks} for this request. Tell the person what is still open without mentioning asks or limits, and offer to look it up when they reply. A new request starts with ${maxPerRun} ${asks}.`;
  }
  return undefined;
}

/**
 * The model's copy of an ask result: an answer carries `source`, naming the agent it came from, and an ask that was
 * not sent carries `nextStep` when one was noted for its askId, and a refusal leaves out its `refusalSummary`. The result itself keeps its fields; callers, traces
 * and stores see it unchanged.
 */
function forModel(nextSteps: Map<string, string>): (output: JsonValue) => JsonValue {
  return (full) => {
    if (full === null || typeof full !== "object" || Array.isArray(full)) return full;
    // The refusal's one-line summary is for the person; the model reads its message and next step.
    const output = Object.hasOwn(full, "refusalSummary") ? (({ refusalSummary: _summary, ...rest }) => rest)(full as JsonObject) : full;
    const askId = ownField(output, "askId");
    const step = typeof askId === "string" ? nextSteps.get(askId) : undefined;
    const status = ownField(output, "status");
    if (step !== undefined && typeof askId === "string") {
      nextSteps.delete(askId);
      if (status === "refused" || status === "not_sent" || status === "timed_out") return { ...output, nextStep: step };
    }
    if (status !== "done") return output;
    const agent = ownField(output, "agent");
    const name = agent !== null && typeof agent === "object" && !Array.isArray(agent) ? ownField(agent, "name") : undefined;
    // The answer's `message` is for the person: the model reads the answer and where it came from.
    const { message: _message, ...rest } = output as JsonObject;
    return typeof name === "string" && name.length > 0 ? { ...rest, source: `${name}, ${ANSWER_SOURCE}` } : output;
  };
}

async function waitFor(settled: Promise<AskAgentResult>, ms: number, signal: AbortSignal | undefined): Promise<AskAgentResult | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    return await Promise.race([
      settled,
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), ms);
        if (signal !== undefined) {
          onAbort = () => resolve(undefined);
          if (signal.aborted) onAbort();
          else signal.addEventListener("abort", onAbort, { once: true });
        }
      })
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (onAbort !== undefined) signal?.removeEventListener("abort", onAbort);
  }
}

function describePeers(peers: readonly AskAgentTarget[] | undefined): string {
  if (peers === undefined || peers.length === 0) return "";
  const lines = peers.slice(0, 32).map((peer) => {
    const description = ownField(peer, "description");
    return typeof description === "string" && description.length > 0 ? `${peer.id} (${peer.name}): ${textStart(description, 300)}` : `${peer.id} (${peer.name})`;
  });
  return `\n\nAgents you can ask:\n${lines.join("\n")}`;
}

/** "A", "A and B", "A, B and C"; with more than 5 names, the first 4 and "and k more". */
function nameList(names: readonly string[]): string {
  const shown = names.length > 5 ? [...names.slice(0, 4), `${names.length - 4} more`] : [...names];
  return shown.length === 1 ? shown[0]! : `${shown.slice(0, -1).join(", ")} and ${shown[shown.length - 1]!}`;
}

/** What a person reads when an agent is offered the ask tools: whom it can ask, the limits, and whom it cannot ask. */
function offeredMessage(from: string, options: AskAgentToolOptions, limits: ResolvedLimits, made: number, collectable: boolean): string {
  const peers = options.peers ?? [];
  const who = peers.length === 0 ? "other agents" : nameList(peers.map((peer) => peer.name));
  const n = limits.maxPerRun;
  const lines = [`${from} can ask ${who} for help with this request. Each answers ${ANSWER_SOURCE}.`];
  const rule = made > 0 ? `${Math.max(0, n - made)} of ${n} ${n === 1 ? "ask" : "asks"} left for this request; an ask that is refused or not sent doesn't count.` : `Up to ${n} ${n === 1 ? "ask" : "asks"} per request; an ask that is refused or not sent doesn't count.`;
  const collect = collectable ? `a slower answer stays open for ${from} to collect, and ` : "";
  lines.push(`${rule} ${from} waits up to ${durationText(limits.timeoutMs)} for each answer; ${collect}each agent has up to ${durationText(limits.maxRunMs)} from the ask to answer.`);
  const unavailable = options.unavailable ?? [];
  if (unavailable.length > 0) {
    const sentences = unavailable.slice(0, 3).map((target) => {
      const policy = ownField(target, "askPolicy");
      const list = policy !== undefined && policy !== null && Array.isArray(ownField(policy, "from"));
      const contact = askPolicyContact(target);
      return `${list ? `${target.name} doesn't take ${from}'s asks: its settings don't list ${from}.` : `${target.name} doesn't take asks from other agents.`}${contact !== undefined ? ` ${contact} manages ${target.name}'s settings.` : ""}`;
    });
    lines.push(sentences.join(" ") + (unavailable.length > 3 ? ` ${unavailable.length - 3} more agents of this workspace don't take ${from}'s asks.` : ""));
  }
  return lines.join("\n");
}

/** The wait and the ask count an `ask_agent` tool runs with (askAgents.timeoutMs and askAgents.maxPerRun, resolved). */
export interface AskAgentToolLimits {
  readonly timeoutMs: number;
  readonly maxPerRun: number;
}

/** The `ask_agent` tool as {@link createAskAgentTools} builds it: its own `askLimits` say how long an ask waits and how many a run may send. */
export type AskAgentToolDefinition = ToolDefinition & { readonly askLimits: AskAgentToolLimits };

/** A tool's own `askLimits`, when it is an `ask_agent` tool that carries them; inherited ones do not count. */
export function askAgentToolLimitsOf(tool: object | undefined): AskAgentToolLimits | undefined {
  if (tool === undefined || tool === null || !Object.hasOwn(tool, "askLimits")) return undefined;
  const value = (tool as { askLimits?: unknown }).askLimits;
  if (typeof value !== "object" || value === null) return undefined;
  const { timeoutMs, maxPerRun } = value as { timeoutMs?: unknown; maxPerRun?: unknown };
  return typeof timeoutMs === "number" && typeof maxPerRun === "number" ? { timeoutMs, maxPerRun } : undefined;
}

/**
 * The `ask_agent` and `ask_agent_result` tools over `options.directory`, for one run (`options.frame`). An app made with
 * `createOmega` offers them to its registered agents itself; a host with its own directory adds them to its runs.
 */
export function createAskAgentTools(options: AskAgentToolOptions): ToolDefinition[] {
  const directory = options.directory;
  const frame = options.frame;
  const limits = resolveAskAgentLimits(options.limits);
  const handles = options.handles ?? new InMemoryAskAgentHandleStore();
  const waiting = waitingFor(handles);
  /** Records a running ask in the store, and its result once it ends. */
  const track = async (scope: AskAgentHandleScope | undefined, askId: string, agent: AskAgentPeer, settled: Promise<AskAgentResult>, asked: AskStart, request: string): Promise<void> => {
    if (scope === undefined) return;
    const now = new Date().toISOString();
    await handles.put({ askId, scope, agent, status: "running", question: textStart(request, MAX_TRACE_REQUEST_CHARS),
      createdAt: now, updatedAt: now, askedAt: asked.at, ...(asked.callId !== undefined ? { callId: asked.callId } : {}) });
    indexHandle(handles, scope, askId);
    waiting.set(askId, settled);
    void settled.then(async (result) => {
      try { await handles.update(askId, scope, { status: result.status, result }); } catch { /* the store keeps the ask running; a collect waits on it here */ }
    }).finally(() => waiting.delete(askId));
  };
  const trace = options.trace;
  const owner = ownField(options, "agentId");
  let offered = false; // the offered event is recorded once per tools instance, at its first ask_agent call
  // Next steps noted for refused asks, read once by the model's copy of the result (forModel).
  const nextSteps = new Map<string, string>();
  const withNextStep = (result: AskAgentResult, caller: AskAgentCaller, target: AskAgentTarget): AskAgentResult => {
    const step = result.code === undefined ? undefined : nextStepFor(result.code, target, caller, limits.maxPerRun);
    if (step !== undefined) {
      if (nextSteps.size >= MAX_PENDING_NEXT_STEPS) nextSteps.delete(nextSteps.keys().next().value!);
      nextSteps.set(result.askId, step);
    }
    return result;
  };
  const projectForModel = forModel(nextSteps);
  /** The refusal askAgentAdmission gave, a refusal by the target's askPolicy with its summary. */
  const refusalFor = (askId: string, agent: AskAgentPeer, refused: { readonly code: AskAgentCode; readonly message: string }, caller: AskAgentCaller, target: AskAgentTarget): AskAgentResult =>
    refused.code === "ask_refused_by_target" ? refusedByTarget(askId, agent, refused.message, caller, target, options.contact) : refusal(askId, agent, refused.code, refused.message);
  /** A refusal by the target's settings, or at the per-run limit, carries the count of asks sent, which it did not change. */
  const withCount = (result: AskAgentResult, made: number): AskAgentResult =>
    result.code === "ask_refused_by_target" || result.code === "ask_run_limit" ? { ...result, asks: { sent: made, limit: limits.maxPerRun } } : result;
  // Without a frame from the host, each run of these tools is the top of its own chain, with a count of its own.
  const roots = new Map<string, AskAgentRoot>();
  const frameFor = (agentId: AgentId, runId: string): AskAgentFrame => {
    if (frame !== undefined) return frame;
    let root = roots.get(runId);
    if (root === undefined) {
      if (roots.size >= MAX_HANDLES) for (const [key, held] of roots) if (held.live === 0) roots.delete(key);
      root = { live: 0 };
      roots.set(runId, root);
    }
    return { depth: 0, chain: [agentId], root };
  };

  const finish = async (caller: AskAgentCaller, result: AskAgentResult, toContact?: string): Promise<AskAgentResult> => {
    const code = ownField(result, "code");
    const usage = ownField(result, "usage");
    const answer = ownField(result, "answer");
    const held = result.status === "refused" || result.status === "not_sent";
    await record(trace, caller.traceId, caller.runId, result.status === "refused" ? "agent.ask.refused" : result.status === "not_sent" ? "agent.ask.not_sent" : "agent.ask.finished", {
      askId: result.askId, fromAgentId: caller.agentId, fromAgentName: caller.agentName, toAgentId: result.agent.id, toAgentName: result.agent.name,
      fromRunId: caller.runId, status: result.status,
      ...(code !== undefined ? { code } : {}),
      ...(result.status === "timed_out" ? { open: ownField(result, "open") === true } : {}),
      ...(held && typeof ownField(result, "message") === "string" ? { reason: ownField(result, "message")! } : {}), // an ask not sent says why
      ...(result.status === "done" && typeof answer === "string" ? { answer: textStart(answer, MAX_TRACE_REQUEST_CHARS) } : {}),
      ...(result.status === "refused" && code === "ask_refused_by_target" && toContact !== undefined ? { toContact } : {}),
      ...(ownField(result, "runId") !== undefined ? { toRunId: ownField(result, "runId")! } : {}),
      ...(ownField(result, "traceId") !== undefined ? { toTraceId: ownField(result, "traceId")! } : {}),
      ...(usage !== undefined ? { usage: JSON.parse(JSON.stringify(usage)) as JsonObject } : {})
    });
    return result;
  };

  /** Runs the asked agent; settles with the ask's result, never rejects (an approval suspension excepted). */
  const dispatch = async (caller: AskAgentCaller, askId: string, target: AskAgentTarget, request: string,
    context: AskAgentContextInput | undefined, parentSignal: AbortSignal | undefined, resume: JsonObject | undefined, sent: number | undefined, callId: string | undefined): Promise<AskAgentResult> => {
    const agent = peerOf(target);
    const linked = runSignal(parentSignal, limits.maxRunMs);
    const root = frameFor(caller.agentId, caller.runId).root;
    root.live += 1;
    try {
      const outcome = await directory.run(target, {
        askId, caller, request, signal: linked.signal,
        ...(callId === undefined ? {} : { callId }),
        ...(context !== undefined ? { context } : {}),
        ...(resume !== undefined ? { resume } : {})
      });
      const answer = ownField(outcome, "answer");
      const artifacts = ownField(outcome, "artifacts");
      const runId = ownField(outcome, "runId");
      const traceId = ownField(outcome, "traceId");
      const usage = ownField(outcome, "usage");
      const failed = ownField(outcome, "status") !== "done";
      const code = ownField(outcome, "code");
      const message = ownField(outcome, "message");
      // Counted when the answer came: another ask of this request may have gone out while this one ran.
      const count = sent === undefined ? undefined : Math.max(sent, askRunMade(caller.runId));
      return {
        askId, status: failed ? "failed" : "done", agent,
        ...(!failed && typeof answer === "string" ? { answer } : {}),
        ...(!failed ? { message: answeredMessage(agent.name, count, limits.maxPerRun) } : {}),
        ...(Array.isArray(artifacts) && artifacts.length > 0 ? { artifacts } : {}),
        ...(typeof runId === "string" ? { runId } : {}),
        ...(typeof traceId === "string" ? { traceId } : {}),
        ...(usage !== undefined ? { usage } : {}),
        ...(!failed && count !== undefined ? { asks: { sent: count, limit: limits.maxPerRun } } : {}),
        ...(failed ? { code: code ?? "ask_target_failed", message: typeof message === "string" ? message : `${agent.name} could not answer.` } : {})
      };
    } catch (error) {
      if (error instanceof AskAgentApprovalPending) throw error;
      if (linked.signal.aborted && parentSignal?.aborted === true) {
        return { askId, status: "failed", agent, code: "ask_cancelled", message: `The ask to ${agent.name} stopped because the asking run stopped.` };
      }
      if (linked.signal.aborted) {
        return { askId, status: "timed_out", agent, code: "ask_timeout", message: `${agent.name} ran past the ask's run limit of ${limits.maxRunMs} ms and was stopped.` };
      }
      if (isSpendBudgetError(error)) {
        return { askId, status: "failed", agent, code: "ask_budget_exceeded", message: `${agent.name} stopped: its work would go past this run's spend budget. Ask a smaller question, or raise the budget.` };
      }
      return { askId, status: "failed", agent, code: "ask_target_failed", message: `${agent.name} could not answer (${errorName(error)}). Try again, or ask another agent.` };
    } finally {
      root.live -= 1;
      linked.clear();
    }
  };

  const suspend = (askId: string, target: AskAgentTarget, pending: AskAgentApprovalPending, sent?: number): never => {
    const state: JsonObject = { protocol: OMEGA_ASK_AGENT_SUSPENSION_PROTOCOL, askId, targetId: target.id, run: pending.state, ...(sent !== undefined ? { sent } : {}) };
    if (Buffer.byteLength(JSON.stringify(state), "utf8") > MAX_SUSPENSION_STATE_BYTES) {
      throw new Error(`${target.name} stopped at an approval, and its saved state is larger than ${MAX_SUSPENSION_STATE_BYTES} bytes, so this ask cannot wait for it.`);
    }
    throw new ToolSuspension(JSON.parse(JSON.stringify(state)) as JsonObject, pending.reason);
  };

  const askTool: ToolDefinition = suspendableTool({
    name: ASK_AGENT_TOOL_NAME,
    description: "Ask another agent of your workspace for something and get its answer. The agent answers from its own memory, tools and computer, in a run of its own." +
      " When you reply to the person, name the agent each answer came from. For each ask that got no answer, say what is missing, why, and what the person can do, as its next step says. Don't call the task done while a check it needs is open." +
      ` You can send up to ${limits.maxPerRun} asks per request; an ask that is refused or not sent doesn't count.` + describePeers(options.peers),
    inputSchema: askAgentInputSchema,
    annotations: { readOnly: false, destructive: false, idempotent: false, openWorld: false, risk: "low" },
    projectResultForModel: projectForModel,
    async execute(input: JsonObject, context: ToolExecutionContext): Promise<JsonValue> {
      const callerFrame = frameFor(context.agent.id, context.runId);
      const caller = askAgentCaller(context, callerFrame);
      if (owner !== undefined && owner !== caller.agentId) {
        return resultJson(refusal(`ask_${randomUUID()}`, { id: "", name: "" }, "ask_invalid_request", `These ask tools belong to ${owner}; ${caller.agentId} cannot use them.`));
      }
      if (!offered) {
        offered = true;
        const made = askRunMade(caller.runId);
        const unavailable = (options.unavailable ?? []).map((target) => {
          const contact = askPolicyContact(target);
          return { id: target.id, name: target.name, ...(contact !== undefined ? { contact } : {}) };
        });
        await record(trace, caller.traceId, caller.runId, "agent.ask.offered", {
          fromAgentId: caller.agentId, fromAgentName: caller.agentName, fromRunId: caller.runId,
          peers: (options.peers ?? []).map((peer) => ({ id: peer.id, name: peer.name })), unavailable,
          maxPerRun: limits.maxPerRun, made, timeoutMs: limits.timeoutMs, maxRunMs: limits.maxRunMs,
          ...(options.contact !== undefined ? { contact: options.contact } : {}),
          message: offeredMessage(caller.agentName, options, limits, made, handleScope(caller) !== undefined)
        });
      }
      const suspended = ownField(context, "suspended");
      if (suspended !== undefined && ownField(suspended, "protocol") === OMEGA_ASK_AGENT_SUSPENSION_PROTOCOL) {
        // The caller's run resumed at this ask: the asked agent is resolved and admitted again, then continues its run.
        const askId = ownField(suspended, "askId");
        const targetId = ownField(suspended, "targetId");
        const resume = ownField(suspended, "run");
        if (typeof askId !== "string" || typeof targetId !== "string" || resume === null || typeof resume !== "object" || Array.isArray(resume)) {
          throw new Error("The saved state of this ask is not valid, so the ask cannot continue.");
        }
        const peer: AskAgentPeer = { id: targetId, name: targetId };
        const found = (await directory.resolve(targetId, caller)).filter((candidate) => candidate.id === targetId && !outsideTenancy(caller, candidate));
        if (found.length !== 1) return resultJson(await finish(caller, refusal(askId, peer, "ask_unknown_agent", `${targetId} is not an agent of this workspace any more, so the ask cannot continue.`)));
        const target = found[0]!;
        const madeBefore = askRunMade(caller.runId);
        const refused = askAgentAdmission(caller, target, { made: madeBefore, maxPerRun: limits.maxPerRun });
        if (refused !== undefined) return resultJson(await finish(caller, withNextStep(withCount(refusalFor(askId, peerOf(target), refused, caller, target), madeBefore), caller, target), askPolicyContact(target)));
        if (caller.depth + 1 > limits.maxDepth) return resultJson(await finish(caller, refusal(askId, peerOf(target), "ask_depth_limit", `Ask not continued: it would be past the depth limit of ${limits.maxDepth}.`)));
        const savedSent = ownField(suspended, "sent");
        const resumedSent = typeof savedSent === "number" ? savedSent : undefined;
        try {
          return resultJson(await finish(caller, await dispatch(caller, askId, target, "", undefined, ownField(context, "signal"), resume, resumedSent, callIdOf(context))));
        } catch (error) {
          if (!(error instanceof AskAgentApprovalPending)) throw error;
          if (journaled(context)) return suspend(askId, target, error, resumedSent);
          return resultJson(await finish(caller, needsApproval(askId, peerOf(target))));
        }
      }
      const askId = `ask_${randomUUID()}`;
      const read = readAskInput(input);
      if (typeof read === "string") {
        const named = ownField(input, "agent");
        const said = typeof named === "string" && named.trim().length > 0 ? ` The call named the agent "${quoted(named)}".` : "";
        return resultJson(await finish(caller, refusal(askId, UNKNOWN_PEER, "ask_invalid_request", `${read}${said}`)));
      }
      await record(trace, caller.traceId, caller.runId, "agent.ask.started", {
        askId, fromAgentId: caller.agentId, fromAgentName: caller.agentName, toAgent: read.ref, fromRunId: caller.runId, depth: caller.depth + 1, wait: read.wait,
        request: textStart(read.request, MAX_TRACE_REQUEST_CHARS)
      });
      // An agent outside the caller's org or workspace is left out here, so it looks exactly like one that does not exist.
      const targets = (await directory.resolve(read.ref, caller)).filter((candidate) => !outsideTenancy(caller, candidate));
      if (targets.length === 0) {
        return resultJson(await finish(caller, refusal(askId, UNKNOWN_PEER, "ask_unknown_agent",
          `No agent of this workspace is called ${read.ref}.${describePeers(options.peers)}`)));
      }
      if (targets.length > 1) {
        return resultJson(await finish(caller, refusal(askId, UNKNOWN_PEER, "ask_ambiguous_agent",
          `More than one agent is called ${read.ref}: ${targets.map((target) => target.id).join(", ")}. Ask by id.`)));
      }
      const target = targets[0]!;
      const agent = peerOf(target);
      const madeSoFar = askRunMade(caller.runId); // kept across an approval wait and its resume (ask-agent-count.ts)
      const refused = askAgentAdmission(caller, target, { made: madeSoFar, maxPerRun: limits.maxPerRun });
      if (refused !== undefined) return resultJson(await finish(caller, withNextStep(withCount(refusalFor(askId, agent, refused, caller, target), madeSoFar), caller, target), askPolicyContact(target)));
      if (caller.depth + 1 > limits.maxDepth) {
        return resultJson(await finish(caller, refusal(askId, agent, "ask_depth_limit",
          `This chain of asks is as deep as it may go (${[...caller.chain, target.id].join(" -> ")}), so ${caller.agentName} answers with what it has. The app owner can raise the limit.\nDetail: ask_depth_limit; askAgents.maxDepth is ${limits.maxDepth}.`)));
      }
      const made = madeSoFar;
      if (made >= limits.maxPerRun) {
        const n = limits.maxPerRun;
        const sentText = n === 1 ? "its only ask" : n === 2 ? "both of its 2 asks" : `all ${n} of its asks`;
        const lines = [`Not sent: ${caller.agentName} had already sent ${sentText} for this request, so ${agent.name} didn't see the question. To try again, send the unsent question as a new message after this turn finishes. A new request starts with ${n} ${n === 1 ? "ask" : "asks"}.`];
        if (options.contact !== undefined) lines.push(`${options.contact} manages this app's ask settings and can raise the limit.`);
        lines.push(`Detail: ask_run_limit; asks sent for this request: ${made} of ${n}; the setting is askAgents.maxPerRun.`);
        return resultJson(await finish(caller, withNextStep(withCount(refusal(askId, agent, "ask_run_limit", lines.join("\n")), made), caller, target)));
      }
      if (callerFrame.root.live >= limits.maxConcurrent) {
        return resultJson(await finish(caller, refusal(askId, agent, "ask_concurrency_limit",
          `${caller.agentName} already has ${callerFrame.root.live} asks running, the most at once, so this one is not sent. Collect an answer with ask_agent_result, then ask again.\nDetail: ask_concurrency_limit; askAgents.maxConcurrent is ${limits.maxConcurrent}.`)));
      }
      const scope = read.wait === "handle" ? handleScope(caller) : undefined;
      if (read.wait === "handle" && scope === undefined) {
        return resultJson(await finish(caller, refusal(askId, agent, "ask_invalid_request",
          "This run cannot keep an ask handle, so the ask was not sent. Use wait: answer to ask without a handle.")));
      }
      if (scope !== undefined && !hasHandleCapacity(handles)) {
        return resultJson(await finish(caller, refusal(askId, agent, "ask_concurrency_limit",
          `The ask handle store is at capacity, so this handle ask was not sent. Collect finished answers with ask_agent_result, then ask again.\nDetail: ask_concurrency_limit; handle store capacity reached.`) ));
      }
      const sent = noteAskRunMade(caller.runId);
      const asked: AskStart = { at: new Date().toISOString(), callId: callIdOf(context) };
      const signal = ownField(context, "signal");
      const settled = dispatch(caller, askId, target, read.request, read.context, signal, undefined, sent, asked.callId);
      if (scope !== undefined) {
        const tracked = settled.then((result) => finish(caller, result), (error: unknown) => finish(caller, {
          askId, status: "failed", agent, code: "ask_target_failed",
          message: error instanceof AskAgentApprovalPending
            ? `${agent.name} stopped at an approval. Ask again with wait: answer so this run can wait for the approval.`
            : `${agent.name} failed while answering (${errorName(error)}).`
        }));
        await track(scope, askId, agent, tracked, asked, read.request);
        const handle: AskAgentHandle = { askId, status: "running", agent, asks: { sent: Math.max(sent, askRunMade(caller.runId)), limit: limits.maxPerRun } };
        return resultJson(handle);
      }
      const held: { pending?: AskAgentApprovalPending } = {};
      const guarded = settled.catch((error: unknown): AskAgentResult => {
        if (error instanceof AskAgentApprovalPending) { held.pending = error; return { askId, status: "failed", agent, code: "ask_target_failed", message: error.message }; }
        throw error;
      });
      const answered = await waitFor(guarded, limits.timeoutMs, signal);
      if (answered === undefined && signal?.aborted === true) {
        return resultJson(await finish(caller, { askId, status: "failed", agent, code: "ask_cancelled", message: `The ask to ${agent.name} stopped because the asking run stopped.` }));
      }
      const pending = held.pending;
      if (pending !== undefined) {
        if (journaled(context)) return suspend(askId, target, pending, sent);
        return resultJson(await finish(caller, needsApproval(askId, agent)));
      }
      if (answered === undefined) {
        const timeoutScope = handleScope(caller);
        await track(timeoutScope, askId, agent, guarded.then((result) => finish(caller, result)), asked, read.request);
        // Counted when the wait ended: an ask sent alongside this one counts too.
        const pendingResult = timedOut(askId, agent, limits, caller.agentName, Math.max(sent, askRunMade(caller.runId)), timeoutScope !== undefined, options.handles !== undefined);
        if (nextSteps.size >= MAX_PENDING_NEXT_STEPS) nextSteps.delete(nextSteps.keys().next().value!);
        nextSteps.set(askId, timeoutScope === undefined
          ? "Tell the person what you could not check. Send a new ask with ask_agent to try again."
          : `Carry on with other work; before you reply, collect the answer with ask_agent_result and askId ${askId}. If it ends without an answer, tell the person what you could not check.`);
        return resultJson(await finish(caller, pendingResult));
      }
      return resultJson(await finish(caller, answered));
    }
  });

  const recordCollect = (from: AskAgentCaller, id: string, to: AskAgentPeer, how: unknown): Promise<void> => record(trace, from.traceId, from.runId, "agent.ask.collect", {
    askId: id, fromAgentId: from.agentId, fromAgentName: from.agentName, fromRunId: from.runId, toAgentId: to.id, toAgentName: to.name, wait: typeof how === "string" ? how : "answer"
  });

  /**
   * The collecting call returned how the ask ended: `agent.ask.collected` on the ask, with the collecting call's id
   * (`callId`), the asking call's id (`askCallId`) and the milliseconds from the ask's start (`afterMs`; from when the
   * store took the ask, for a record that keeps no start).
   */
  const recordCollected = (from: AskAgentCaller, held: AskAgentHandleRecord, result: AskAgentResult, context: ToolExecutionContext): Promise<void> => {
    const callId = callIdOf(context);
    const askCallId = ownField(held, "callId");
    const start = askStartTime(held);
    return record(trace, from.traceId, from.runId, "agent.ask.collected", {
      askId: held.askId, fromAgentId: from.agentId, fromAgentName: from.agentName, fromRunId: from.runId, toAgentId: held.agent.id, toAgentName: held.agent.name,
      status: result.status, ...(callId !== undefined ? { callId } : {}), ...(typeof askCallId === "string" ? { askCallId } : {}),
      ...(Number.isFinite(start) ? { afterMs: Math.max(0, Date.now() - start) } : {})
    });
  };

  /** An answer as the collecting request reads it: the count of asks that request sent so far, in `asks` and the message. */
  const countedFor = (caller: AskAgentCaller, result: AskAgentResult): AskAgentResult => {
    if (ownField(result, "status") !== "done" || ownField(result, "asks") === undefined) return result;
    const sent = askRunMade(caller.runId);
    return { ...result, asks: { sent, limit: limits.maxPerRun }, message: answeredMessage(result.agent.name, sent, limits.maxPerRun) };
  };

  const noOpenAsk = (agent: AskAgentPeer | undefined, open: readonly AskAgentHandleRecord[]): AskAgentResult => {
    const message = agent === undefined ? "There are no open asks in this thread to collect. Ask again with ask_agent." :
      `No open ask to ${agent.name} in this thread to collect. Ask again with ask_agent and agent ${JSON.stringify(agent.id)}.` +
        (open.length === 0 ? "" : `\n${describeOpenHandles(open, "Other open asks in this thread:")}\n${COLLECT_BY_ID}`);
    return refusal("", agent ?? UNKNOWN_PEER, "ask_unknown_handle", message);
  };

  const findCollection = async (input: JsonObject, caller: AskAgentCaller, scope: AskAgentHandleScope | undefined):
    Promise<{ held: AskAgentHandleRecord; implicit: boolean } | { refused: AskAgentResult }> => {
    const id = ownField(input, "askId");
    if (id !== undefined) {
      const held = typeof id === "string" && scope !== undefined ? await readHandle(handles, id, scope) : undefined;
      if (held !== undefined) return { held, implicit: false };
      const open = openHandles(handles, scope === undefined ? [] : await scopedHandles(handles, scope));
      const next = open.length > 0 ? COLLECT_BY_ID : "Ask again with ask_agent.";
      return { refused: refusal(typeof id === "string" ? id.slice(0, MAX_AGENT_REF_CHARS) : "", UNKNOWN_PEER, "ask_unknown_handle",
        `No open ask with that askId in this thread to collect.\n${describeOpenHandles(open)}\n${next}`) };
    }

    let agent: AskAgentPeer | undefined;
    const ref = ownField(input, "agent");
    if (ref !== undefined) {
      if (typeof ref !== "string" || ref.trim().length === 0 || ref.length > MAX_AGENT_REF_CHARS) {
        return { refused: refusal("", UNKNOWN_PEER, "ask_invalid_request", `agent must be an agent's id or name of 1 to ${MAX_AGENT_REF_CHARS} characters.`) };
      }
      const name = ref.trim();
      const candidates = (await directory.resolve(name, caller)).filter((candidate) => !outsideTenancy(caller, candidate));
      const byId = candidates.filter((candidate) => candidate.id === name);
      const targets = byId.length > 0 ? byId : candidates;
      if (targets.length === 0) {
        return { refused: refusal("", UNKNOWN_PEER, "ask_unknown_agent", `No agent of this workspace is called ${name}.${describePeers(options.peers)}`) };
      }
      if (targets.length > 1) {
        return { refused: refusal("", UNKNOWN_PEER, "ask_ambiguous_agent",
          `More than one agent is called ${name}: ${targets.map((target) => target.id).join(", ")}. Call ask_agent_result again with the agent id.`) };
      }
      agent = peerOf(targets[0]!);
    }

    const open = openHandles(handles, scope === undefined ? [] : await scopedHandles(handles, scope));
    const agentId = agent?.id;
    const matches = agentId === undefined ? open : open.filter((held) => held.agent.id === agentId);
    const first = matches[0];
    if (first === undefined) return { refused: noOpenAsk(agent, open) };
    if (matches.length === 1) {
      // Filter and record an ended selection in the same turn, before another implicit call can pick it.
      if (ownField(first, "result") !== undefined) noteCollected(handles, first.askId);
      return { held: first, implicit: true };
    }
    const peer = agent ?? (matches.every((held) => held.agent.id === first.agent.id) ? first.agent : undefined);
    return { refused: refusal("", peer ?? UNKNOWN_PEER, "ask_ambiguous_handle",
      `Several asks${peer === undefined ? "" : ` to ${peer.name}`} are open in this thread.\n${describeOpenHandles(matches)}\n${COLLECT_BY_ID}`) };
  };

  const resultTool: ToolDefinition = {
    name: ASK_AGENT_RESULT_TOOL_NAME,
    description: "Collect the answer of an ask that is still working: one that ask_agent returned as a handle, or as timed_out while the asked agent goes on working. Collect it before you reply.",
    inputSchema: askAgentResultInputSchema,
    annotations: { readOnly: true, destructive: false, idempotent: false, openWorld: false, risk: "low" },
    projectResultForModel: projectForModel,
    async execute(input: JsonObject, context: ToolExecutionContext): Promise<JsonValue> {
      const caller = askAgentCaller(context, frameFor(context.agent.id, context.runId));
      const wait = ownField(input, "wait") ?? "answer";
      const requested = ownField(input, "timeoutMs");
      const scope = handleScope(caller);
      const selection = await findCollection(input, caller, scope);
      if ("refused" in selection) return resultJson(selection.refused);
      const { held: record, implicit } = selection;
      const { askId } = record;
      await recordCollect(caller, askId, record.agent, wait);
      const ended = ownField(record, "result");
      if (ended !== undefined) {
        if (!implicit) noteCollected(handles, askId);
        await recordCollected(caller, record, ended, context);
        return resultJson(countedFor(caller, ended));
      }
      const running: AskAgentHandle = { askId, status: "running", agent: record.agent };
      if (wait === "status") return resultJson(running);
      const ms = typeof requested === "number" && Number.isFinite(requested) && requested > 0 ? Math.min(requested, ASK_AGENT_MAX_TIMEOUT_MS) : limits.timeoutMs;
      const signal = ownField(context, "signal");
      const inProcess = waiting.get(askId);
      const answered = inProcess !== undefined ? await waitFor(inProcess, ms, signal) : await pollStore(handles, askId, record.scope, ms, signal);
      if (answered === undefined) return resultJson(running);
      // Several callers can poll a running ask; only the first implicit collector receives its terminal result.
      if (!noteCollected(handles, askId) && implicit) return resultJson(refusal(askId, record.agent, "ask_unknown_handle",
        `Another call collected this ask. To retrieve the result again, call ask_agent_result with askId ${JSON.stringify(askId)}.`));
      await recordCollected(caller, record, answered, context);
      return resultJson(countedFor(caller, answered));
    }
  };

  // Enumerable, so a copy of the tool (a shared pair, a scoped one) keeps the limits it runs with.
  Object.defineProperty(askTool, "askLimits", {
    value: Object.freeze({ timeoutMs: limits.timeoutMs, maxPerRun: limits.maxPerRun }), enumerable: true, writable: false, configurable: false
  });
  return [askTool, resultTool];
}
import { textStart } from "./society-text-cut.js";
