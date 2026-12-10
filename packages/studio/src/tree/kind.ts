// Entry kind `tree`: a `defineStudioEntry({ kind: "tree", run })` closure. Studio runs it as a workflow of its
// own making, so every run, thread, cancel, durable log and stream of a workflow entry works for it as is:
//
//   input -> tree (tool step: runs the entry's `run` with the run's input) -> result
//
// The tree step's tool gives `run` a `runTree` that watches the tree (watch.ts) and sends each tree event to the
// run's `custom` stream as `omega.tree`; its output is the finished tree (result.ts). The run's input must be a
// JSON object (the manifest's `inputSchema` gives the form).

import { createOmega, defineWorkflow, InMemoryTraceSink, inputStep, outputStep, tool, toolStep, type JsonObject, type JsonValue } from "@omega/core";
import {
  emitStudioCustom, isStudioEntryDefinition, STUDIO_TREE_ENTRY_KIND, STUDIO_TREE_EVENT_NAME, type StudioTreeEntryDefinition
} from "@omega/studio-protocol";
import type { StudioEntryKind } from "../project/kinds/kind.js";
import { parseDeclaredGraph } from "../project/kinds/workflow.js";
import { toolDeclaration } from "../project/types.js";
import { studioTreeResult } from "./result.js";
import { StudioTreeWatch } from "./watch.js";

/** The tool the tree step calls. */
export const STUDIO_TREE_TOOL = "omega_task_tree";
/** The tree step's node id in the workflow Studio makes for a tree entry. */
export const STUDIO_TREE_STEP = "tree";

export const treeEntryKind: StudioEntryKind = {
  kind: STUDIO_TREE_ENTRY_KIND,
  matches: (value) => isStudioEntryDefinition(value, STUDIO_TREE_ENTRY_KIND),
  load(value, context) {
    const definition = value as StudioTreeEntryDefinition;
    const name = definition.name ?? "Task tree";
    const runTree = treeTool(definition);
    const made = defineWorkflow({
      id: "task-tree",
      name,
      ...(definition.description === undefined ? {} : { description: definition.description }),
      steps: [inputStep("input"), toolStep(STUDIO_TREE_STEP, runTree, { label: name }), outputStep("result")]
    });
    const workflow = parseDeclaredGraph(made.workflow, context.where);
    const app = createOmega({ trace: new InMemoryTraceSink() });
    return { workflow, agents: [], tools: [toolDeclaration(runTree)], fixture: { workflow, app, definition: made } };
  }
};

function treeTool(definition: StudioTreeEntryDefinition) {
  return tool({
    name: STUDIO_TREE_TOOL,
    description: "Runs the entry's verified task tree on the run's input and returns the finished tree.",
    inputSchema: { type: "object" },
    execute: async (args: JsonObject, context) => {
      const { callId, ...input } = args;
      const watch = new StudioTreeWatch({
        prefix: `${context.runId}:${typeof callId === "string" ? callId : "tree"}`,
        signal: context.signal,
        emit: (event) => { emitStudioCustom(STUDIO_TREE_EVENT_NAME, event as unknown as JsonValue); }
      });
      const result = await definition.run(input, { runTree: (goal, options) => watch.run(goal, options), signal: context.signal });
      return studioTreeResult(result, watch.seen(result)) as unknown as JsonValue;
    }
  });
}
