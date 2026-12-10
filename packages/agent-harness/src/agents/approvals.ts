import { isDeepStrictEqual } from "node:util";
import type { JsonObject, JsonValue, OmegaPreActionAuthorizer, RuntimeContext, ToolApprovalHandler, ToolApprovalRequest } from "@omega/core";
import { WORKSPACE_READ_TOOLS, WORKSPACE_WRITE_TOOLS } from "./tools.js";
import type { OmegaAgentApprovalHandler, OmegaAgentEvent } from "./types.js";
import type { AskAnswers } from "./ask.js";

/**
 * The run's fixed capability classes. `reads` run without a grant; `writes` need an exact one-shot grant;
 * `delegation` (the delegate tool) carries no effect of its own: every effect inside it is approved per call.
 * Anything else is refused, whatever its annotations say.
 */
export interface ToolClasses {
  readonly reads: ReadonlySet<string>;
  readonly writes: ReadonlySet<string>;
  readonly delegation?: ReadonlySet<string>;
  /** Tools that ask a person (also in `writes`): they suspend for an answer and skip the approval callback. */
  readonly asks?: ReadonlySet<string>; /** Tools that ask another agent (`ask_agent`, also in `writes`): approved without a grant, since the asked agent's own approvals decide its effects. */ readonly peers?: ReadonlySet<string>;
}
export const BUILT_IN_TOOL_CLASSES: ToolClasses = { reads: WORKSPACE_READ_TOOLS, writes: WORKSPACE_WRITE_TOOLS };

/** The agent a request came from: absent for the main agent, set for a delegated specialist. */
export type AgentOf = (context: RuntimeContext) => { readonly agent: string; readonly depth: number } | undefined;

/** Durable approvals scoped to one agent invocation: an exact recorded decision, or a suspension of the outer run. */
export interface DurableApprovalPort {
  /** The resume's decision for this exact call (id, tool and arguments), if it has one. */
  decided(request: ToolApprovalRequest): boolean | undefined;
  /** Stop the run at this request (throws); core then checkpoints the turn. */
  suspend(request: ToolApprovalRequest): never;
  /** The approval callback answered this request in process; a later suspension of the same turn keeps the answer. */
  answered(request: ToolApprovalRequest, approved: boolean): void;
  /** The resume's validated answer for this exact ask call (id, tool and arguments), if it has one. */
  answerFor(request: ToolApprovalRequest): JsonValue | undefined;
}

/** An exact one-shot grant; offered tool names and annotations cannot manufacture authority. */
export function applicationApprovals(options: {
  readonly approval?: OmegaAgentApprovalHandler;
  readonly signal: AbortSignal;
  readonly sessionId: string;
  readonly emit: (event: OmegaAgentEvent) => void;
  readonly classes?: ToolClasses;
  readonly agentOf?: AgentOf;
  readonly durable?: DurableApprovalPort;
  /** Where an answered ask call leaves its answer for the tool's execution. */
  readonly asks?: AskAnswers;
  readonly delegatedDurable?: (sessionId: string) => DurableApprovalPort | undefined;
  /** Prepare a delegate while still inside core's checkpointable approval boundary. */
  readonly prepareDelegation?: (request: ToolApprovalRequest, context: RuntimeContext) => Promise<void>;
}): { approveTool: ToolApprovalHandler; preActionAuthorizer: OmegaPreActionAuthorizer } {
  const classes = options.classes ?? BUILT_IN_TOOL_CLASSES;
  const prepareDelegation = Object.hasOwn(options, "prepareDelegation") ? options.prepareDelegation : undefined;
  const delegatedDurable = Object.hasOwn(options, "delegatedDurable") ? options.delegatedDurable : undefined;
  // Keyed by run AND call: a specialist's call id may equal the parent's (or a sibling's).
  const granted = new Map<string, { name: string; arguments: JsonObject }>();
  const key = (runId: string | undefined, callId: string) => `${runId ?? ""}\u0000${callId}`;
  return {
    async approveTool(request, context) {
      options.signal.throwIfAborted();
      if (classes.delegation?.has(request.toolName) && context && prepareDelegation) {
        await prepareDelegation(request, context);
        return { approved: true, reason: "Delegation prepared; child effects approved individually" };
      }
      if (classes.peers?.has(request.toolName)) return { approved: true, reason: "Asking another agent; its own approvals decide its effects" }; if (!classes.writes.has(request.toolName)) return { approved: false, reason: "Unsupported application capability" };
      if (classes.asks?.has(request.toolName)) {
        // A question skips the approval callback: only a person's answer, delivered by a resume, lets it run.
        if (!options.durable || !options.asks || (context?.agent && options.agentOf?.(context))) return { approved: false, reason: "Asking a person needs a durable main-agent run" };
        const answer = options.durable.answerFor(request);
        options.emit({ type: "approval", request: structuredClone(request), ...(answer !== undefined ? { decided: true } : {}) });
        if (answer === undefined) options.durable.suspend(request);
        options.signal.throwIfAborted();
        options.asks.grant(request.callId, answer!);
        granted.set(key(context?.runId, request.callId), { name: request.toolName, arguments: structuredClone(request.arguments) });
        return { approved: true, reason: "Answered by a person" };
      }
      const original = structuredClone(request.arguments);
      const from = context?.agent ? options.agentOf?.(context) : undefined;
      // Default behavior is unchanged; only the opt-in child port makes specialist requests durable.
      const durable = from ? delegatedDurable?.(context!.sessionId) : options.durable;
      const recorded = durable?.decided(request);
      // A resumed call already has its answer: the event says so, so a UI never prompts for it again.
      options.emit({ type: "approval", request: structuredClone(request), ...(from ? { agent: from.agent } : {}), ...(recorded !== undefined ? { decided: recorded } : {}) });
      const answer = recorded !== undefined ? recorded : options.approval ? await options.approval(structuredClone(request), {
        sessionId: options.sessionId, signal: options.signal, ...(from ? { agent: from.agent, depth: from.depth } : {}) }) : durable ? "suspend" : false;
      options.signal.throwIfAborted();
      if (answer === "suspend" && durable) durable.suspend(request);
      const approved = answer === true;
      if (recorded === undefined) durable?.answered(request, approved);
      if (approved) granted.set(key(context?.runId, request.callId), { name: request.toolName, arguments: original });
      return { approved, reason: approved ? "Approved exact request" : "No approval for this request" };
    },
    preActionAuthorizer: {
      authorize(input) {
        if (options.signal.aborted) return { allowed: false, reason: "Run canceled" };
        // Defence in depth over core's own allowlist: an agent never runs a tool it was not given.
        const offered = input.context?.agent?.tools;
        if (offered !== undefined && !offered.includes(input.toolName)) return { allowed: false, reason: "Tool is not in this agent's allowlist" };
        if (classes.reads.has(input.toolName)) return { allowed: true, reason: "Built-in workspace read/planning capability" };
        if (classes.delegation?.has(input.toolName)) return { allowed: true, reason: "Delegation; every effect inside it is approved per call" }; if (classes.peers?.has(input.toolName)) return { allowed: true, reason: "Asking another agent; its own approvals decide its effects" };
        const id = key(input.context?.runId, input.toolCallId);
        const grant = granted.get(id);
        granted.delete(id);
        const allowed = classes.writes.has(input.toolName) && grant?.name === input.toolName && isDeepStrictEqual(grant.arguments, input.arguments);
        return { allowed, reason: allowed ? "Exact per-call approval" : "No matching per-call approval" };
      }
    }
  };
}
