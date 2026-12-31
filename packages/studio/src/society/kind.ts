// Entry kind `society`: a `defineStudioEntry({ kind: "society", run })` closure. Studio runs it as a workflow of its
// own making, so every run, thread, cancel, durable log and stream of a workflow entry works for it as is:
//
//   input -> society (tool step: runs the entry's `run` with the run's input) -> result
//
// The society step's tool gives `run` a `runSociety` that watches the society tree (watch.ts) and sends each frame to
// the run's `custom` stream as `omega.society`; its output says how the society ended (StudioSocietyResult). The
// run's input must be a JSON object (the manifest's `inputSchema` gives the form).

import { AsyncResource } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import {
  createOmega, currentModelStreamForward, defineWorkflow, InMemoryTraceSink, inputStep, outputStep, tool, toolStep, withModelStreamForward,
  type JsonObject, type JsonValue, type ModelStreamForward
} from "@omega/core";
import {
  emitStudioCustom, isStudioEntryDefinition, STUDIO_MODEL_CALL_EVENT_KIND, STUDIO_SOCIETY_ENTRY_KIND, STUDIO_SOCIETY_EVENT_NAME,
  STUDIO_SOCIETY_PROTOCOL,
  type StudioModelCall, type StudioSocietyEntryDefinition, type StudioSocietyFrame, type StudioSocietyResult
} from "@omega/studio-protocol";
import type { SocietyTreeResult } from "@omega/core";
import { usageOf } from "../calls/model-calls.js";
import type { StudioEntryKind } from "../project/kinds/kind.js";
import { parseDeclaredGraph } from "../project/kinds/workflow.js";
import { markedServedTier } from "../prices/service-tier.js";
import { toolDeclaration } from "../project/types.js";
import { emitStudioRunEvent } from "../stream/modes/attempt-taps.js";
import { endStudioSocieties, StudioSocietyWatch } from "./watch.js";

/** The tool the society step calls. */
export const STUDIO_SOCIETY_TOOL = "omega_society";
/** The society step's node id in the workflow Studio makes for a society entry. */
export const STUDIO_SOCIETY_STEP = "society";

export const societyEntryKind: StudioEntryKind = {
  kind: STUDIO_SOCIETY_ENTRY_KIND,
  matches: (value) => isStudioEntryDefinition(value, STUDIO_SOCIETY_ENTRY_KIND),
  load(value, context) {
    const definition = value as StudioSocietyEntryDefinition;
    const name = definition.name ?? "Society";
    const runSociety = societyTool(definition);
    const made = defineWorkflow({
      id: "society",
      name,
      ...(definition.description === undefined ? {} : { description: definition.description }),
      steps: [inputStep("input"), toolStep(STUDIO_SOCIETY_STEP, runSociety, { label: name }), outputStep("result")]
    });
    const workflow = parseDeclaredGraph(made.workflow, context.where);
    const app = createOmega({ trace: new InMemoryTraceSink() });
    return { workflow, agents: [], tools: [toolDeclaration(runSociety)], fixture: { workflow, app, definition: made } };
  }
};

function societyTool(definition: StudioSocietyEntryDefinition) {
  return tool({
    name: STUDIO_SOCIETY_TOOL,
    description: "Runs the entry's society tree on the run's input and returns how it ended.",
    inputSchema: { type: "object" },
    execute: async (args: JsonObject, context) => {
      const { callId, ...input } = args;
      const watch = new StudioSocietyWatch({
        prefix: `${context.runId}:${typeof callId === "string" ? callId : "society"}`,
        runId: context.runId,
        signal: context.signal,
        // A control's event is emitted from the request that sent it, so the sink keeps this step's run context.
        emit: AsyncResource.bind((frame: StudioSocietyFrame) => { emitStudioCustom(STUDIO_SOCIETY_EVENT_NAME, frame as unknown as JsonValue); })
      });
      try {
        const result = await withModelStreamForward(recordModelCalls(),
          () => definition.run(input, {
            runSociety: (charter, candidates, policy, options) => watch.run(charter, candidates, policy, options),
            signal: context.signal
          }));
        return studioSocietyResult(result, watch.seen(result)) as unknown as JsonValue;
      } finally {
        endStudioSocieties(context.runId);
      }
    }
  });
}

/**
 * Records each model call the societies' members finish as a `studio.model.called` of the society step, so the run's
 * totals count it like any step's call. A call of a model that does not stream is not forwarded, so it is not counted.
 */
function recordModelCalls(): ModelStreamForward {
  const outer = currentModelStreamForward();
  // Members' calls may settle outside the tool's own context, so the sink keeps this step's run context.
  const record = AsyncResource.bind((modelCall: StudioModelCall) => {
    emitStudioRunEvent(STUDIO_MODEL_CALL_EVENT_KIND, { modelCall: modelCall as unknown as JsonObject },
      { nodeId: STUDIO_SOCIETY_STEP, nodeKind: "tool" });
  });
  return (event, from) => {
    if (event.kind === "model.stream.completed") {
      // A step that runs again (Continue) must not repeat an earlier run's ids.
      record(markedServedTier({
        callId: `model_society_${randomUUID()}`, model: from.model, turn: from.turn, startedAt: null, durationMs: null,
        usage: usageOf(event.response?.usage), costUsd: event.response?.usage?.costUsd ?? null, toolCalls: [], content: null
      }, event.response ?? {}));
    }
    return outer?.(event, from);
  };
}

/** How the society ended, as the society step's output. */
export function studioSocietyResult(result: SocietyTreeResult, society: string | undefined): StudioSocietyResult {
  return {
    protocol: STUDIO_SOCIETY_PROTOCOL,
    society: society ?? "unwatched",
    runId: result.runId,
    rootNodeId: result.rootNode.id,
    succeeded: result.rootResult.succeeded,
    reason: result.rootResult.terminationReason,
    mergedArtifact: result.rootResult.mergedArtifact,
    events: result.events.length,
    metrics: { ...result.metrics }
  };
}
