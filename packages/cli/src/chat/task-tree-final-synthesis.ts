import type { ChatTaskPlanNode } from "./task-tree-tool.js";
import {
  appendObjectiveAdditions,
  finalSynthesisEvidenceAdditions,
  type FinalSynthesisEvidenceAdditions,
  type TaskTreeEvidenceInput,
} from "./task-tree-evidence.js";
import {
  appendUnique,
  dependencyCoveredBy,
  nodeDependsOn,
  nonFinalDependenciesForFinalNodes,
  terminalInsertedEvidenceDependencies,
  terminalNodeIds,
  uniqueNodeId,
} from "./task-tree-graph.js";

interface FinalSynthesisInput extends TaskTreeEvidenceInput {
  readonly task: string;
}

interface FinalSynthesisLabels {
  readonly directReason: string;
  readonly societyReason: string;
}

const DIRECT_FINAL_SYNTHESIS_COVERAGE_PATTERNS: readonly RegExp[] = [
  /\bfinal (?:omega )?(?:response|synthesis|answer|direct decision|coordinator decision|coordination)\b/iu,
  /\bcoordinate\b[^\n]*\bfinal\b[^\n]*(?:response|synthesis|answer|decision|coordination)\b/iu,
];

const SOCIETY_FINAL_SYNTHESIS_COVERAGE_PATTERNS: readonly RegExp[] = [
  /\bintegrate (?:finished )?(?:lane|workstream|society)? evidence\b/iu,
  /\bintegrate\b[^\n]*\bevidence[.!?]?(?:\n|$)/iu,
  /\bintegrate\b.*\bfinal\b.*\bresult\b/iu,
  /\bfinal (?:omega )?(?:response|synthesis|answer)\b/iu,
];

export function coordinateNode(
  input: FinalSynthesisInput,
  dependsOn: readonly string[],
  id = "coordinate",
  additions = finalSynthesisEvidenceAdditions(input),
): ChatTaskPlanNode {
  return {
    id,
    title: "Coordinate organism decision",
    objective:
      `Make a receipt-visible final coordinator decision that combines background, society, memory/tool, ` +
      `safety, and task-tree evidence for: ${input.task}.` +
      additions.objectiveAdditions.join(""),
    role: "owner",
    lane: "direct",
    dependsOn,
    successCriteria: [
      "The coordinator decision names how each available lane contributes before final synthesis.",
      ...additions.successCriteria,
    ],
    expectedEvidence: [
      "receipt-visible direct coordinator decision",
      ...additions.expectedEvidence,
    ],
  };
}

export function integrateEvidenceNode(
  input: FinalSynthesisInput,
  dependsOn: readonly string[],
  id = "integrate",
  additions = finalSynthesisEvidenceAdditions(input),
  title = "Integrate evidence",
): ChatTaskPlanNode {
  return {
    id,
    title,
    objective:
      `Integrate finished lane evidence into the final Omega response for: ${input.task}.` +
      additions.objectiveAdditions.join(""),
    role: "integrator",
    lane: "society",
    dependsOn,
    successCriteria: [
      "The final response is grounded in receipts and does not claim unverified completion.",
      ...additions.successCriteria,
    ],
    expectedEvidence: [
      "task-tree receipt, lane artifacts, and integration summary",
      ...additions.expectedEvidence,
    ],
  };
}

export function ensureFinalSynthesisCoverage(
  input: FinalSynthesisInput,
  nodes: readonly ChatTaskPlanNode[],
  additions: FinalSynthesisEvidenceAdditions,
): { readonly nodes: ChatTaskPlanNode[]; readonly reasons: readonly string[] } {
  const augmented = augmentFinalSynthesisNodes(nodes, additions);
  let next = augmented.nodes;
  const reasons = [...augmented.reasons];
  if (!additions.present || (hasDirectFinalSynthesisCoverage(next) && hasSocietyFinalSynthesisCoverage(next))) {
    return { nodes: next, reasons };
  }

  const terminal = ensureFinalSynthesisPair(input, next, additions, {
    directReason: "direct final synthesis",
    societyReason: "society final synthesis",
  });
  return {
    nodes: terminal.nodes,
    reasons: [...reasons, ...terminal.reasons],
  };
}

