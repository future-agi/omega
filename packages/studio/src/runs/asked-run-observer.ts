import { agentWorkflowStreamEventToJson, type AgentWorkflowStreamEvent, type AskedAgentRunObserver, type JsonValue } from "@omega/core";
import { STUDIO_MODEL_DELTA_EVENT_KIND } from "@omega/studio-protocol";
import { entryToolLookup, forgetStudioRunAsks, studioCallStepHooks } from "../calls/step-hooks.js";
import { askedRunLaneEvent } from "../content-lane/content-lane.js";
import { studioProviderLookup } from "../prices/local-model.js";
import type { StudioWorkflowFixture } from "../server.js";
import type { StudioAskedRunRecorder } from "./asked-run-store.js";
import { markStudioAskedRun } from "./agent-run-tap.js";

/** Each observed invocation has one agent step and its own call hooks and event sequence. */
export function studioAskedRunObserver(fixture: StudioWorkflowFixture, record: StudioAskedRunRecorder, contentLane: boolean): AskedAgentRunObserver {
  return async (run) => {
    const { runId: id, traceId, agent, startedAt, callId, caller, input: runInput } = run;
    markStudioAskedRun(id); // its start and end are this asked run's, not a tool step's agent run (agent-run-tap.ts)
    // The recorder replaces a root caller id with the indexed Studio parent, including for a Continue.
    const askedCaller = Object.hasOwn(run, "askedCallerRunId") ? run.askedCallerRunId : undefined;
    if (!await record({ kind: "start", ...(askedCaller === undefined ? {} : { nested: true }), run: {
      id, traceId, agentId: agent.id, startedAt, askId: run.askId,
      askedBy: { runId: askedCaller ?? caller.runId, callId, agentId: caller.agentId, agentName: caller.agentName,
        ...(contentLane && Object.hasOwn(run, "question") && typeof run.question === "string" ? { question: run.question } : {}) }
    } })) return undefined;
    const node = { id: agent.id, kind: "agent" as const, label: agent.name };
    const workflow = { id: agent.id, name: agent.name, nodes: [node], edges: [] };
    const base = { workflowId: workflow.id, workflowRunId: id, traceId };
    const step = { nodeId: agent.id, nodeKind: node.kind, superstep: 1 };
    let seq = 0, keeping = true;
    const emit = async (event: AgentWorkflowStreamEvent) => {
      // Keep completed evidence rather than the deltas of the child agent's answer.
      if (!keeping || (event.kind as string) === STUDIO_MODEL_DELTA_EVENT_KIND) return;
      const laned = askedRunLaneEvent(event, contentLane ? "local" : "off");
      if (laned === undefined) return;
      try { keeping = await record({ kind: "event", id, seq: ++seq, event: agentWorkflowStreamEventToJson(laned) }); }
      catch { keeping = false; }
    };
    await emit({ ...base, kind: "workflow.started", timestamp: startedAt });
    await emit({ ...base, ...step, kind: "workflow.step.started", timestamp: startedAt });
    const hooks = await studioCallStepHooks({ emit, toolOf: entryToolLookup(fixture.definition, fixture.app),
      providerOf: studioProviderLookup(fixture), independent: true }).agentRunOptions?.({
      workflow, node, workflowRunId: id, traceId, agent, input: runInput, nodeInput: contentLane ? runInput.input as JsonValue : null, runInput
    });
    return {
      ...(hooks === undefined ? {} : { hooks }),
      async finish(status, output) {
        const timestamp = new Date().toISOString();
        const result = { ...step, kind: node.kind, status: status === "succeeded" ? "succeeded" as const : "failed" as const,
          startedAt, endedAt: timestamp, runtimeRunId: id, runtimeTraceId: traceId, input: null,
          ...(contentLane && output !== undefined ? { output: output.content } : {}) };
        await emit({ ...base, ...step, kind: status === "succeeded" ? "workflow.step.finished" : "workflow.step.failed", timestamp,
          step: result });
        await emit({ ...base, kind: status === "succeeded" ? "workflow.finished" : "workflow.failed", timestamp, metadata: { status } });
        forgetStudioRunAsks(id);
      }
    };
  };
}
