import type { ChatTaskPlan, ChatTaskPlanNode, ChatTaskPlanTree } from "./task-tree-tool.js";
import {
  augmentCapabilityMapNode,
  augmentInspectionNode,
  capabilityMapDependencies,
  capabilityStewardNode,
  ensureRuntimeOrganCoverage,
  externalResearchNode,
  hasCapabilityMapCoverage,
  hasExternalResearchCoverage,
  inspectContextNode,
  runtimeOrganNode,
} from "./task-tree-capability-coverage.js";
import {
  capabilityMapEvidenceAdditions,
  connectorToolEvidence,
  finalSynthesisEvidenceAdditions,
  inspectionEvidenceAdditions,
  preflightAuditNeedsCapabilityMapping,
  reviewEvidenceAdditions,
  runtimeOrganEvidenceAdditions,
} from "./task-tree-evidence.js";
import {
  coordinateNode,
  ensureDirectFinalSynthesisLanes,
  ensureFinalSynthesisCoverage,
  ensureFinalSynthesisDependencyCoverage,
  ensureFinalSynthesisPair,
  ensureSocietyFinalSynthesisLanes,
  integrateEvidenceNode,
  insertBeforeFirstFinalSynthesis,
  isFinalSynthesisNodeInTree,
} from "./task-tree-final-synthesis.js";
import {
  ensureImplementationCoverage,
  implementationNode,
} from "./task-tree-implementation.js";
import {
  ensureReviewCoverage,
  reviewEvidenceNode,
} from "./task-tree-review.js";
import {
  hasEnvironmentCapability,
  hasTaskPattern,
  nodeDependsOn,
  terminalInsertedEvidenceDependencies,
  uniqueNodeId,
} from "./task-tree-graph.js";
import { taskTreeRequestConcernsOmega, type TaskTreeOmegaScope, type TaskTreePlanningIntent } from "./task-tree-planning-intent.js";
import {
  distributedComponentWorkstreamFallbackPlan,
  hasDistributedComponentWorkstreamCoverage,
  hasParallelRoadmapBenchmarkWorkstreamCoverage,
  needsDistributedComponentWorkstreams,
  needsDistributedTeamWorkflow,
  needsParallelRoadmapBenchmarkWorkstreams,
  parallelRoadmapBenchmarkFallbackPlan,
} from "./task-tree-workstreams.js";

export interface OrganismEntryFallbackPlanInput extends TaskTreeOmegaScope {
  readonly task: string;
  readonly plan: ChatTaskPlan;
  readonly planningIntent?: TaskTreePlanningIntent;
  readonly environmentSnapshot?: string;
  readonly complexitySignals?: readonly string[];
}

