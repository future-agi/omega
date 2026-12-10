import type { ChatTaskPlanNode } from "./task-tree-tool.js";
import {
  appendObjectiveAdditions,
  capabilityMapEvidenceAdditions,
  inspectionEvidenceAdditions,
  runtimeOrganEvidenceAdditions,
  type CapabilityMapEvidenceAdditions,
  type InspectionEvidenceAdditions,
  type NodeEvidenceAdditions,
  type RuntimeOrganEvidenceAdditions,
  type TaskTreeEvidenceInput,
} from "./task-tree-evidence.js";
import {
  insertBeforeFirstFinalSynthesis,
  isFinalSynthesisNodeInTree,
} from "./task-tree-final-synthesis.js";
import {
  appendUnique,
  nodeMatchesText,
  terminalNodeIds,
  uniqueNodeId,
} from "./task-tree-graph.js";

interface CapabilityCoverageInput extends TaskTreeEvidenceInput {
  readonly task: string;
}

const CAPABILITY_MAP_COVERAGE_PATTERNS: readonly RegExp[] = [
  /^capabilities$/imu,
  /\bcapability map\b/iu,
  /\borganism control plane\b/iu,
  /\borganism_status\b/iu,
  /\bmemory_steward\b/iu,
  /\bstatus organs?\b/iu,
];

const RUNTIME_ORGAN_COVERAGE_PATTERNS: readonly RegExp[] = [
  /runtime[- ]?organs?/iu,
  /framework\/tool[- ]?forge/iu,
  /tool[- ]?forge/iu,
  /\bforge_tool\b/iu,
  /\bimprove_tool\b/iu,
  /realtime(?:\/session| attachments?| channels?| notifications?)/iu,
  /session[- ]?continuity/iu,
];

const INSPECTION_COVERAGE_PATTERNS: readonly RegExp[] = [
  /^inspect$/imu,
  /\binspect context\b/iu,
  /\bworkspace evidence\b/iu,
  /\bcomponent\/release audit\b/iu,
  /\bbrowser driver\b/iu,
  /\btool discovery\b/iu,
  /\bscheduling and safety\b/iu,
];

export function inspectContextNode(
  input: CapabilityCoverageInput,
  additions = inspectionEvidenceAdditions(input),
): ChatTaskPlanNode {
  return {
    id: "inspect",
    title: "Inspect context",
    objective:
      `Inspect the current Omega context needed for: ${input.task}.` +
      additions.objectiveAdditions.join(""),
    role: "researcher",
    lane: "researcher",
    dependsOn: [],
    successCriteria: [
      "Relevant existing components, constraints, and evidence are identified.",
      ...additions.successCriteria,
    ],
    expectedEvidence: [
      "file references, receipts, or component inventory",
      ...additions.expectedEvidence,
    ],
  };
}

export function externalResearchNode(input: CapabilityCoverageInput, id = "external-research"): ChatTaskPlanNode {
  return {
    id,
    title: "Check external research context",
    objective:
      `Use visible external research tools when needed to gather current docs, prior art, ` +
      `or fast-changing context for: ${input.task}`,
    role: "researcher",
    lane: "researcher",
    dependsOn: [],
    successCriteria: ["External context used by the plan is current, cited, and separated from local evidence."],
    expectedEvidence: ["web_search/web_fetch notes or a receipt-backed statement that no external lookup was needed"],
  };
}

export function capabilityStewardNode(
  input: CapabilityCoverageInput,
  dependsOn: readonly string[],
  id = "capabilities",
  additions = capabilityMapEvidenceAdditions(input),
): ChatTaskPlanNode {
  return {
    id,
    title: "Map capability stack",
    objective:
      `Map the organism_status control plane plus memory, tools, society, task-tree, safety, ` +
      `framework, realtime, component, and autonomy components relevant to: ${input.task}. ` +
      "Include research, framework, forge, and realtime surfaces when the environment snapshot exposes them." +
      additions.objectiveAdditions.join(""),
    role: "memory_steward",
    lane: "society",
    dependsOn,
    successCriteria: [
      "Relevant Omega status organs, lane tools, capability components, and reuse seams are named before final synthesis.",
      ...additions.successCriteria,
    ],
    expectedEvidence: [
      "organism_status posture plus capability map with memory/tool/society/task-tree/research/runtime/safety/component references",
      ...additions.expectedEvidence,
    ],
  };
}

