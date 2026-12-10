// Entry kind `team`: a defineTeam() graph, or a defineWorkflow() result whose steps are its team's agents. A
// defineTeam() graph's agents ride beside the graph object, keyed by identity, so the loader keeps the module's own
// object as the definition app.runWorkflow is given; a copy loses them. A defineWorkflow() team carries its agents
// (by id) and loads as a workflow does, so a run setting can change each of them (presets/plan.ts).

import type { AgentWorkflow } from "@omega/core";
import { isOmegaWorkflow, isWorkflowGraph, type StudioEntryKind } from "./kind.js";
import { agentSpecOf, loadWorkflowEntry, parseDeclaredGraph, selectApp } from "./workflow.js";

export const teamEntryKind: StudioEntryKind = {
  kind: "team",
  matches: (value) => isWorkflowGraph(value) || isOmegaWorkflow(value),
  load(value, context) {
    if (isOmegaWorkflow(value)) return loadWorkflowEntry(value, context);
    const workflow = parseDeclaredGraph(value, context.where);
    const app = selectApp(context.module.app, context.where);
    // A team node carries its agent's spec inline (config.agent); list them as the entry's agents.
    const agents = workflow.nodes
      .map((node) => node.config?.agent)
      .filter((agent) => agent !== undefined)
      .map(agentSpecOf);
    return app === undefined
      ? { workflow, agents, tools: [] }
      : { workflow, agents, tools: [], fixture: { workflow, app, definition: value as AgentWorkflow } };
  }
};