export function organismEntryFallbackPlan(input: OrganismEntryFallbackPlanInput, aboutOmega = input.workstreamContract !== undefined || taskTreeRequestConcernsOmega(input.task)): ChatTaskPlan {
  if (input.planningIntent !== "organism_entry") {
    return input.plan;
  }
  if (input.plan.mode === "tree") {
    return aboutOmega ? frontierLaneMixPlan(input, input.plan) : input.plan;
  }

  if (aboutOmega && needsParallelRoadmapBenchmarkWorkstreams(input)) {
    return parallelRoadmapBenchmarkFallbackPlan(input, {
      needsCapabilitySteward: needsCapabilityStewardLane(input, false),
      needsRuntimeOrgans: needsParallelRoadmapBenchmarkRuntimeOrgans(input),
    });
  }

  if (aboutOmega && needsDistributedComponentWorkstreams(input)) {
    return distributedComponentWorkstreamFallbackPlan(input, {
      needsExternalResearch: needsExternalResearchLane(input, true),
    });
  }

  const needsFrontierMix = aboutOmega && needsFrontierLaneMix(input);
  const needsCapabilitySteward = aboutOmega && needsCapabilityStewardLane(input, needsFrontierMix);
  const needsExternalResearch = needsExternalResearchLane(input, needsFrontierMix);
  const needsRuntimeOrgans = aboutOmega && needsRuntimeOrgansLane(input, needsFrontierMix);
  const needsCode = needsCodeLane(input, needsFrontierMix);
  const needsReview = needsReviewLane(input, needsFrontierMix);
  const needsDistributedTeam = needsDistributedTeamWorkflow(input);
  const needsCoordinator = needsFrontierMix || (needsStructuralRefactor(input) && needsCode);
  const inspectionEvidence = inspectionEvidenceAdditions(input);
  const finalEvidence = finalSynthesisEvidenceAdditions(input);
  const reviewEvidence = reviewEvidenceAdditions(input);

  const nodes: ChatTaskPlanNode[] = [
    inspectContextNode(input, inspectionEvidence),
  ];

  if (needsExternalResearch) {
    nodes.push(externalResearchNode(input));
  }

  if (needsCapabilitySteward) {
    nodes.push(capabilityStewardNode(input, needsExternalResearch ? ["inspect", "external-research"] : ["inspect"]));
  }

  if (needsRuntimeOrgans) {
    nodes.push(runtimeOrganNode(
      input,
      [needsCapabilitySteward ? "capabilities" : needsExternalResearch ? "external-research" : "inspect"],
    ));
  }

  const preImplementationDependencies = preImplementationEvidenceDependencies({
    needsCapabilitySteward,
    needsExternalResearch,
    needsRuntimeOrgans,
  });

  if (needsCode) {
    nodes.push(implementationNode(input, preImplementationDependencies, needsDistributedTeam));
  }

  if (needsReview) {
    nodes.push(reviewEvidenceNode(
      input,
      [needsCode ? "implement" : needsCapabilitySteward ? "capabilities" : "inspect"],
      needsDistributedTeam,
      "review",
      reviewEvidence,
    ));
  }

  const finalEvidenceDependencies = terminalEvidenceDependencies({
    needsCapabilitySteward,
    needsCode,
    needsExternalResearch,
    needsReview,
    needsRuntimeOrgans,
  });
  if (needsCoordinator) {
    nodes.push(coordinateNode(input, finalEvidenceDependencies, "coordinate", finalEvidence));
  }

  nodes.push(integrateEvidenceNode(
    input,
    needsCoordinator ? ["coordinate"] : finalEvidenceDependencies,
    "integrate",
    finalEvidence,
  ));

  return {
    mode: "tree",
    rationale:
      `Workflow routing selected organism entry; planner chose single (${input.plan.rationale}), ` +
      "so Omega created a minimal receipt-safe task tree.",
    nodes,
  };
}