export function runtimeOrganNode(
  input: CapabilityCoverageInput,
  dependsOn: readonly string[],
  id = "runtime-organs",
  additions = runtimeOrganEvidenceAdditions(input),
): ChatTaskPlanNode {
  return {
    id,
    title: "Map runtime organs",
    objective:
      `Map visible framework/tool-forge and realtime/session-continuity organs, including safe reuse seams, ` +
      `for: ${input.task}.` +
      additions.objectiveAdditions.join(""),
    role: "critic",
    lane: "society",
    dependsOn,
    successCriteria: [
      "Framework, tool-forge, realtime, and session-continuity surfaces are assigned or explicitly ruled out.",
      ...additions.successCriteria,
    ],
    expectedEvidence: [
      "runtime-organ map with tool-forge/realtime/session safety notes",
      ...additions.expectedEvidence,
    ],
  };
}

export function hasExternalResearchCoverage(nodes: readonly ChatTaskPlanNode[]): boolean {
  return nodes.some((node) => nodeMatchesText(node, [
    /external[- ]?research/iu,
    /\bweb[_-]?(?:search|fetch)\b/iu,
    /\bexternal context\b/iu,
    /\bcurrent docs?\b/iu,
    /\bonline research\b/iu,
  ]));
}

export function hasCapabilityMapCoverage(nodes: readonly ChatTaskPlanNode[]): boolean {
  return nodes.some((node) => nodeMatchesText(node, CAPABILITY_MAP_COVERAGE_PATTERNS));
}

export function augmentInspectionNode(
  nodes: readonly ChatTaskPlanNode[],
  additions: InspectionEvidenceAdditions,
): { readonly nodes: ChatTaskPlanNode[]; readonly reasons: readonly string[] } {
  return augmentEvidenceNode(nodes, INSPECTION_COVERAGE_PATTERNS, additions);
}

export function augmentCapabilityMapNode(
  nodes: readonly ChatTaskPlanNode[],
  additions: CapabilityMapEvidenceAdditions,
): { readonly nodes: ChatTaskPlanNode[]; readonly reasons: readonly string[] } {
  return augmentEvidenceNode(nodes, CAPABILITY_MAP_COVERAGE_PATTERNS, additions);
}

export function ensureRuntimeOrganCoverage(
  input: CapabilityCoverageInput,
  nodes: readonly ChatTaskPlanNode[],
  shouldInsert: boolean,
  additions: RuntimeOrganEvidenceAdditions,
): {
  readonly nodes: ChatTaskPlanNode[];
  readonly reasons: readonly string[];
  readonly insertedNodeIds: readonly string[];
} {
  if (shouldInsert && !hasRuntimeOrganCoverage(nodes) && nodes.length < 8) {
    const id = uniqueNodeId(nodes, "runtime-organs");
    return {
      nodes: insertBeforeFirstFinalSynthesis(
        nodes,
        runtimeOrganNode(input, runtimeOrganDependencies(nodes), id, additions),
      ),
      reasons: ["runtime organs"],
      insertedNodeIds: [id],
    };
  }
  if (hasRuntimeOrganCoverage(nodes)) {
    return {
      ...augmentRuntimeOrganNode(nodes, additions),
      insertedNodeIds: [],
    };
  }
  return { nodes: [...nodes], reasons: [], insertedNodeIds: [] };
}

