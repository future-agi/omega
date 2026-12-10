// Workflow failure evidence at the executor's recording boundary. One queue and one first-final fold per
// Studio attempt, shared by model-hook rows and step-event rows. Only gateway-evidence.ts opens Core evidence.
//
// Ordering contract (GWEV-R4-SOL-02). Nothing Core emits is buffered or reordered:
//   - evidence on a step event (workflow.step.retrying / workflow.step.failed metadata, or that event's failed step
//     result) is recorded as a gateway row BEFORE that event reaches the recorder;
//   - evidence found only on the failed step result Core RETURNS is recorded by recordResult after the attempt
//     returns, so its row FOLLOWS workflow.failed (Core forwards that first) and precedes the caller's settle.
// Rows are keyed by gateway request id (else by node and attempt) and carry their node, so replay and the panels
// show the same rows whichever side of a failure event a row sits on.
import type {
  AgentWorkflowRunOutput, AgentWorkflowStepResult, AgentWorkflowStreamEvent, AgentWorkflowStreamEventHandler
} from "@omega/core";
import {
  parseStudioGatewayRequest, parseStudioModelGatewayEvent, STUDIO_MODEL_GATEWAY_EVENT_KIND,
  type StudioGatewayRequest, type StudioModelGatewayEvent
} from "@omega/studio-protocol";
import { readStudioGatewayEvidence } from "./gateway-evidence.js";

/** Core's step events promise step identity and evidence, not a model invocation. Own data fields only, never a getter. */
function ownValue(source: unknown, key: string): unknown {
  try {
    if (typeof source !== "object" || source === null) return undefined;
    const descriptor = Object.getOwnPropertyDescriptor(source, key);
    return descriptor !== undefined && Object.hasOwn(descriptor, "value") ? descriptor.value : undefined;
  } catch { return undefined; }
}
// The protocol parser decides what a valid runtime id, model or turn is: a value it would refuse is missing (null),
// never persisted, so the recorded row always parses. One display rule is added here: a blank model is missing too.
const probe = (patch: object) => parseStudioGatewayRequest({ requestKey: "probe", callId: "probe", executionId: "probe", phase: "pending",
  runtimeRunId: null, model: null, turn: null, ...patch });
const runtimeIdOf = (value: unknown): string | null => probe({ runtimeRunId: value })?.runtimeRunId ?? null;
const modelOf = (value: unknown): string | null => {
  const model = probe({ model: value })?.model ?? null;
  return model === null || model.trim() === "" ? null : model;
};
const turnOf = (value: unknown): number | null => probe({ turn: value })?.turn ?? null;

/** A result carried into resume is history, not evidence belonging to the new execution. */
function resultKey(step: AgentWorkflowStepResult): string {
  return JSON.stringify([step.nodeId, step.superstep, step.startedAt, step.endedAt, step.attempts ?? 1, step.loopPasses ?? []]);
}

