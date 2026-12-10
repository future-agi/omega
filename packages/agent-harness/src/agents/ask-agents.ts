/**
 * Agents asking agents in an Omega agent (`createOmegaAgent({ askAgents })`): the main agent asks the agents of the host's
 * directory with `ask_agent` and collects slow answers with `ask_agent_result`.
 *
 * The asked agent runs in the host's directory, in its own context, under its own approvals. When it stops at an approval
 * a person has to give, the ask surfaces here like a delegated specialist's approval: an `approval` event names the asked
 * agent, and with `durableApprovals` the named session suspends at the ask call. The resume's decision for that call goes
 * back to the directory as `AskAgentRunRequest.decision`, so the asked agent continues its own pending turn with it.
 * Without `durableApprovals` the ask fails with `ask_needs_approval`.
 */
import {
  ASK_AGENT_RESULT_TOOL_NAME,
  ASK_AGENT_TOOL_NAME,
  OMEGA_ASK_AGENT_SUSPENSION_PROTOCOL,
  ToolSuspension,
  createAskAgentTools,
  isToolSuspension,
  type AskAgentDirectory,
  type AskAgentFrame,
  type AskAgentHandleStore,
  type AskAgentLimits,
  type JsonObject,
  type JsonValue,
  type ToolApprovalRequest,
  type ToolDefinition,
  type ToolExecutionContext,
  type TraceSink
} from "@omega/core";
import type { DurableApprovalPort } from "./approvals.js";
import type { OmegaAgentEvent } from "./types.js";

/** The tools `askAgents` adds to the main agent. */
export const ASK_AGENT_TOOL_NAMES: readonly string[] = [ASK_AGENT_TOOL_NAME, ASK_AGENT_RESULT_TOOL_NAME];

/** `createOmegaAgent({ askAgents })`: the host's agents, and how asks to them are kept and limited. */
export interface OmegaAgentAskAgentsOptions {
  /** Finds and runs the agents the main agent may ask. */
  readonly directory: AskAgentDirectory;
  /** Where asks are kept for `ask_agent_result`. Default: in memory. */
  readonly handles?: AskAgentHandleStore;
  /** Bounds for waiting, run time, depth, concurrency and asks sent. Unset fields use the core defaults. */ readonly limits?: AskAgentLimits;
  /** Where this agent's runs stand in a chain of asks, from the host's own records. Default: each run starts a chain. */
  readonly frame?: AskAgentFrame;
}

/** Checks the option when the agent is created. */
export function resolveAskAgents(value: unknown): OmegaAgentAskAgentsOptions | undefined {
  if (value === undefined) return undefined;
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error("askAgents must be an object with a directory");
  const options = value as OmegaAgentAskAgentsOptions;
  const directory: unknown = Object.hasOwn(options, "directory") ? options.directory : undefined;
  if (directory === null || typeof directory !== "object" || typeof (directory as AskAgentDirectory).resolve !== "function" || typeof (directory as AskAgentDirectory).run !== "function") {
    throw new Error("askAgents.directory must have resolve and run");
  }
  return options;
}

/** What the ask tools need from the run that offers them. */
export interface HarnessAskDeps {
  readonly agentId: string;
  readonly trace: TraceSink;
  readonly emit: (event: OmegaAgentEvent) => void;
  /** The run's durable approval port, with `durableApprovals`. */
  readonly durable?: () => DurableApprovalPort;
}

function stringField(value: unknown, key: string): string | undefined {
  if (value === null || typeof value !== "object" || !Object.hasOwn(value, key)) return undefined;
  const field = (value as Record<string, unknown>)[key];
  return typeof field === "string" ? field : undefined;
}

/** The ask tools of one run, with an asked agent's approval wait surfaced and decided as a delegated approval is. */
export function harnessAskTools(options: OmegaAgentAskAgentsOptions, deps: HarnessAskDeps): ToolDefinition[] {
  // The resume's decision for each suspended ask, by askId, handed to the directory with the asked agent's resume.
  const decisions = new Map<string, boolean>();
  const directory: AskAgentDirectory = {
    resolve: (ref, caller) => options.directory.resolve(ref, caller),
    run: (target, request) => {
      const decision = request.resume === undefined ? undefined : decisions.get(request.askId);
      return options.directory.run(target, decision === undefined ? request : { ...request, decision });
    }
  };
  const [ask, collect] = createAskAgentTools({
    directory,
    agentId: deps.agentId,
    trace: deps.trace,
    ...(Object.hasOwn(options, "handles") && options.handles !== undefined ? { handles: options.handles } : {}),
    ...(Object.hasOwn(options, "limits") && options.limits !== undefined ? { limits: options.limits } : {}),
    ...(Object.hasOwn(options, "frame") && options.frame !== undefined ? { frame: options.frame } : {})
  }) as [ToolDefinition, ToolDefinition];
  /** The approval request a person decides for an ask call: the call itself, with the asked agent's reason. */
  const approvalFor = (input: JsonObject, reason: string): ToolApprovalRequest | undefined => {
    const callId = stringField(input, "callId");
    if (callId === undefined) return undefined;
    const { callId: _callId, ...args } = input;
    return { id: `ask-approval-${callId}`, toolName: ASK_AGENT_TOOL_NAME, callId, arguments: args, reason };
  };
  const askTool: ToolDefinition = {
    ...ask,
    async execute(input: JsonObject, context: ToolExecutionContext): Promise<JsonValue> {
      const suspended: unknown = Object.hasOwn(context, "suspended") ? context.suspended : undefined;
      const port = deps.durable?.();
      if (port !== undefined && stringField(suspended, "protocol") === OMEGA_ASK_AGENT_SUSPENSION_PROTOCOL) {
        const request = approvalFor(input, "");
        const askId = stringField(suspended, "askId");
        const decided = request === undefined ? undefined : port.decided(request);
        if (askId !== undefined && decided !== undefined) decisions.set(askId, decided);
      }
      try {
        return await ask.execute(input, context);
      } catch (error) {
        if (!isToolSuspension(error) || port === undefined || stringField(error.state, "protocol") !== OMEGA_ASK_AGENT_SUSPENSION_PROTOCOL) throw error;
        const agent = stringField(error.state, "targetId") ?? "the asked agent";
        const request = approvalFor(input, `${agent} stopped at an approval a person has to give: ${error.reason.message}`);
        if (request === undefined) throw error;
        deps.emit({ type: "approval", request: structuredClone(request), agent });
        try {
          port.suspend(request);
        } catch (suspension) {
          throw new ToolSuspension(error.state, suspension instanceof Error ? suspension : error.reason);
        }
        throw error;
      }
    }
  };
  return [askTool, collect];
}
