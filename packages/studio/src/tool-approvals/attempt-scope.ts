// The tool approval bridge's runtime side: one concern. A project hands Studio's `approveTool` to its app (an entry
// module's `app` export may be a function of Studio's runtime hooks; see project/kinds/workflow.ts). The runtime
// calls it for each tool call that needs approval (a destructive tool, or one whose approval policy asks). It
// finds the Studio attempt the call belongs to (the attempt runs inside `runInStudioAttempt`, and the scope
// follows the run's async work), names the step the model called it from, and asks a person through the
// attempt's channel: in a worker that is an IPC call to `omega dev`, in process the server's registry directly.
// Nothing is durable here: if the process running the attempt goes away while a call waits, the run is
// interrupted and Continue runs the step again, which asks again. A call that was approved keeps who approved it
// and why in its own record (`approval` on its `studio.tool.started`, calls/step-hooks.ts), a test's run included.

import { AsyncLocalStorage } from "node:async_hooks";
import { createId, type JsonObject, type ToolApprovalDecision, type ToolApprovalHandler, type ToolCall } from "@omega/core";
import { studioToolTag, type StudioToolCallApproval, type StudioToolTag } from "@omega/studio-protocol";

/** One tool call that waits for a person, as it crosses to whoever answers it. Only JSON. */
export interface StudioToolAsk {
  /** The runtime's approval request id. */
  readonly approvalId: string;
  readonly toolName: string;
  readonly callId: string;
  readonly arguments: JsonObject;
  /** Why the call needs approval (the tool's policy, risk or `destructive` flag). */
  readonly reason: string;
  readonly risk: string | null;
  readonly tag: StudioToolTag | null;
  readonly inputSchema: JsonObject | null;
  /** The step whose model made the call, when Studio saw it planned. */
  readonly nodeId: string | null;
  /** the tool's approval `allowedDecisions` as Core reads it; absent when it lists none. */
  readonly allowedDecisions?: readonly ToolApprovalDecisionKind[];
  /** A remote MCP call takes a decision on its original arguments. */
  readonly remoteMcp?: true;
}

/** A person's answer: approve (maybe with edited arguments) or reject, with a reason, or decline with an instruction. */
export interface StudioToolAnswer {
  readonly approved: boolean;
  readonly reason?: string;
  /** The arguments to run the call with instead of the model's. */
  readonly arguments?: JsonObject;
  readonly reviewerId?: string;
  /** A respond decision (or reject with response): the call does not run and the model reads this instruction as the call's result. */
  readonly response?: string;
}

/** How an attempt reaches the person who decides. */
export interface StudioAttemptCalls {
  askTool(ask: StudioToolAsk): Promise<StudioToolAnswer>;
  /**
   * Throws when this attempt no longer owns its run (its lease ended or another attempt took the row). Called before a
   * planned batch of tool calls and before each call is dispatched; set only for an attempt under revision ownership, in process.
   */
  fence?(): void | Promise<void>;
}

/** What Studio gives a project's app factory: spread it into `createOmega` options. */
export interface StudioRuntimeHooks {
  readonly approveTool: ToolApprovalHandler;
}

interface AttemptScope {
  readonly calls: StudioAttemptCalls;
  /** Tool call ids to the step that planned them (an agent step's model). */
  readonly nodeOfCall: Map<string, string>;
  /** Tool call ids to who approved them, until the call's record takes it. */
  readonly approvals: Map<string, StudioToolCallApproval>;
  /** The approved tool calls whose arguments the person changed (`editKey`), until the call's record takes it. */
  readonly edited: Set<string>;
  readonly toolSchema: (name: string) => JsonObject | undefined;
}

const scopes = new AsyncLocalStorage<AttemptScope>();

/** Runs one attempt with its channel; `toolSchema` names a tool's argument schema for the typed form. */
export function runInStudioAttempt<T>(calls: StudioAttemptCalls, toolSchema: (name: string) => JsonObject | undefined, run: () => T): T {
  return scopes.run({ calls, nodeOfCall: new Map(), approvals: new Map(), edited: new Set(), toolSchema }, run);
}

/**
 * One call of one runtime run. The call id alone is not enough: some providers number the calls of each turn from 0,
 * so a sub-agent's call, or a later one, can have the id of a changed call that never started. Lengths keep keys apart.
 */
const editKey = (runId: string, callId: string, toolName: string): string => `${runId.length}:${runId}:${callId.length}:${callId}:${toolName}`;

/** Records which step planned a tool call (called from the attempt's agent step hooks). A new call was not changed yet. */
export function noteToolCallStep(call: ToolCall, nodeId: string, runId: string | undefined): void {
  const scope = scopes.getStore();
  scope?.nodeOfCall.set(call.id, nodeId);
  if (runId !== undefined) scope?.edited.delete(editKey(runId, call.id, call.name));
}

/** Who approved this call of the attempt and why, once (the call's record keeps it); undefined when it did not ask. */
export function takeToolCallApproval(callId: string): StudioToolCallApproval | undefined {
  const approvals = scopes.getStore()?.approvals;
  const approval = approvals?.get(callId);
  approvals?.delete(callId);
  return approval;
}

/** Whether the person who approved this call of the run changed its arguments, once (the call's record keeps it). */
export function takeToolCallEdit(runId: string | undefined, call: ToolCall): boolean {
  return runId !== undefined && scopes.getStore()?.edited.delete(editKey(runId, call.id, call.name)) === true;
}