export function capabilityMapDependencies(nodes: readonly ChatTaskPlanNode[]): readonly string[] {
  const researcherNodeIds = nodes
    .filter((node) => !isFinalSynthesisNodeInTree(nodes, node) && (node.lane === "researcher" || node.role === "researcher"))
    .map((node) => node.id);
  if (researcherNodeIds.length > 0) {
    return researcherNodeIds;
  }
  const finalNodeIds = new Set(nodes.filter((node) => isFinalSynthesisNodeInTree(nodes, node)).map((node) => node.id));
  const nonFinalTerminalNodeIds = terminalNodeIds(nodes).filter((id) => !finalNodeIds.has(id));
  return nonFinalTerminalNodeIds.length > 0 ? nonFinalTerminalNodeIds : terminalNodeIds(nodes);
}

function hasRuntimeOrganCoverage(nodes: readonly ChatTaskPlanNode[]): boolean {
  return nodes.some((node) => isRuntimeOrganCoverageNode(node));
}

function augmentRuntimeOrganNode(
  nodes: readonly ChatTaskPlanNode[],
  additions: RuntimeOrganEvidenceAdditions,
): { readonly nodes: ChatTaskPlanNode[]; readonly reasons: readonly string[] } {
  return augmentEvidenceNodeWhere(nodes, isRuntimeOrganCoverageNode, additions);
}

function isRuntimeOrganCoverageNode(node: ChatTaskPlanNode): boolean {
  if (node.role === "memory_steward" || /^capabilities(?:-\d+)?$/iu.test(node.id)) {
    return false;
  }
  return nodeMatchesText(node, RUNTIME_ORGAN_COVERAGE_PATTERNS);
}

function augmentEvidenceNode(
  nodes: readonly ChatTaskPlanNode[],
  patterns: readonly RegExp[],
  additions: NodeEvidenceAdditions,
): { readonly nodes: ChatTaskPlanNode[]; readonly reasons: readonly string[] } {
  return augmentEvidenceNodeWhere(nodes, (node) => nodeMatchesText(node, patterns), additions);
}

function augmentEvidenceNodeWhere(
  nodes: readonly ChatTaskPlanNode[],
  predicate: (node: ChatTaskPlanNode) => boolean,
  additions: NodeEvidenceAdditions,
): { readonly nodes: ChatTaskPlanNode[]; readonly reasons: readonly string[] } {
  if (!additions.present) {
    return { nodes: [...nodes], reasons: [] };
  }
  const index = nodes.findIndex((node) => predicate(node));
  if (index < 0) {
    return { nodes: [...nodes], reasons: [] };
  }
  const node = nodes[index];
  if (node === undefined) {
    return { nodes: [...nodes], reasons: [] };
  }
  const objective = appendObjectiveAdditions(node.objective, additions.objectiveAdditions);
  const successCriteria = appendUnique(node.successCriteria, additions.successCriteria);
  const expectedEvidence = appendUnique(node.expectedEvidence, additions.expectedEvidence);
  const changed = objective !== node.objective ||
    successCriteria.length !== node.successCriteria.length ||
    expectedEvidence.length !== node.expectedEvidence.length;
  if (!changed) {
    return { nodes: [...nodes], reasons: [] };
  }
  const updated = [...nodes];
  updated[index] = {
    ...node,
    objective,
    successCriteria,
    expectedEvidence,
  };
  return { nodes: updated, reasons: additions.reasons };
}

function runtimeOrganDependencies(nodes: readonly ChatTaskPlanNode[]): readonly string[] {
  const evidenceNodes = nodes.filter((node) => {
    if (isFinalSynthesisNodeInTree(nodes, node)) {
      return false;
    }
    const lane = node.lane ?? "";
    const role = node.role.toLowerCase();
    return lane === "researcher" ||
      lane === "society" ||
      role === "researcher" ||
      role === "integrator" ||
      role === "critic" ||
      role === "memory_steward";
  });
  return evidenceNodes.length > 0 ? evidenceNodes.map((node) => node.id) : terminalNodeIds(nodes);
}