function frontierLaneMixPlan(input: OrganismEntryFallbackPlanInput, plan: ChatTaskPlanTree): ChatTaskPlan {
  if (needsParallelRoadmapBenchmarkWorkstreams(input) && !hasParallelRoadmapBenchmarkWorkstreamCoverage(plan.nodes)) {
    return parallelRoadmapBenchmarkFallbackPlan(input, {
      needsCapabilitySteward: needsCapabilityStewardLane(input, false),
      needsRuntimeOrgans: needsParallelRoadmapBenchmarkRuntimeOrgans(input),
      source: "thin_tree",
    });
  }

  if (needsDistributedComponentWorkstreams(input) && !hasDistributedComponentWorkstreamCoverage(plan.nodes)) {
    return distributedComponentWorkstreamFallbackPlan(input, {
      needsExternalResearch: needsExternalResearchLane(input, true),
      source: "thin_tree",
    });
  }

  const needsFrontierMix = needsFrontierLaneMix(input);
  const inspectionEvidence = inspectionEvidenceAdditions(input);
  const capabilityEvidence = capabilityMapEvidenceAdditions(input);
  const runtimeEvidence = runtimeOrganEvidenceAdditions(input);
  const finalEvidence = finalSynthesisEvidenceAdditions(input);
  const reviewEvidence = reviewEvidenceAdditions(input);
  const needsConnectorCapabilityMap = connectorToolEvidence(input).present;
  const needsEnvironmentCapabilityMap = needsCapabilityMapFromEnvironment(input) || capabilityEvidence.present;
  if (!needsFrontierMix &&
    !needsEnvironmentCapabilityMap &&
    !inspectionEvidence.present &&
    !finalEvidence.present &&
    !reviewEvidence.present) {
    return plan;
  }

  let nodes = [...plan.nodes];
  const added: string[] = [];
  const insertedEvidenceIds: string[] = [];
  const inspectionCoverage = augmentInspectionNode(nodes, inspectionEvidence);
  nodes = inspectionCoverage.nodes;
  added.push(...inspectionCoverage.reasons);

  const directFinalLaneCoverage = ensureDirectFinalSynthesisLanes(nodes);
  nodes = directFinalLaneCoverage.nodes;
  added.push(...directFinalLaneCoverage.reasons);
  const societyFinalLaneCoverage = ensureSocietyFinalSynthesisLanes(nodes);
  nodes = societyFinalLaneCoverage.nodes;
  added.push(...societyFinalLaneCoverage.reasons);

  if (needsExternalResearchLane(input, needsFrontierMix) && !hasExternalResearchCoverage(nodes) && nodes.length < 8) {
    const id = uniqueNodeId(nodes, "external-research");
    nodes = insertBeforeFirstFinalSynthesis(nodes, externalResearchNode(input, id));
    insertedEvidenceIds.push(id);
    added.push("external research");
  }

  if (needsEnvironmentCapabilityMap && !hasCapabilityMapCoverage(nodes) && nodes.length < 8) {
    const id = uniqueNodeId(nodes, "capabilities");
    nodes = insertBeforeFirstFinalSynthesis(
      nodes,
      capabilityStewardNode(input, capabilityMapDependencies(nodes), id, capabilityEvidence),
    );
    insertedEvidenceIds.push(id);
    added.push("capability map");
  } else if (hasCapabilityMapCoverage(nodes)) {
    const augmented = augmentCapabilityMapNode(nodes, capabilityEvidence);
    nodes = augmented.nodes;
    added.push(...augmented.reasons);
  }

  const runtimeCoverage = ensureRuntimeOrganCoverage(
    input,
    nodes,
    needsRuntimeOrgansLane(input, needsFrontierMix),
    runtimeEvidence,
  );
  nodes = runtimeCoverage.nodes;
  insertedEvidenceIds.push(...runtimeCoverage.insertedNodeIds);
  added.push(...runtimeCoverage.reasons);

  const workEvidenceCoverage = ensureWorkNodesDependOnEvidence(nodes, insertedEvidenceIds);
  nodes = workEvidenceCoverage.nodes;
  added.push(...workEvidenceCoverage.reasons);

  const implementationCoverage = ensureImplementationCoverage(input, nodes, {
    needsImplementation: needsCodeLane(input, needsFrontierMix),
    needsDistributedTeam: needsDistributedTeamWorkflow(input),
  });
  nodes = implementationCoverage.nodes;
  added.push(...implementationCoverage.reasons);

  const reviewCoverage = ensureReviewCoverage(input, nodes, reviewEvidence, {
    needsReview: needsReviewLane(input, needsFrontierMix),
    needsDistributedTeam: needsDistributedTeamWorkflow(input),
  });
  nodes = reviewCoverage.nodes;
  added.push(...reviewCoverage.reasons);

  const finalCoverage = ensureFinalSynthesisCoverage(input, nodes, finalEvidence);
  nodes = finalCoverage.nodes;
  added.push(...finalCoverage.reasons);

  const finalDependencyCoverage = ensureFinalSynthesisDependencyCoverage(nodes, insertedEvidenceIds);
  nodes = finalDependencyCoverage.nodes;
  added.push(...finalDependencyCoverage.reasons);

  if (!needsFrontierMix) {
    if (added.length === 0) {
      return plan;
    }
    return {
      ...plan,
      rationale:
        `${plan.rationale} Omega added ${added.join(" and ")} coverage for ` +
        `${needsConnectorCapabilityMap ? "connector app-tool" : "environment capability"} planning evidence.`,
      nodes,
    };
  }

  const terminalCoverage = ensureFinalSynthesisPair(input, nodes, finalEvidence, {
    directReason: "direct coordinator",
    societyReason: "society integration",
  });
  nodes = terminalCoverage.nodes;
  added.push(...terminalCoverage.reasons);

  if (added.length === 0) {
    return plan;
  }

  return {
    ...plan,
    rationale:
      `${plan.rationale} Omega added ${added.join(" and ")} node coverage for frontier organism-entry lane mix.`,
    nodes,
  };
}