/**
 * The runtime's `approveTool` under Studio: outside a Studio attempt it refuses (nobody is there to ask); inside
 * one it asks the attempt's person and returns their decision. The runtime checks edited arguments against the
 * tool's schema again and tells the model what ran.
 */
export const studioApproveTool: ToolApprovalHandler = async (request, context) => {
  const scope = scopes.getStore();
  if (scope === undefined) return { approved: false, reason: "No Omega Studio run is waiting on this call, so nobody can approve it." };
  const ask: StudioToolAsk = {
    approvalId: request.id || createId("approval"),
    toolName: request.toolName,
    callId: request.callId,
    arguments: request.arguments,
    reason: request.reason,
    // The request's own fields only (no-proto-reads): an inherited risk or annotations is not this call's.
    risk: Object.hasOwn(request, "risk") ? request.risk ?? null : null,
    tag: studioToolTag(Object.hasOwn(request, "annotations") ? request.annotations : undefined),
    inputSchema: scope.toolSchema(request.toolName) ?? null,
    nodeId: scope.nodeOfCall.get(request.callId) ?? null, ...toolAllowedDecisions(request),
    ...(Object.hasOwn(request, "remoteMcp") && request.remoteMcp === true ? { remoteMcp: true } : {})
  };
  const answer = await scope.calls.askTool(ask);
  const reason = Object.hasOwn(answer, "reason") ? answer.reason : undefined;
  const reviewerId = Object.hasOwn(answer, "reviewerId") ? answer.reviewerId : undefined;
  // Only there when the person changed the arguments they were asked about (registry.ts `editedArguments`).
  const edits = Object.hasOwn(answer, "arguments") ? answer.arguments : undefined;
  if (answer.approved && reviewerId !== undefined && reviewerId !== "") {
    scope.approvals.set(request.callId, { reviewerId, reason: reason ?? null });
    // A project's own wrapper can leave the context out: the reply then shows what the model asked for.
    const runId = ownField(context ?? {}, "runId");
    if (typeof runId === "string") {
      const key = editKey(runId, request.callId, request.toolName);
      if (edits === undefined) scope.edited.delete(key); // an earlier call with this id
      else scope.edited.add(key);
    }
  }
  const decision: ToolApprovalDecision = {
    approved: answer.approved,
    ...(reason === undefined ? {} : { reason }),
    ...(reviewerId === undefined ? {} : { reviewerId }),
    ...(edits === undefined ? {} : { arguments: edits }),
    ...(!answer.approved && Object.hasOwn(answer, "response") && typeof answer.response === "string" ? { response: answer.response } : {})
  };
  return decision;
};

/** Studio's runtime hooks, for an app factory: `app: (studio) => createOmega({ ..., ...studio })`. */
export function studioRuntimeHooks(): StudioRuntimeHooks {
  return { approveTool: studioApproveTool };
}

// The runtime request envelope uses own fields; the tool's annotations and approval policy use declared fields,
// as in Core. The normalized list crosses worker IPC as JSON, so the registry reads the ask's own fields only.
function toolAllowedDecisions(request: Parameters<ToolApprovalHandler>[0]): Pick<StudioToolAsk, "allowedDecisions"> {
  const annotations = Object.hasOwn(request, "annotations") ? request.annotations : undefined;
  const policy = declaredToolPolicyField(annotations, "approval");
  const allowedDecisions = allowedDecisionKinds(declaredToolPolicyField(policy, "allowedDecisions"));
  return allowedDecisions === undefined ? {} : { allowedDecisions };
}

// Match Core's internal restrictingField: a Proxy can declare a descriptor, but a trap-only answer is refused.
function declaredToolPolicyField(value: unknown, key: string): unknown {
  if (value == null) return undefined;
  if (typeof value !== "object" && typeof value !== "function") return ownField(value, key);
  let proxied = false;
  let end = Object.prototype;
  const refuse = () => { throw new TypeError(`The tool policy must declare ${key} through a property descriptor, not only a Proxy trap.`); };
  for (let holder: object | null = value; holder !== null; holder = Object.getPrototypeOf(holder) as object | null) {
    const proxy = utilTypes.isProxy(holder);
    if (proxy) {
      if (["getOwnPropertyDescriptor", "getPrototypeOf", "ownKeys"].some((trap) => Object.hasOwn(Object.prototype, trap))) refuse();
      proxied = true;
    }
    if (holder === Object.prototype || ((!proxy || holder !== value) && Object.hasOwn(holder, "isPrototypeOf")
      && Object.hasOwn(holder, "propertyIsEnumerable") && Object.hasOwn(holder, "__lookupGetter__") && Object.getPrototypeOf(holder) === null)) {
      end = holder;
      break;
    }
    const descriptor = Object.getOwnPropertyDescriptor(holder, key);
    if (descriptor === undefined) continue;
    if (Object.hasOwn(descriptor, "value")) return descriptor.value;
    const get = Object.hasOwn(descriptor, "get") ? descriptor.get : undefined;
    return get === undefined ? undefined : Reflect.apply(get, value, []);
  }
  if (!proxied) return undefined;
  const inherited = Object.getOwnPropertyDescriptor(end, key);
  if ((inherited !== undefined && !Object.hasOwn(inherited, "value")) || Object.hasOwn(Object.prototype, "get")) refuse();
  if (Reflect.get(value, key) !== undefined) refuse();
  return undefined;
}

import type { ToolApprovalDecisionKind } from "@omega/core";
import { types as utilTypes } from "node:util";
import { allowedDecisionKinds } from "../interrupts/approval-rules.js";
import { ownField } from "../own-fields.js";