export function ensureFinalSynthesisPair(
  input: FinalSynthesisInput,
  nodes: readonly ChatTaskPlanNode[],
  additions: FinalSynthesisEvidenceAdditions,
  labels: FinalSynthesisLabels,
): { readonly nodes: ChatTaskPlanNode[]; readonly reasons: readonly string[] } {
  let next = [...nodes];
  const reasons: string[] = [];
  if (hasDirectFinalSynthesisCoverage(next) && hasSocietyFinalSynthesisCoverage(next)) {
    return { nodes: next, reasons };
  }

  let coordinateIds = directFinalSynthesisNodeIds(next);
  if (coordinateIds.length === 0) {
    const coordinateId = uniqueNodeId(next, "coordinate");
    const societyIndex = next.findIndex((node) => isSocietyFinalSynthesisNodeInTree(next, node));
    const societyDependencies = finalCoordinatorDependencies(next);
    const coordinateDependencies = societyIndex >= 0 && societyDependencies.length > 0
      ? societyDependencies
      : terminalNodeIds(next);
    const coordinator = coordinateNode(input, coordinateDependencies, coordinateId, additions);
    if (societyIndex >= 0) {
      const finalNodeIds = new Set(next.filter((node) => isFinalSynthesisNodeInTree(next, node)).map((node) => node.id));
      next = [
        ...next.slice(0, societyIndex),
        coordinator,
        ...next.slice(societyIndex),
      ].map((node, _index, allNodes) => {
        if (!isSocietyFinalSynthesisNodeInTree(allNodes, node)) {
          return node;
        }
        const finalDependencies = node.dependsOn.filter((dependency) => finalNodeIds.has(dependency));
        return {
          ...node,
          dependsOn: appendUnique([coordinateId], finalDependencies),
        };
      });
    } else {
      next = [
        ...next,
        coordinator,
      ];
    }
    coordinateIds = [coordinateId];
    reasons.push(labels.directReason);
  }

  if (!hasSocietyFinalSynthesisCoverage(next)) {
    const integrateId = uniqueNodeId(next, "integrate");
    next = [
      ...next,
      integrateEvidenceNode(input, coordinateIds, integrateId, additions),
    ];
    reasons.push(labels.societyReason);
  }

  return { nodes: next, reasons };
}

export function ensureFinalSynthesisDependencyCoverage(
  nodes: readonly ChatTaskPlanNode[],
  insertedEvidenceIds: readonly string[],
): { readonly nodes: ChatTaskPlanNode[]; readonly reasons: readonly string[] } {
  const directBeforeSocietyRepair = repairDirectFinalSocietyDependencies(nodes);
  const workingNodes = directBeforeSocietyRepair.nodes;
  const insertedEvidencePrerequisites = terminalInsertedEvidenceDependencies(workingNodes, insertedEvidenceIds);
  const finalWorkPrerequisites = finalCoordinatorWorkDependencies(workingNodes);
  const directIds = directFinalSynthesisNodeIds(workingNodes);
  if (
    directBeforeSocietyRepair.reasons.length === 0 &&
    insertedEvidencePrerequisites.length === 0 &&
    finalWorkPrerequisites.length === 0 &&
    directIds.length === 0
  ) {
    return { nodes: [...nodes], reasons: [] };
  }

  let evidenceChanged = false;
  let terminalChanged = false;
  let orderingChanged = false;
  const next = workingNodes.map((node) => {
    if (isDirectFinalSynthesisNodeInTree(workingNodes, node)) {
      const candidatePrerequisites = appendUnique(insertedEvidencePrerequisites, finalWorkPrerequisites);
      const safePrerequisites = candidatePrerequisites.filter((dependency) =>
        dependency !== node.id &&
        !dependencyCoveredBy(workingNodes, node.dependsOn, dependency) &&
        !nodeDependsOn(workingNodes, dependency, node.id),
      );
      if (safePrerequisites.length > 0) {
        evidenceChanged = evidenceChanged || safePrerequisites.some((dependency) =>
          insertedEvidencePrerequisites.includes(dependency),
        );
        terminalChanged = terminalChanged || safePrerequisites.some((dependency) =>
          finalWorkPrerequisites.includes(dependency),
        );
        return {
          ...node,
          dependsOn: [...node.dependsOn, ...safePrerequisites],
        };
      }
    }

    if (isSocietyFinalSynthesisNodeInTree(workingNodes, node) && directIds.length > 0) {
      const safeDirectDependencies = directIds.filter((dependency) =>
        dependency !== node.id &&
        !dependencyCoveredBy(workingNodes, node.dependsOn, dependency) &&
        !nodeDependsOn(workingNodes, dependency, node.id),
      );
      if (safeDirectDependencies.length > 0) {
        orderingChanged = true;
        return {
          ...node,
          dependsOn: [...node.dependsOn, ...safeDirectDependencies],
        };
      }
    }

    return node;
  });

  return {
    nodes: next,
    reasons: [
      ...directBeforeSocietyRepair.reasons,
      ...(evidenceChanged ? ["final evidence dependencies"] : []),
      ...(terminalChanged ? ["final terminal dependencies"] : []),
      ...(orderingChanged ? ["direct-to-society final ordering"] : []),
    ],
  };
}

