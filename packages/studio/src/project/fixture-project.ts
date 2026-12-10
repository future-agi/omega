// A one-entry project around a workflow fixture handed to the server in-process (tests, embedders).

import { STUDIO_ENTRY_ID_PATTERN } from "@omega/studio-protocol";
import type { StudioWorkflowFixture } from "../server.js";
import { parseStudioWorkflow } from "../workflow.js";
import { agentSpecOf } from "./kinds/workflow.js";
import { toolDeclaration, type StudioProject } from "./types.js";

export function projectFromFixture(fixture: StudioWorkflowFixture): StudioProject {
  const workflow = parseStudioWorkflow(fixture.workflow);
  const id = STUDIO_ENTRY_ID_PATTERN.test(workflow.id) ? workflow.id : "workflow";
  const definition = fixture.definition !== undefined && "workflow" in fixture.definition ? fixture.definition : undefined;
  const agents = [...(definition?.agents ?? []), ...(fixture.runnerOptions?.agents ?? [])].map(agentSpecOf);
  return {
    name: workflow.name,
    root: process.cwd(),
    source: "workflow",
    secretValues: [],
    entries: [{
      id, kind: "workflow", label: workflow.name, source: { module: "(in-process)", export: null },
      body: { workflow, agents, tools: (definition?.tools ?? []).map(toolDeclaration), fixture: { ...fixture, workflow } }
    }]
  };
}
