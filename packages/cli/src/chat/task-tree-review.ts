import type { ChatTaskPlanNode } from "./task-tree-tool.js";
import {
  appendObjectiveAdditions,
  reviewEvidenceAdditions,
  type ReviewEvidenceAdditions,
  type TaskTreeEvidenceInput,
} from "./task-tree-evidence.js";
import { isFinalSynthesisNodeInTree, insertBeforeFirstFinalSynthesis } from "./task-tree-final-synthesis.js";
import {
  appendUnique,
  nodeMatchesText,
  terminalNodeIds,
  uniqueNodeId,
} from "./task-tree-graph.js";

interface ReviewInput extends TaskTreeEvidenceInput {
  readonly task: string;
}

const REVIEW_COVERAGE_PATTERNS: readonly RegExp[] = [
  /^review$/imu,
  /^reviewer$/imu,
  /\bReview safety and evidence\b/iu,
  /\bReview .*evidence\b/iu,
  /\bunsupported completion claims\b/iu,
  /\bverification evidence\b/iu,
  /\bmerge-review\b/iu,
];

export function reviewEvidenceNode(
  input: ReviewInput,
  dependsOn: readonly string[],
  needsDistributedTeam: boolean,
  id = "review",
  additions = reviewEvidenceAdditions(input),
): ChatTaskPlanNode {
  return {
    id,
    title: "Review safety and evidence",
    objective: (
      needsDistributedTeam
        ? `Review isolated worktree outputs, merge-review gates, verification evidence, and unsupported completion claims for: ${input.task}.`
        : `Review safety gates, verification evidence, and unsupported completion claims for: ${input.task}.`
    ) + additions.objectiveAdditions.join(""),
    role: "reviewer",
    lane: "coder",
    dependsOn,
    successCriteria: [
      ...(needsDistributedTeam
        ? ["Merge state, unmerged worktree output, test evidence, and remaining gaps are explicit."]
        : ["Safety posture, test evidence, and remaining gaps are explicit."]),
      ...additions.successCriteria,
    ],
    expectedEvidence: [
      ...(needsDistributedTeam
        ? ["merge-review receipt or explicit unmerged-worktree gap list"]
        : ["review notes, test output, or receipt-backed gap list"]),
      ...additions.expectedEvidence,
    ],
  };
}

export function ensureReviewCoverage(
  input: ReviewInput,
  nodes: readonly ChatTaskPlanNode[],
  additions: ReviewEvidenceAdditions,
  options: {
    readonly needsReview: boolean;
    readonly needsDistributedTeam: boolean;
  },
): { readonly nodes: ChatTaskPlanNode[]; readonly reasons: readonly string[] } {
  const augmented = augmentReviewNode(nodes, additions);
  if (
    !options.needsReview ||
    hasReviewCoverage(augmented.nodes) ||
    hasFinalSynthesisCoverage(augmented.nodes) ||
    !hasReviewableWork(augmented.nodes)
  ) {
    return augmented;
  }
  const reviewId = uniqueNodeId(augmented.nodes, "review");
  return {
    nodes: insertBeforeFirstFinalSynthesis(
      augmented.nodes,
      reviewEvidenceNode(
        input,
        reviewDependencies(augmented.nodes),
        options.needsDistributedTeam,
        reviewId,
        additions,
      ),
    ),
    reasons: [...augmented.reasons, "review coverage"],
  };
}

function augmentReviewNode(
  nodes: readonly ChatTaskPlanNode[],
  additions: ReviewEvidenceAdditions,
): { readonly nodes: ChatTaskPlanNode[]; readonly reasons: readonly string[] } {
  if (!additions.present) {
    return { nodes: [...nodes], reasons: [] };
  }
  let changed = false;
  const updated = nodes.map((node) => {
    if (!nodeMatchesText(node, REVIEW_COVERAGE_PATTERNS)) {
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

function hasReviewCoverage(nodes: readonly ChatTaskPlanNode[]): boolean {
  return nodes.some((node) => nodeMatchesText(node, REVIEW_COVERAGE_PATTERNS));
}

function hasFinalSynthesisCoverage(nodes: readonly ChatTaskPlanNode[]): boolean {
  return nodes.some((node) => isFinalSynthesisNodeInTree(nodes, node));
}

function hasReviewableWork(nodes: readonly ChatTaskPlanNode[]): boolean {
  return nodes.some((node) =>
    !isFinalSynthesisNodeInTree(nodes, node) &&
    (node.lane === "coder" || node.role === "coder" || node.role === "reviewer"),
  );
}

function reviewDependencies(nodes: readonly ChatTaskPlanNode[]): readonly string[] {
  const finalNodeIds = new Set(nodes.filter((node) => isFinalSynthesisNodeInTree(nodes, node)).map((node) => node.id));
  const nonFinalTerminalIds = terminalNodeIds(nodes).filter((id) => !finalNodeIds.has(id));
  if (nonFinalTerminalIds.length > 0) {
    return nonFinalTerminalIds;
  }
  return nodes
    .filter((node) => !finalNodeIds.has(node.id))
    .map((node) => node.id);
}