function needsCapabilityStewardLane(input: OrganismEntryFallbackPlanInput, needsFrontierMix: boolean): boolean {
  return hasComplexitySignal({
    complexitySignals: input.complexitySignals,
    patterns: [
      /^local feature\/component inventory$/iu,
      /^parallel roadmap and benchmark workstreams$/iu,
      /^handoff\/documentation package$/iu,
      /^memory, tool, mcp, platform, or society integration$/iu,
      /^onboarding\/setup flow integration$/iu,
      /^external coding bridge repair$/iu,
      /^RSI or recursive self-improvement loop work$/iu,
      /^minimum viable organism blueprint$/iu,
      /^terminal chat\/TUI layer inventory$/iu,
      /^frontier autonomous chat-system work$/iu,
    ],
  }) || hasEnvironmentCapability({
    environmentSnapshot: input.environmentSnapshot,
    patterns: [
      /available omega capability stack/iu,
      /task-tree orchestration/iu,
      /society\/direct synthesis/iu,
      /\bmemory\b/iu,
      /external research/iu,
      /organism control plane/iu,
      /\borganism_status\b/iu,
      /latest workflow organism evidence/iu,
      /tool discovery and mcp\/platform/iu,
      /connector app tools/iu,
      /framework\/tool-forge organs/iu,
      /realtime\/session continuity/iu,
    ],
  }) || preflightAuditNeedsCapabilityMapping(input) || needsFrontierMix;
}

function needsExternalResearchLane(input: OrganismEntryFallbackPlanInput, needsFrontierMix: boolean): boolean {
  if (prefersLocalEvidence(input)) {
    return false;
  }
  return hasEnvironmentCapability({
    environmentSnapshot: input.environmentSnapshot,
    patterns: [/external research/iu],
  }) && (needsFrontierMix || hasComplexitySignal({
    complexitySignals: input.complexitySignals,
    patterns: [/^research plus coding$/iu],
  }) || hasTaskPattern(input.task, /\b(current|latest|external|research|online|web|docs|papers?|benchmark|up[- ]?to[- ]?date)\b/iu));
}

function prefersLocalEvidence(input: OrganismEntryFallbackPlanInput): boolean {
  const isInventory = hasComplexitySignal({
    complexitySignals: input.complexitySignals,
    patterns: [/^local feature\/component inventory$/iu],
  }) || hasTaskPattern(input.task, /\b(features?|components?|modules?|capabilit(?:y|ies)|codebase|repo|repository)\b/iu);
  const isOnboardingSetup = hasComplexitySignal({
    complexitySignals: input.complexitySignals,
    patterns: [/^onboarding\/setup flow integration$/iu],
  }) || hasTaskPattern(input.task, /\b(onboarding|setup flow|setup wizard|terminal setup|getstarted|quick[- ]?start|provider setup|model picker|guided setup)\b/iu);
  const isHandoffDocs = hasComplexitySignal({
    complexitySignals: input.complexitySignals,
    patterns: [/^handoff\/documentation package$/iu],
  }) || (
    hasTaskPattern(input.task, /\b(handoff|handover|handoff doc|handover doc|doc links?|links of docs?|documentation package)\b/iu) &&
    hasTaskPattern(input.task, /\b(engineers?|continue|complete|kept|keeping|editing|docs?|documentation)\b/iu)
  );
  const isDistributedTeam = needsDistributedTeamWorkflow(input);
  if (!isInventory && !isOnboardingSetup && !isHandoffDocs && !isDistributedTeam) {
    return false;
  }
  if (!isHandoffDocs && !isDistributedTeam && !hasTaskPattern(input.task, /\b(local(?:ly)?|local docs?|codebase|repo|repository|existing|built|added|their code|roadmap)\b/iu)) {
    return false;
  }
  return !hasTaskPattern(input.task, /\b(current|latest|external|online|web|internet|papers?|benchmark|up[- ]?to[- ]?date|claude code|research online)\b/iu);
}