export function studioGatewayStepEvents(
  emit: AgentWorkflowStreamEventHandler, previousSteps: readonly AgentWorkflowStepResult[] = []
): { readonly onEvent: AgentWorkflowStreamEventHandler; readonly recordResult: (run: AgentWorkflowRunOutput) => Promise<void> } {
  const previous = new Set(previousSteps.map(resultKey));
  const phases = new Map<string, StudioGatewayRequest["phase"]>();
  const final = new Set<string>();
  let queue: Promise<void> = Promise.resolve();
  const enqueue = (operation: () => Promise<void>): Promise<void> => {
    // A failed persistence call stays failed: a later notification cannot overtake an unrecorded gateway row.
    queue = queue.then(operation);
    return queue;
  };
  const gateway = async (event: AgentWorkflowStreamEvent): Promise<void> => {
    const parsed = parseStudioModelGatewayEvent(event);
    if (parsed === undefined) throw new Error("Invalid Studio gateway event at the recording boundary.");
    const request = parsed.metadata.gatewayRequest;
    const id = request.evidence.gatewayRequestId;
    const key = id === null ? request.requestKey : JSON.stringify(["gateway", id]);
    const phase = phases.get(request.requestKey);
    if (final.has(key) || phase === "final" || (phase === "pending" && request.phase === "pending")) return;
    // Pending can advance once to final. Final is terminal by request key and, when present, gateway id.
    // This queue owns both model and step rows, including concurrent callbacks.
    phases.set(request.requestKey, request.phase);
    if (request.phase === "final") final.add(key);
    await emit(event);
  };
  const observeStep = async (event: AgentWorkflowStreamEvent): Promise<void> => {
    const observation = readStudioGatewayEvidence(event);
    if (observation.phase === "absent") return;
    const step = event.step;
    const nodeId = event.nodeId ?? step?.nodeId;
    if (nodeId === undefined) return; // Never borrow the last active node.
    const scope = [event.workflowRunId, nodeId, event.superstep ?? step?.superstep ?? null,
      event.attempt ?? step?.attempts ?? 1, event.loopPasses ?? step?.loopPasses ?? []];
    const evidence = observation.evidence;
    const requestKey = evidence.gatewayRequestId === null
      ? JSON.stringify(["studio-step", ...scope, evidence.dispatched, evidence.clientRequestId])
      : JSON.stringify(["gateway", evidence.gatewayRequestId]);
    if (final.has(requestKey)) return;
    // r6f promises evidence and step identity, not runtime/model/turn identity for a pre-runtime throw.
    // Null denotes missing information (StudioGatewayRequest allows null for exactly these three fields). The call id is
    // explicitly a Studio step observation, not a runtime id. Each value Core did give is kept only if the protocol accepts it.
    const row: StudioGatewayRequest = Object.freeze({ requestKey, callId: `step_${JSON.stringify(scope)}`, executionId: event.workflowRunId,
      runtimeRunId: runtimeIdOf(ownValue(event, "runtimeRunId")) ?? runtimeIdOf(ownValue(step, "runtimeRunId")),
      model: modelOf(ownValue(event, "model")), turn: turnOf(ownValue(event, "turn")), phase: "final", evidence });
    const nodeKind = event.nodeKind ?? step?.kind;
    // Step position scopes the request key, not the published gateway event envelope.
    const recorded: StudioModelGatewayEvent = {
      kind: STUDIO_MODEL_GATEWAY_EVENT_KIND, timestamp: event.timestamp, workflowId: event.workflowId,
      workflowRunId: event.workflowRunId, traceId: event.traceId, nodeId, ...(nodeKind === undefined ? {} : { nodeKind }),
      metadata: { gatewayRequest: row }
    };
    // Envelope-only cast, the same precedent as step-hooks.ts send(): a Studio kind is not one of Core's event kinds.
    // The row itself is typed above, and gateway() refuses anything the protocol parser would not read back.
    await gateway(recorded as unknown as AgentWorkflowStreamEvent);
  };
  return {
    onEvent: (event) => enqueue(async () => {
      if (String(event.kind) === STUDIO_MODEL_GATEWAY_EVENT_KIND) { await gateway(event); return; }
      if (event.kind === "workflow.step.failed" || event.kind === "workflow.step.retrying") await observeStep(event);
      await emit(event); // The gateway row has completed persistence before this failure/retry reaches the recorder.
    }),
    // Appended after everything Core already forwarded (including workflow.failed): see the ordering contract above.
    recordResult: (run) => enqueue(async () => {
      for (const step of run.steps) {
        if (step.status !== "failed" || previous.has(resultKey(step))) continue;
        // Evidence-only observation. Do not manufacture or persist an extra workflow.step.failed event.
        await observeStep({ kind: "workflow.step.failed", timestamp: step.endedAt, workflowId: run.workflowId,
          workflowRunId: run.id, traceId: run.traceId, nodeId: step.nodeId, nodeKind: step.kind,
          superstep: step.superstep, attempt: step.attempts ?? 1, step,
          ...(step.loopPasses === undefined ? {} : { loopPasses: step.loopPasses }) });
      }
    })
  };
}
