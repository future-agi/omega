import type { ChatTaskPlanNode } from "./task-tree-tool.js";
import {
  insertBeforeFirstFinalSynthesis,
  isFinalSynthesisNodeInTree,
} from "./task-tree-final-synthesis.js";
import {
  nodeMatchesText,
  terminalNodeIds,
  uniqueNodeId,
} from "./task-tree-graph.js";

interface ImplementationInput {
  readonly task: string;
}

const REVIEW_TEXT_PATTERNS: readonly RegExp[] = [
  /^review$/imu,
  /^reviewer$/imu,
  /\breview\b/iu,
  /\bmerge-review\b/iu,
  /\bverification evidence\b/iu,
  /\bunsupported completion claims\b/iu,
];

export function implementationNode(
  input: ImplementationInput,
  dependsOn: readonly string[],
  needsDistributedTeam: boolean,
  id = "implement",
): ChatTaskPlanNode {
  return {
    id,
    title: "Implement focused change",
    objective: needsDistributedTeam
      ? `Implement or delegate isolated-worktree subagent/coder slices for: ${input.task}`
      : `Implement the smallest safe change needed for: ${input.task}`,
    role: "coder",
    lane: "coder",
    dependsOn,
    successCriteria: needsDistributedTeam
      ? ["Each coder/team slice is scoped, reviewable, and kept behind merge-review evidence."]
      : ["The change is scoped, reusable, and covered by focused verification."],
    expectedEvidence: needsDistributedTeam
      ? ["isolated worktree/background artifact and merge-review handle"]
      : ["diff summary and focused test output"],
  };
}

export function ensureImplementationCoverage(
  input: ImplementationInput,
  nodes: readonly ChatTaskPlanNode[],
  options: {
    readonly needsImplementation: boolean;
    readonly needsDistributedTeam: boolean;
  },
): { readonly nodes: ChatTaskPlanNode[]; readonly reasons: readonly string[] } {
  if (
    !options.needsImplementation ||
    hasImplementationCoverage(nodes) ||
    hasFinalSynthesisCoverage(nodes)
  ) {
    return { nodes: [...nodes], reasons: [] };
  }
  const id = uniqueNodeId(nodes, "implement");
  return {
    nodes: insertBeforeFirstFinalSynthesis(
      nodes,
      implementationNode(
        input,
        implementationDependencies(nodes),
        options.needsDistributedTeam,
        id,
      ),
    ),
    reasons: ["implementation coverage"],
  };
}

function hasImplementationCoverage(nodes: readonly ChatTaskPlanNode[]): boolean {
  return nodes.some((node) => {
    if (isFinalSynthesisNodeInTree(nodes, node) || node.role === "reviewer") {
      return false;
    }
    return node.role === "coder" || node.lane === "coder";
  });
}

function hasFinalSynthesisCoverage(nodes: readonly ChatTaskPlanNode[]): boolean {
  return nodes.some((node) => isFinalSynthesisNodeInTree(nodes, node));
}

function implementationDependencies(nodes: readonly ChatTaskPlanNode[]): readonly string[] {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const finalNodeIds = new Set(nodes.filter((node) => isFinalSynthesisNodeInTree(nodes, node)).map((node) => node.id));
  const dependencies = terminalNodeIds(nodes).filter((id) => {
    const node = byId.get(id);
    return node !== undefined &&
      !finalNodeIds.has(id) &&
      node.role !== "reviewer" &&
      !nodeMatchesText(node, REVIEW_TEXT_PATTERNS);
  });
  if (dependencies.length > 0) {
    return dependencies;
  }
  const nonFinalNodeIds = nodes
    .filter((node) => !finalNodeIds.has(node.id))
    .map((node) => node.id);
  return nonFinalNodeIds.length > 0 ? nonFinalNodeIds : terminalNodeIds(nodes);
}
