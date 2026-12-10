export const OMEGA_TASK_TREE_CORE_TOOLS = [
  "run_task_tree",
  "drive_task_tree",
  "inspect_task_tree",
] as const;

export const OMEGA_TASK_TREE_ORGANISM_ENTRYPOINT_TOOLS = [
  "run_task_tree",
  "drive_task_tree",
  "advance_task_tree",
  "dispatch_task_tree",
] as const;

export const OMEGA_TASK_TREE_WORKFLOW_CAPABILITY_TOOLS = [
  "workflow_status",
  "run_task_tree",
  "drive_task_tree",
  "inspect_task_tree",
] as const;

export interface OmegaTaskTreeCoreInventory {
  readonly coreTools: string[];
  readonly organismEntrypoints: string[];
  readonly workflowCapabilityTools: string[];
  readonly missingCoreTools: string[];
  readonly coreReady: boolean;
}

type ToolNameSource = ReadonlySet<string> | readonly string[];

export function omegaTaskTreeCoreInventory(names: ToolNameSource): OmegaTaskTreeCoreInventory {
  const missingCoreTools = missingTaskTreeCoreTools(names);
  return {
    coreTools: presentTaskTreeTools(names, OMEGA_TASK_TREE_CORE_TOOLS),
    organismEntrypoints: presentTaskTreeTools(names, OMEGA_TASK_TREE_ORGANISM_ENTRYPOINT_TOOLS),
    workflowCapabilityTools: presentTaskTreeTools(names, OMEGA_TASK_TREE_WORKFLOW_CAPABILITY_TOOLS),
    missingCoreTools,
    coreReady: missingCoreTools.length === 0,
  };
}

export function missingTaskTreeCoreTools(names: ToolNameSource): string[] {
  return OMEGA_TASK_TREE_CORE_TOOLS.filter((name) => !hasToolName(names, name));
}

export function presentTaskTreeTools(
  names: ToolNameSource,
  expected: readonly string[],
): string[] {
  return expected.filter((name) => hasToolName(names, name));
}

function hasToolName(names: ToolNameSource, name: string): boolean {
  return isToolNameSet(names) ? names.has(name) : names.includes(name);
}

function isToolNameSet(names: ToolNameSource): names is ReadonlySet<string> {
  return typeof (names as ReadonlySet<string>).has === "function";
}
