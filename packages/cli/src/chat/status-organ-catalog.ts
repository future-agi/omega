export const REQUIRED_OMEGA_STATUS_ORGANS = [
  "memory_status",
  "tooling_status",
  "society_status",
  "workflow_status",
  "harness_status",
  "framework_status",
  "component_status",
  "realtime_status",
  "safety_status",
] as const;

export type RequiredOmegaStatusOrganName = (typeof REQUIRED_OMEGA_STATUS_ORGANS)[number];

export interface OmegaStatusOrganInventory {
  readonly statusOrgans: string[];
  readonly requiredStatusOrgans: RequiredOmegaStatusOrganName[];
  readonly missingStatusOrgans: RequiredOmegaStatusOrganName[];
  readonly ready: boolean;
}

type ToolNameSource = ReadonlySet<string> | readonly string[];

export function omegaStatusOrganInventory(names: ToolNameSource): OmegaStatusOrganInventory {
  const missingStatusOrgans = missingOmegaStatusOrgans(names);
  return {
    statusOrgans: visibleStatusOrgans(names),
    requiredStatusOrgans: [...REQUIRED_OMEGA_STATUS_ORGANS],
    missingStatusOrgans,
    ready: missingStatusOrgans.length === 0,
  };
}

export function visibleStatusOrgans(names: ToolNameSource): string[] {
  return toolNames(names)
    .filter(isStatusOrganToolName)
    .sort((left, right) => left.localeCompare(right));
}

export function missingOmegaStatusOrgans(names: ToolNameSource): RequiredOmegaStatusOrganName[] {
  return REQUIRED_OMEGA_STATUS_ORGANS.filter((name) => !hasToolName(names, name));
}

export function isStatusOrganToolName(name: string): boolean {
  return name.endsWith("_status");
}

function hasToolName(names: ToolNameSource, name: string): boolean {
  return isToolNameSet(names) ? names.has(name) : names.includes(name);
}

function toolNames(names: ToolNameSource): string[] {
  return isToolNameSet(names) ? [...names] : [...names];
}

function isToolNameSet(names: ToolNameSource): names is ReadonlySet<string> {
  return typeof (names as ReadonlySet<string>).has === "function";
}
