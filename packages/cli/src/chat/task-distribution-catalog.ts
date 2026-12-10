export const OMEGA_BACKGROUND_LANE_TOOLS = [
  "start_background_task",
  "inspect_background_tasks",
  "request_background_merge",
] as const;

export const OMEGA_SOCIETY_LANE_TOOLS = [
  "society_status",
  "run_task_tree_elastic",
  "run_task_tree_society",
  "delegate_to_society",
] as const;

export const OMEGA_FIXED_SOCIETY_TOOLS = [
  "delegate_to_society",
  "run_task_tree_society",
] as const;

export const OMEGA_ELASTIC_SOCIETY_TOOLS = [
  "run_task_tree_elastic",
  "advance_task_tree",
  "drive_task_tree",
  "run_task_tree",
] as const;

export const OMEGA_DIRECT_LANE_TOOLS = [
  "run_task_tree_direct",
  "run_task_tree",
  "drive_task_tree",
  "advance_task_tree",
  "inspect_task_tree",
] as const;

export const OMEGA_TASK_DISTRIBUTION_TOOLS = [
  "start_background_task",
  "inspect_background_tasks",
  "request_background_merge",
  "run_task_tree_direct",
  "run_task_tree_elastic",
  "run_task_tree_society",
  "delegate_to_society",
] as const;

export interface OmegaTaskDistributionInventory {
  readonly background: {
    readonly available: boolean;
    readonly tools: string[];
  };
  readonly society: {
    readonly available: boolean;
    readonly fixedAvailable: boolean;
    readonly elasticAvailable: boolean;
    readonly tools: string[];
  };
  readonly direct: {
    readonly available: boolean;
    readonly tools: string[];
  };
  readonly distributionTools: string[];
  readonly threeLaneToolsReady: boolean;
}

type ToolNameSource = ReadonlySet<string> | readonly string[];

export function omegaTaskDistributionInventory(names: ToolNameSource): OmegaTaskDistributionInventory {
  const background = {
    available: hasToolName(names, "start_background_task") || hasToolName(names, "run_task_tree"),
    tools: presentToolNames(names, OMEGA_BACKGROUND_LANE_TOOLS),
  };
  const society = {
    available: hasToolName(names, "run_task_tree_elastic") ||
      hasToolName(names, "run_task_tree_society") ||
      hasToolName(names, "delegate_to_society"),
    fixedAvailable: hasToolName(names, "run_task_tree_society") || hasToolName(names, "delegate_to_society"),
    elasticAvailable: hasToolName(names, "run_task_tree_elastic"),
    tools: presentToolNames(names, OMEGA_SOCIETY_LANE_TOOLS),
  };
  const direct = {
    available: hasToolName(names, "run_task_tree_direct") ||
      hasToolName(names, "run_task_tree") ||
      hasToolName(names, "drive_task_tree"),
    tools: presentToolNames(names, OMEGA_DIRECT_LANE_TOOLS),
  };
  return {
    background,
    society,
    direct,
    distributionTools: presentToolNames(names, OMEGA_TASK_DISTRIBUTION_TOOLS),
    threeLaneToolsReady: background.available && society.available && direct.available,
  };
}

export function presentToolNames(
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
