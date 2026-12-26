// Entry kind `workflow`: a defineWorkflow() result (graph plus the agents and tools it carries), or a bare
// AgentWorkflow graph. With an `app` export (createOmega) in the same module, runs go through
// app.runWorkflow and app.resumeWorkflow, so the workflow's own tools and guardrails apply; a bare graph
// without one runs on the bare runner with the module's `agents`, `runtime` and `runnerOptions` exports. `app` may
// also be a function of Studio's runtime hooks (`(studio) => createOmega({ ..., ...studio })`): Studio calls it
// once and its tool calls that need approval then ask the person using Studio (tool-approvals/attempt-scope.ts).

import type { AgentSpec, AgentWorkflowRunnerOptions, OmegaRuntime, OmegaWorkflow, ToolDefinition } from "@omega/core";
import type { StudioWorkflowApp } from "../../runs/executor.js";
import type { StudioWorkflowFixture } from "../../server.js";
import { studioRuntimeHooks } from "../../tool-approvals/attempt-scope.js";
import { parseStudioWorkflow } from "../../workflow.js";
import { toolDeclaration, type StudioEntryBody } from "../types.js"; import { reasonOf } from "../module-errors.js"; import { StudioProtocolError } from "@omega/studio-protocol";
import { isOmegaWorkflow, isRecord, isWorkflowGraph, StudioEntryLoadFailure, type StudioEntryKind, type StudioEntryKindContext } from "./kind.js";

export const workflowEntryKind: StudioEntryKind = {
  kind: "workflow",
  matches: (value) => isOmegaWorkflow(value) || isWorkflowGraph(value),
  load: loadWorkflowEntry
};

export function loadWorkflowEntry(value: unknown, context: StudioEntryKindContext): StudioEntryBody {
  const app = selectApp(context.module.app, context.where, context.baseDir);
  if (isOmegaWorkflow(value)) {
    const definition = value as OmegaWorkflow;
    const workflow = parseDeclaredGraph(definition.workflow, context.where, context.baseDir);
    const agents = definition.agents.map(agentSpecOf);
    const tools = uniqueTools(definition.tools);
    return app === undefined ? { workflow, agents, tools } : { workflow, agents, tools, fixture: { workflow, app, definition } };
  }
  const workflow = parseDeclaredGraph(value, context.where, context.baseDir);
  const moduleAgents = Array.isArray(context.module.agents) ? context.module.agents as AgentSpec[] : undefined;
  const runnerOptions: Omit<AgentWorkflowRunnerOptions, "onEvent"> = {
    ...(isRecord(context.module.runnerOptions) ? context.module.runnerOptions as Omit<AgentWorkflowRunnerOptions, "onEvent"> : {}),
    ...(moduleAgents === undefined ? {} : { agents: moduleAgents }),
    ...(context.module.runtime === undefined ? {} : { runtime: context.module.runtime as OmegaRuntime })
  };
  const fixture: StudioWorkflowFixture = {
    workflow,
    ...(Object.keys(runnerOptions).length === 0 ? {} : { runnerOptions }),
    ...(app === undefined ? {} : { app })
  };
  return { workflow, agents: (moduleAgents ?? []).map(agentSpecOf), tools: [], fixture };
}

/** Validates the graph as core's runner and the Studio protocol both need it. */
export function parseDeclaredGraph(value: unknown, where: string, baseDir?: string) {
  try { return parseStudioWorkflow(value); }
  catch (error) {
    // The protocol's check has just run: only here is an error of its class a sentence of ours. A project can throw one with any text.
    const { said, hint } = error instanceof StudioProtocolError && error.code === "invalid_graph" ?{ said: error.message, hint: null } : reasonOf(error, baseDir);
    throw new StudioEntryLoadFailure("invalid_graph", `${where} is not a valid workflow graph: ${said}`, hint);
  }
}

export function selectApp(value: unknown, where: string, baseDir?: string): StudioWorkflowApp | undefined {
  if (value === undefined) return undefined;
  const built = typeof value === "function" ? callAppFactory(value, where, baseDir) : value;
  const candidate = built as Partial<Record<"runWorkflow" | "resumeWorkflow", unknown>> | null;
  if (candidate === null || typeof candidate !== "object" || typeof candidate.runWorkflow !== "function" || typeof candidate.resumeWorkflow !== "function") {
    throw new StudioEntryLoadFailure("invalid_entry",
      `Workflow module export \`app\` must be an OmegaApp (createOmega), or a function of Studio's hooks that returns one, with ` +
      `runWorkflow and resumeWorkflow (${where}).`);
  }
  return candidate as StudioWorkflowApp;
}

/** Builds the app from Studio's runtime hooks; a factory that throws is the entry's load error. */
function callAppFactory(factory: Function, where: string, baseDir?: string): unknown {
  try { return factory(studioRuntimeHooks()); }
  catch (error) {
    const { said, hint } = reasonOf(error, baseDir);
    throw new StudioEntryLoadFailure("invalid_entry", `Workflow module export \`app\` is a factory and it threw (${where}): ${said}`, hint);
  }
}

/** An OmegaAgent's spec, or the AgentSpec itself. */
export function agentSpecOf(value: unknown): AgentSpec {
  return (isRecord(value) && isRecord(value.spec) ? value.spec : value) as AgentSpec;
}

function uniqueTools(tools: readonly ToolDefinition[]) {
  const byName = new Map(tools.map((tool) => [tool.name, toolDeclaration(tool)]));
  return [...byName.values()];
}