export function ensureDirectFinalSynthesisLanes(
  nodes: readonly ChatTaskPlanNode[],
): { readonly nodes: ChatTaskPlanNode[]; readonly reasons: readonly string[] } {
  let changed = false;
  const next = nodes.map((node) => {
    if (node.lane === "direct" || !isDirectFinalSynthesisNodeInTree(nodes, node)) {
      return node;
    }
    changed = true;
    return {
      ...node,
      lane: "direct" as const,
    };
  });
  return {
    nodes: next,
    reasons: changed ? ["direct final lane repair"] : [],
  };
}

export function ensureSocietyFinalSynthesisLanes(
  nodes: readonly ChatTaskPlanNode[],
): { readonly nodes: ChatTaskPlanNode[]; readonly reasons: readonly string[] } {
  let changed = false;
  const next = nodes.map((node) => {
    if (node.lane === "society" || !isSocietyFinalSynthesisNodeInTree(nodes, node)) {
      return node;
    }
    changed = true;
    return {
      ...node,
      lane: "society" as const,
    };
  });
  return {
    nodes: next,
    reasons: changed ? ["society final lane repair"] : [],
  };
}

export function insertBeforeFirstFinalSynthesis(
  nodes: readonly ChatTaskPlanNode[],
  node: ChatTaskPlanNode,
): ChatTaskPlanNode[] {
  const finalIndex = nodes.findIndex((entry) => isFinalSynthesisNodeInTree(nodes, entry));
  if (finalIndex < 0) {
    return [...nodes, node];
  }
  return [
    ...nodes.slice(0, finalIndex),
    node,
    ...nodes.slice(finalIndex),
  ];
}

export function isFinalSynthesisNodeInTree(nodes: readonly ChatTaskPlanNode[], node: ChatTaskPlanNode): boolean {
  return isDirectFinalSynthesisNodeInTree(nodes, node) || isSocietyFinalSynthesisNodeInTree(nodes, node);
}

export function isDirectFinalSynthesisNodeInTree(nodes: readonly ChatTaskPlanNode[], node: ChatTaskPlanNode): boolean {
  return isDirectFinalSynthesisNode(node) && !hasNonFinalSynthesisDownstream(nodes, node.id);
}

export function isSocietyFinalSynthesisNodeInTree(nodes: readonly ChatTaskPlanNode[], node: ChatTaskPlanNode): boolean {
  return isSocietyFinalSynthesisNode(node) && !hasNonFinalSynthesisDownstream(nodes, node.id);
}

function augmentFinalSynthesisNodes(
  nodes: readonly ChatTaskPlanNode[],
  additions: FinalSynthesisEvidenceAdditions,
): { readonly nodes: ChatTaskPlanNode[]; readonly reasons: readonly string[] } {
  if (!additions.present) {
    return { nodes: [...nodes], reasons: [] };
  }
  let changed = false;
  const updated = nodes.map((node) => {
    if (!isFinalSynthesisNodeInTree(nodes, node)) {
      return node;
    }
    const objective = appendObjectiveAdditions(node.objective, additions.objectiveAdditions);
    const successCriteria = appendUnique(node.successCriteria, additions.successCriteria);
    const expectedEvidence = appendUnique(node.expectedEvidence, additions.expectedEvidence);
    const nodeChanged = objective !== node.objective ||
      successCriteria.length !== node.successCriteria.length ||
      expectedEvidence.length !== node.expectedEvidence.length;
    if (!nodeChanged) {
      return node;
    }
    changed = true;
    return {
      ...node,
      objective,
      successCriteria,
      expectedEvidence,
    };
  });
  return { nodes: updated, reasons: changed ? additions.reasons : [] };
}

function hasDirectFinalSynthesisCoverage(nodes: readonly ChatTaskPlanNode[]): boolean {
  return nodes.some((node) => isDirectFinalSynthesisNodeInTree(nodes, node));
}

function directFinalSynthesisNodeIds(nodes: readonly ChatTaskPlanNode[]): readonly string[] {
  return nodes.filter((node) => isDirectFinalSynthesisNodeInTree(nodes, node)).map((node) => node.id);
}

function hasSocietyFinalSynthesisCoverage(nodes: readonly ChatTaskPlanNode[]): boolean {
  return nodes.some((node) => isSocietyFinalSynthesisNodeInTree(nodes, node));
}

function societyFinalSynthesisDependencies(nodes: readonly ChatTaskPlanNode[]): readonly string[] {
  const dependencies: string[] = [];
  for (const node of nodes) {
    if (!isSocietyFinalSynthesisNodeInTree(nodes, node)) {
      continue;
    }
    for (const dependency of node.dependsOn) {
      if (!dependencies.includes(dependency)) {
        dependencies.push(dependency);
      }
    }
  }
  return dependencies;
}

