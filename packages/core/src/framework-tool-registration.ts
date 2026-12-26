/**
 * How `createOmega` and the app's run methods add tools to the app's registry, and which tools a
 * workflow run scopes for itself. The same tool (one object, or a copy sharing its `execute`) is always
 * fine; a different tool under a name the app holds throws `Tool already registered: <name>`, so a name
 * never silently resolves to the wrong code.
 */
import type { ToolRegistry } from "./tools.js";
import { outsideToolScopes } from "./tool-scope.js";
import { checkRegisteredTool } from "./tool-guards.js";
import type { ToolDefinition } from "./types.js";

/** True for one tool object, or two copies that share the `execute` function a person wrote (a spread copy). */
export function isSameTool(left: ToolDefinition, right: ToolDefinition): boolean {
  return givenTool(left) === givenTool(right) || writtenExecute(left) === writtenExecute(right);
}

/**
 * Registers a tool unless the same tool is already there; a different tool under a registered name
 * throws `Tool already registered: <name>`, as `ToolRegistry.register` does.
 */
export function registerToolOnce(registry: ToolRegistry, toolDefinition: ToolDefinition): void {
  const existing = registry.get(toolDefinition.name);
  if (existing === undefined) {
    registry.register(toolDefinition);
    return;
  }
  if (!isSameTool(existing, toolDefinition)) {
    throw new Error(`Tool already registered: ${toolDefinition.name} (a different tool with this name is already registered on the app; rename one of them)`);
  }
}

/** Registers a generated scaffold only when no tool of that name exists: a real tool always wins. */
export function registerScaffoldIfMissing(registry: ToolRegistry, toolDefinition: ToolDefinition): void {
  if (registry.get(toolDefinition.name) === undefined) {
    registry.register(toolDefinition);
  }
}

/**
 * Each tool once, in order. The same tool twice is kept once; two different tools under one name throw
 * `Tool already registered: <name>`, naming `owner` (an agent, one workflow) in the message.
 */
export function uniqueToolDefinitions(items: readonly ToolDefinition[], owner = "one workflow"): ToolDefinition[] {
  const seen = new Map<string, ToolDefinition>();
  const output: ToolDefinition[] = [];
  for (const item of items) {
    const existing = seen.get(item.name);
    if (existing === undefined) {
      seen.set(item.name, item);
      output.push(item);
    } else if (!isSameTool(existing, item)) {
      throw new Error(`Tool already registered: ${item.name} (two different tools with this name are in ${owner}; rename one of them)`);
    }
  }
  return output;
}

/**
 * Prepares the tools one workflow run brings and returns them, each name once, to scope onto the app's
 * registry for that run (`runWithScopedTools`), so the run always calls its own tool objects, even
 * inside another run's scope:
 *
 * - a name the app does not hold is also registered on the app (and remembered in `workflowToolNames`),
 *   so a later `AgentWorkflowRunner.resume` with `app.runtime` still finds a tool of that name;
 * - a different tool under a name an earlier workflow run brought runs in this run only, so a workflow
 *   or team built per request with fresh tool objects runs its own tools, and runs in flight at once
 *   each see their own (the app keeps the first one, which is what a bare-runner resume finds);
 * - a different tool under a name from the app's `tools` or an agent's throws, because the app's agents
 *   in the workflow would otherwise call one `lookup` and the workflow's steps another.
 *
 * Every tool is checked before any is registered, so a throw registers nothing.
 */
export function workflowRunTools(
  registry: ToolRegistry,
  tools: readonly ToolDefinition[],
  workflowToolNames: Set<string>
): ToolDefinition[] {
  const unique = uniqueToolDefinitions(tools, "one workflow run");
  for (const toolDefinition of unique) checkRegisteredTool(toolDefinition, false); // as a fresh registration would, even when the name is held
  // What the app itself holds, not an enclosing run's scoped tools (a nested runWorkflow).
  const held = new Map(unique.map((toolDefinition) => [toolDefinition.name, outsideToolScopes(() => registry.get(toolDefinition.name))]));
  for (const toolDefinition of unique) {
    const existing = held.get(toolDefinition.name);
    if (existing !== undefined && !isSameTool(existing, toolDefinition) && !workflowToolNames.has(toolDefinition.name)) {
      throw new Error(`Tool already registered: ${toolDefinition.name} (the app's own tools or an agent already have a different tool with this name; rename one of them)`);
    }
  }
  for (const toolDefinition of unique) {
    if (held.get(toolDefinition.name) === undefined) {
      registry.register(toolDefinition);
      workflowToolNames.add(toolDefinition.name);
    }
  }
  return unique;
}

// At the end so that no line above it moves (the docs cite this file by line number).
const writtenExecutes = new WeakMap<ToolDefinition["execute"], ToolDefinition["execute"]>();

const givenTools = new WeakMap<ToolDefinition, ToolDefinition>();

/** The tool object a program gave the app, for one the app reads again; every other tool is its own. */
export function givenTool(tool: ToolDefinition): ToolDefinition {
  return givenTools.get(tool) ?? tool;
}

/**
 * Returns `tool`, whose `execute` checks the arguments and then runs `written`, remembered as a copy of every tool that runs
 * it, and as the same tool as `given` even when the program replaces its `execute` later.
 */
export function toolThatRuns(written: ToolDefinition["execute"], tool: ToolDefinition, given?: ToolDefinition): ToolDefinition {
  writtenExecutes.set(tool.execute, written);
  if (given !== undefined) givenTools.set(tool, given);
  return tool;
}

function writtenExecute(tool: ToolDefinition): ToolDefinition["execute"] {
  return writtenExecutes.get(tool.execute) ?? tool.execute;
}
