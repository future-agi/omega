import { createHash, randomUUID } from "node:crypto";
import {
  observationMapper, purgeOmegaAgentSession, readOmegaAgentSession, type OmegaAgentEvent, type OmegaAgentObservation, type OmegaAgentPendingApproval, type OmegaAgentRunResult
} from "@omega/agent-harness/agents";
import type {
  AgentWorkflow, AgentWorkflowCheckpoint, AgentWorkflowRunInput, AgentWorkflowRunOutput, AgentWorkflowStepResult, AgentWorkflowStreamEvent,
  JsonObject, JsonValue, OmegaWorkflowRunOptions, OmegaWorkflowResumeOptions
} from "@omega/core";
import { StudioProtocolError, studioChatTurnOf } from "@omega/studio-protocol";
import type { OmegaAgentStudioEntry } from "./entry.js";
import { approvalContinuation, approvalReask, waitingApproval } from "./approvals/continuation.js";

export type AdapterRunOptions = OmegaWorkflowRunOptions & {
  readonly studioContentLane?: boolean; readonly studioSessionRevision?: number;
  /** The served daemon's answer byte limit (`/studio/v1/info` `limits.outputTruncationBytes`), applied to the harness invocation. */
  readonly studioOutputTruncationBytes?: number;
};
export const OBSERVATION_EVENT = "studio.omega-agent.observation";

/** A workspace can host several entries/threads without mixing their durable conversations. */
export function omegaAgentSessionId(entryId: string, threadId: string): string {
  return `studio_${createHash("sha256").update(JSON.stringify([entryId, threadId])).digest("hex").slice(0, 48)}`;
}

/** No alternate runtime: only the factory's public handle performs work. */
export function omegaAgentApp(entry: OmegaAgentStudioEntry, workflow: AgentWorkflow) {
  const app = {
    /** Why the host refuses the handle's model, if it does; Studio's worker sets it. */
    modelRefusal: undefined as ((modelId: string) => Promise<string | undefined>) | undefined,
    runWorkflow: (_workflow: unknown, input: AgentWorkflowRunInput["input"], options: AdapterRunOptions = {}) => executeAgent(entry, workflow, input, options, undefined, app.modelRefusal),
    resumeWorkflow: (_workflow: unknown, input: AgentWorkflowRunInput["input"], options: OmegaWorkflowResumeOptions & AdapterRunOptions): Promise<AgentWorkflowRunOutput> =>
      executeAgent(entry, workflow, input, options, options, app.modelRefusal),
    /** Erase the harness sessions behind these Studio session ids (the thread delete's erase); returns how many were removed. */
    purgeOmegaAgentSessions: async (studioSessionIds: readonly string[]): Promise<number> => {
      const handle = await entry.create();
      try {
        let erased = 0;
        for (const id of new Set(studioSessionIds)) if ((await purgeOmegaAgentSession(handle.workspaceRoot, omegaAgentSessionId(entry.id, id))).removed) erased += 1;
        return erased;
      } finally { await handle.close(); }
    }
  };
  return app;
}