function finalCoordinatorDependencies(nodes: readonly ChatTaskPlanNode[]): readonly string[] {
  const finalNodeIds = new Set(nodes.filter((node) => isFinalSynthesisNodeInTree(nodes, node)).map((node) => node.id));
  const dependencies = societyFinalSynthesisDependencies(nodes).filter((dependency) => !finalNodeIds.has(dependency));
  for (const terminalId of terminalNodeIds(nodes)) {
    if (!finalNodeIds.has(terminalId) && !dependencies.includes(terminalId)) {
      dependencies.push(terminalId);
    }
  }
  return dependencies;
}

function finalCoordinatorWorkDependencies(nodes: readonly ChatTaskPlanNode[]): readonly string[] {
  const dependencies: string[] = [];
  const finalNodeIds = new Set(nodes.filter((node) => isFinalSynthesisNodeInTree(nodes, node)).map((node) => node.id));
  for (const dependency of societyFinalSynthesisDependencies(nodes)) {
    if (!finalNodeIds.has(dependency) && !dependencies.includes(dependency)) {
      dependencies.push(dependency);
    }
  }
  for (const terminalId of terminalNodeIds(nodes)) {
    if (!finalNodeIds.has(terminalId) && !dependencies.includes(terminalId)) {
      dependencies.push(terminalId);
    }
  }
  return dependencies;
}

function repairDirectFinalSocietyDependencies(
  nodes: readonly ChatTaskPlanNode[],
): { readonly nodes: ChatTaskPlanNode[]; readonly reasons: readonly string[] } {
  const finalNodeIds = new Set(nodes.filter((node) => isFinalSynthesisNodeInTree(nodes, node)).map((node) => node.id));
  const societyFinalIds = new Set(nodes.filter((node) => isSocietyFinalSynthesisNodeInTree(nodes, node)).map((node) => node.id));
  if (societyFinalIds.size === 0) {
    return { nodes: [...nodes], reasons: [] };
  }

  let changed = false;
  const next = nodes.map((node) => {
    if (!isDirectFinalSynthesisNodeInTree(nodes, node)) {
      return node;
    }
    const societyDependencies = node.dependsOn.filter((dependency) => societyFinalIds.has(dependency));
    if (societyDependencies.length === 0) {
      return node;
    }
    const preservedDependencies = node.dependsOn.filter((dependency) => !societyFinalIds.has(dependency));
    const expandedDependencies = nonFinalDependenciesForFinalNodes(nodes, societyDependencies, finalNodeIds)
      .filter((dependency) =>
        dependency !== node.id &&
        !dependencyCoveredBy(nodes, preservedDependencies, dependency) &&
        !nodeDependsOn(nodes, dependency, node.id),
      );
    const dependsOn = appendUnique(preservedDependencies, expandedDependencies);
    changed = true;
    return {
      ...node,
      dependsOn,
    };
  });

  return {
    nodes: next,
    reasons: changed ? ["direct-before-society dependency repair"] : [],
  };
}

function isFinalSynthesisNode(node: ChatTaskPlanNode): boolean {
  return isDirectFinalSynthesisNode(node) || isSocietyFinalSynthesisNode(node);
}

function hasNonFinalSynthesisDownstream(nodes: readonly ChatTaskPlanNode[], nodeId: string): boolean {
  return nodes.some((node) =>
    node.id !== nodeId &&
    nodeDependsOn(nodes, node.id, nodeId) &&
    !isFinalSynthesisNode(node),
  );
}

function isDirectFinalSynthesisNode(node: ChatTaskPlanNode): boolean {
  const role = node.role.toLowerCase();
  const lane = node.lane ?? "";
  const text = [
    node.id,
    node.title,
    node.objective,
    node.role,
    node.lane,
  ].join("\n");
  return DIRECT_FINAL_SYNTHESIS_COVERAGE_PATTERNS.some((pattern) => {
    pattern.lastIndex = 0;
    return pattern.test(text) && (lane === "direct" || role === "owner");
  });
}

function isSocietyFinalSynthesisNode(node: ChatTaskPlanNode): boolean {
  const role = node.role.toLowerCase();
  if (role !== "integrator") {
    return false;
  }
  const text = [
    node.id,
    node.title,
    node.objective,
    node.role,
    node.lane,
  ].join("\n");
  return SOCIETY_FINAL_SYNTHESIS_COVERAGE_PATTERNS.some((pattern) => {
    pattern.lastIndex = 0;
    return pattern.test(text);
  });
}