function needsRuntimeOrgansLane(input: OrganismEntryFallbackPlanInput, needsFrontierMix: boolean): boolean {
  return hasEnvironmentCapability({
    environmentSnapshot: input.environmentSnapshot,
    patterns: [/framework\/tool-forge organs/iu, /realtime\/session continuity/iu],
  }) && (needsFrontierMix || hasComplexitySignal({
    complexitySignals: input.complexitySignals,
    patterns: [
      /^memory, tool, mcp, platform, or society integration$/iu,
      /^local feature\/component inventory$/iu,
      /^handoff\/documentation package$/iu,
      /^onboarding\/setup flow integration$/iu,
      /^external coding bridge repair$/iu,
      /^RSI or recursive self-improvement loop work$/iu,
      /^terminal chat\/TUI layer inventory$/iu,
    ],
  }) || needsStructuralRefactor(input) || hasTaskPattern(input.task, /\b(framework|forge|tool[- ]?forge|realtime|session|continuity|rsi|recursive[- ]?self[- ]?improvement|self[- ]?improv(?:e|ement|ing)|all components?|all features?|wire|integrat|tui|terminal chat|chat layer)\b/iu));
}

function needsParallelRoadmapBenchmarkRuntimeOrgans(input: OrganismEntryFallbackPlanInput): boolean {
  return runtimeOrganEvidenceAdditions(input).present || needsRuntimeOrgansLane(input, false);
}

function needsCodeLane(input: OrganismEntryFallbackPlanInput, needsFrontierMix: boolean): boolean {
  return hasComplexitySignal({
    complexitySignals: input.complexitySignals,
    patterns: [
      /^research plus coding$/iu,
      /^multi-file or cross-component implementation$/iu,
      /^onboarding\/setup flow integration$/iu,
      /^external coding bridge repair$/iu,
      /^frontier autonomous chat-system work$/iu,
      /^distributed subagent team\/worktree workflow$/iu,
    ],
  }) || needsDistributedTeamWorkflow(input) || needsStructuralRefactor(input) || needsFrontierMix;
}

function needsReviewLane(input: OrganismEntryFallbackPlanInput, needsFrontierMix: boolean): boolean {
  return hasComplexitySignal({
    complexitySignals: input.complexitySignals,
    patterns: [
      /^tests, verification, or review$/iu,
      /^long-running or safety-gated work$/iu,
      /^onboarding\/setup flow integration$/iu,
      /^external coding bridge repair$/iu,
      /^frontier autonomous chat-system work$/iu,
      /^distributed subagent team\/worktree workflow$/iu,
    ],
  }) || needsDistributedTeamWorkflow(input) || needsStructuralRefactor(input) || needsFrontierMix;
}

function hasComplexitySignal(input: {
  readonly complexitySignals: readonly string[] | undefined;
  readonly patterns: readonly RegExp[];
}): boolean {
  const signals = input.complexitySignals ?? [];
  return signals.some((signal) => input.patterns.some((pattern) => {
    pattern.lastIndex = 0;
    return pattern.test(signal);
  }));
}

function needsCapabilityMapFromEnvironment(input: OrganismEntryFallbackPlanInput): boolean {
  return hasEnvironmentCapability({
    environmentSnapshot: input.environmentSnapshot,
    patterns: [
      /organism control plane/iu,
      /\borganism_status\b/iu,
      /available omega capability stack/iu,
      /task-tree orchestration/iu,
      /society\/direct synthesis/iu,
      /\bmemory\b/iu,
      /external research/iu,
      /tool discovery and mcp\/platform/iu,
      /connector app tools/iu,
      /latest workflow organism evidence/iu,
      /framework\/tool-forge organs/iu,
      /realtime\/session continuity/iu,
    ],
  });
}