export async function executeAgent(
  entry: OmegaAgentStudioEntry, workflow: AgentWorkflow, input: AgentWorkflowRunInput["input"], options: AdapterRunOptions,
  from?: OmegaWorkflowResumeOptions, modelRefusal?: (modelId: string) => Promise<string | undefined>
): Promise<AgentWorkflowRunOutput> {
  if (options.metadata?.studioPreset !== undefined) throw new StudioProtocolError("invalid_run", "Configure Omega Agents on its handle factory, not a workflow preset", 409);
  const breakpoints = typeof options.breakpoints === "function" ? options.breakpoints() : options.breakpoints;
  if ((breakpoints?.before?.length ?? 0) > 0 || (breakpoints?.after?.length ?? 0) > 0) {
    throw new StudioProtocolError("invalid_run", "Omega Agents does not implement workflow breakpoints", 409);
  }
  const id = randomUUID(), traceId = randomUUID(), startedAt = new Date().toISOString();
  const savedSession = from?.checkpoint.state.omegaAgentSessionId;
  // Own property only: an inherited Object.prototype.sessionId must never pick (or merge) a durable conversation.
  const requestedSession = Object.hasOwn(options, "sessionId") ? options.sessionId : undefined;
  const sessionId = requestedSession === undefined && typeof savedSession === "string" ? savedSession : omegaAgentSessionId(entry.id, requestedSession ?? id);
  const handle = await entry.create();
  const turn = studioChatTurnOf(input);
  const task = turn?.message ?? (typeof input === "string" ? input : JSON.stringify(input));
  try {
    const before = await readOmegaAgentSession(handle.workspaceRoot, sessionId);
    // Classify an advanced native approval before the general ledger check; both refusals precede any dispatch.
    const reask = from === undefined ? undefined : approvalReask(before, sessionId, from);
    // Studio supplies a trusted position from the entire durable ledger, never from request metadata.
    // An empty ledger expects revision 0; even a plain input must not silently reuse a lost conversation.
    if (Object.hasOwn(options, "studioSessionRevision") && options.studioSessionRevision !== (before?.revision ?? 0)) {
      // This refusal is before the first event and before constructing/executing the pending effect.
      // Studio may release its continuation claim; later failures must retain theirs for recovery.
      throw new StudioProtocolError("invalid_run", "Omega Agents conversation history no longer matches its harness session; start a new thread", 409,
        { refusal: "omega_agent_history_mismatch" });
    }
    // The re-ask validates against the original gate, but continues after the last indexed checkpoint.
    const head = reask === undefined ? from?.checkpoint : from?.previousCheckpoints?.at(-1) ?? from?.checkpoint;
    const superstep = (head?.superstep ?? -1) + 1;
    // Before and after revisions form a chain across turns, including failed and interrupt-cancelled turns.
    const admission = from === undefined
      ? { ...(turn === undefined ? {} : { turn: turn.chat.turn, after: turn.chat.after }), sessionRevision: before?.revision ?? 0 }
      : undefined;
    const emit = async (kind: string, fields: Partial<AgentWorkflowStreamEvent> = {}) => {
      await options.onEvent?.({ kind: kind as AgentWorkflowStreamEvent["kind"], timestamp: new Date().toISOString(), workflowId: workflow.id,
        workflowRunId: id, traceId, ...fields });
    };
    const publish = async (status: "succeeded" | "waiting" | "failed", output: JsonObject, pending?: OmegaAgentPendingApproval, error?: string): Promise<AgentWorkflowRunOutput> => {
      const endedAt = new Date().toISOString();
      const step: AgentWorkflowStepResult = { nodeId: "agent", kind: "agent", status, superstep, startedAt, endedAt, input, output,
        ...(pending === undefined ? {} : { waiting: waitingApproval(pending) }), ...(error === undefined ? {} : { error }) };
      const checkpoint: AgentWorkflowCheckpoint = { id: randomUUID(), phase: status === "succeeded" ? "finished" : status === "waiting" ? "waiting" : "failed", superstep,
        createdAt: endedAt, completedNodeIds: status === "succeeded" ? ["agent"] : [], scheduledNodeIds: [], matchedEdgeIds: [], nextNodeIds: status === "waiting" ? ["agent"] : [],
        state: { input: json(input), steps: [json(step)], omegaAgentSessionId: sessionId,
          ...(pending === undefined ? {} : { omegaAgentApprovalId: pending.approvalId }) } };
      await emit(status === "succeeded" ? "workflow.step.finished" : status === "waiting" ? "workflow.step.waiting" : "workflow.step.failed",
        { nodeId: "agent", nodeKind: "agent", step });
      await emit("workflow.checkpointed", { checkpoint });
      await emit(status === "succeeded" ? "workflow.finished" : status === "waiting" ? "workflow.waiting" : "workflow.failed", { output });
      return { id, workflowId: workflow.id, traceId, status, startedAt, endedAt, supersteps: superstep + 1, output,
        steps: [...(from?.previousSteps ?? []), step], checkpoints: [...(from?.previousCheckpoints ?? []), checkpoint] };
    };
    const continued = from === undefined || reask !== undefined ? undefined : approvalContinuation(before, sessionId, from);
    await emit("workflow.started", { metadata: { omegaAgentSessionId: sessionId,
      ...(admission === undefined ? {} : { omegaAgentAdmission: admission }) } });
    if (reask !== undefined) {
      const prior = from?.previousSteps?.at(-1)?.output;
      const content = prior !== null && typeof prior === "object" && !Array.isArray(prior) ? prior.content : undefined;
      // Publish a new Studio checkpoint without starting the harness or repeating its prior effects.
      return await publish("waiting", { content: content ?? "", toolResults: [], omegaAgentStatus: "suspended",
        omegaAgentSessionId: sessionId, todos: json(reask.session.todos), omegaAgentSession: json(reask.session) }, reask.pending);
    }
    const refused = await modelRefusal?.(handle.modelId);
    if (refused !== undefined) {
      await emit("workflow.step.started", { nodeId: "agent", nodeKind: "agent", superstep });
      return await publish("failed", { error: refused }, undefined, refused);
    }
    // Own property only: the daemon's limit reaches the harness run, as it reaches a workflow agent step.
    const daemonLimit = Object.hasOwn(options, "studioOutputTruncationBytes") ? options.studioOutputTruncationBytes : undefined;
    const cap = typeof daemonLimit === "number" ? { outputTruncation: daemonLimit } : {};
    const invocation = continued === undefined ? { task, sessionId, ...(options.signal === undefined ? {} : { signal: options.signal }), ...cap }
      : typeof continued === "string" ? continued : { ...continued, ...cap };
    const mapper = observationMapper({ streamId: id });
    await emit("workflow.step.started", { nodeId: "agent", nodeKind: "agent", superstep });
    let result: OmegaAgentRunResult | undefined;
    const toolResults: JsonValue[] = [];
    for await (const event of handle.stream(invocation)) {
      for (const observation of mapper.map(event)) {
        const kept = options.studioContentLane === false ? withoutContent(observation) : observation;
        await emit(OBSERVATION_EVENT, { metadata: { observation: json(kept) } });
      }
      if (options.studioContentLane !== false) await emitChat(event, emit);
      if (event.type === "tool-result") toolResults.push(json(event.result));
      if (event.type === "finish") result = event.result;
    }
    if (result === undefined) throw new Error("The Omega Agents stream ended without its finish event");
    const session = await readOmegaAgentSession(handle.workspaceRoot, sessionId);
    const pending = result.pendingApproval;
    if (result.status === "suspended" && pending === undefined) throw new Error("Suspended harness result has no approval");
    const status = result.status === "completed" ? "succeeded" : result.status === "suspended" ? "waiting" : "failed";
    const output: JsonObject = { content: result.output, toolResults, omegaAgentStatus: result.status,
      omegaAgentSessionId: sessionId, todos: json(result.todos),
      ...(session === undefined ? {} : { omegaAgentSession: json(session) }),
      // R605: the provider's native output-limit stop, as the harness result carries it (never inferred here).
      ...(result.outputTruncation === undefined ? {} : { outputTruncation: json(result.outputTruncation) }),
      ...(result.error === undefined ? {} : { error: result.error }) };
    return await publish(status, output, pending, status === "failed" ? result.error ?? `Omega Agents stopped: ${result.status}` : undefined);
  } finally { await handle.close(); }
}

function json(value: unknown): JsonValue { return JSON.parse(JSON.stringify(value)) as JsonValue; }

/** The observation's id/ordering remain visible even when call content is disabled. */
function withoutContent(observation: OmegaAgentObservation): OmegaAgentObservation {
  // outputTruncation (R605) is the run's stop metadata ({ reason, sizes or providerStopReason }), not model or tool content.
  const keys = ["turn", "type", "tool", "callId", "ok", "replayed", "agent", "depth", "decided", "status", "action", "outputTruncation"];
  return { ...observation, data: Object.fromEntries(keys.filter((key) => Object.hasOwn(observation.data, key))
    .map((key) => [key, observation.data[key]!])) };
}

async function emitChat(event: OmegaAgentEvent, emit: (kind: string, fields: Partial<AgentWorkflowStreamEvent>) => Promise<void>): Promise<void> {
  if (event.type !== "model") return; // A child's text belongs to the observed timeline, not the main reply.
  const modelStream: JsonObject = { kind: event.event.kind };
  if (event.event.kind === "model.stream.delta" && typeof event.event.content === "string") modelStream.text = event.event.content;
  const toolCall = event.event.toolCall;
  await emit("workflow.model.stream", { nodeId: "agent", nodeKind: "agent", turn: event.turn, modelStream,
    ...(toolCall === undefined ? {} : { metadata: { chat: { toolCall: json(toolCall) } } }) });
}