function terminalEvidenceDependencies(input: {
  readonly needsCapabilitySteward: boolean;
  readonly needsCode: boolean;
  readonly needsExternalResearch: boolean;
  readonly needsReview: boolean;
  readonly needsRuntimeOrgans: boolean;
}): readonly string[] {
  if (input.needsReview) {
    return ["review"];
  }
  if (input.needsCode) {
    return ["implement"];
  }
  if (input.needsRuntimeOrgans) {
    return ["runtime-organs"];
  }
  if (input.needsCapabilitySteward) {
    return ["capabilities"];
  }
  if (input.needsExternalResearch) {
    return ["inspect", "external-research"];
  }
  return ["inspect"];
}

function preImplementationEvidenceDependencies(input: {
  readonly needsCapabilitySteward: boolean;
  readonly needsExternalResearch: boolean;
  readonly needsRuntimeOrgans: boolean;
}): readonly string[] {
  if (input.needsRuntimeOrgans) {
    return ["runtime-organs"];
  }
  if (input.needsCapabilitySteward) {
    return ["capabilities"];
  }
  if (input.needsExternalResearch) {
    return ["inspect", "external-research"];
  }
  return ["inspect"];
}

function needsFrontierLaneMix(input: OrganismEntryFallbackPlanInput): boolean {
  return hasComplexitySignal({
    complexitySignals: input.complexitySignals,
    patterns: [
      /^frontier autonomous chat-system work$/iu,
      /^distributed subagent team\/worktree workflow$/iu,
      /^external coding bridge repair$/iu,
    ],
  }) || needsDistributedTeamWorkflow(input) || hasTaskPattern(input.task, /\b(chat[- ]?os|full capabilit(?:y|ies)|all features?|all components?|any task|better than|5[- ]?years? ahead|five[- ]?years? ahead|frontier|next[- ]?gen|claude code|claw[- ]?bot|external coding|agent bridge|mcp bridge)\b/iu);
}

function needsStructuralRefactor(input: OrganismEntryFallbackPlanInput): boolean {
  const hasImplementationSignal = hasComplexitySignal({
    complexitySignals: input.complexitySignals,
    patterns: [/^multi-file or cross-component implementation$/iu],
  });
  if (!hasImplementationSignal && !hasTaskPattern(input.task, /\b(refactor|split|folder|directory|multiple files?|reusable|monolith(?:ic)?|monotytic|break(?:ing)?\s+(?:it\s+)?(?:into|up)|modulari[sz]e|componenti[sz]e)\b/iu)) {
    return false;
  }
  return hasTaskPattern(input.task, /\b(refactor|split|folder|directory|multiple files?|reusable|monolith(?:ic)?|monotytic|break(?:ing)?\s+(?:it\s+)?(?:into|up)|modulari[sz]e|componenti[sz]e|chat[- ]?command)\b/iu);
}

function ensureWorkNodesDependOnEvidence(
  nodes: readonly ChatTaskPlanNode[],
  insertedEvidenceIds: readonly string[],
): { readonly nodes: ChatTaskPlanNode[]; readonly reasons: readonly string[] } {
  const prerequisites = terminalInsertedEvidenceDependencies(nodes, insertedEvidenceIds);
  if (prerequisites.length === 0) {
    return { nodes: [...nodes], reasons: [] };
  }
  let changed = false;
  const next = nodes.map((node) => {
    if (!isBackgroundWorkNode(nodes, node)) {
      return node;
    }
    const safePrerequisites = prerequisites.filter((dependency) =>
      dependency !== node.id &&
      !node.dependsOn.includes(dependency) &&
      !nodeDependsOn(nodes, dependency, node.id),
    );
    if (safePrerequisites.length === 0) {
      return node;
    }
    changed = true;
    return {
      ...node,
      dependsOn: [...node.dependsOn, ...safePrerequisites],
    };
  });
  return {
    nodes: next,
    reasons: changed ? ["work evidence dependencies"] : [],
  };
}

function isBackgroundWorkNode(nodes: readonly ChatTaskPlanNode[], node: ChatTaskPlanNode): boolean {
  return (node.lane === "coder" || node.role === "coder" || node.role === "reviewer") &&
    !isFinalSynthesisNodeInTree(nodes, node);
}
