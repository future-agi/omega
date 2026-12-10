import type { ChatTaskPlan, ChatTaskPlanNode } from "./task-tree-tool.js";
import {
  capabilityStewardNode,
  externalResearchNode,
  inspectContextNode,
  runtimeOrganNode,
} from "./task-tree-capability-coverage.js";
import {
  capabilityMapEvidenceAdditions,
  componentWorkstreamEvidenceAdditions,
  distributionWorkstreamEvidenceAdditions,
  finalSynthesisEvidenceAdditions,
  inspectionEvidenceAdditions,
  memoryWorkstreamEvidenceAdditions,
  reviewEvidenceAdditions,
  runtimeOrganEvidenceAdditions,
  type TaskTreeEvidenceInput,
} from "./task-tree-evidence.js";
import {
  coordinateNode,
  integrateEvidenceNode,
} from "./task-tree-final-synthesis.js";
import { hasEnvironmentCapability, hasTaskPattern, nodeMatchesText } from "./task-tree-graph.js";
import { reviewEvidenceNode } from "./task-tree-review.js";

type WorkstreamSource = "single" | "thin_tree";

interface WorkstreamInput extends TaskTreeEvidenceInput {
  readonly task: string;
  readonly plan: { readonly rationale: string };
  readonly complexitySignals?: readonly string[];
}

export function parallelRoadmapBenchmarkFallbackPlan(
  input: WorkstreamInput,
  options: {
    readonly needsCapabilitySteward: boolean;
    readonly needsRuntimeOrgans: boolean;
    readonly source?: WorkstreamSource;
  },
): ChatTaskPlan {
  const source = options.source ?? "single";
  const inspectionEvidence = inspectionEvidenceAdditions(input);
  const capabilityEvidence = capabilityMapEvidenceAdditions(input);
  const runtimeEvidence = runtimeOrganEvidenceAdditions(input);
  const reviewEvidence = reviewEvidenceAdditions(input);
  const finalEvidence = finalSynthesisEvidenceAdditions(input);
  const workstreamDependencies = options.needsRuntimeOrgans
    ? ["runtime-organs"]
    : ["inspect"];
  const reviewDependencies = [
    "roadmap-workstream",
    "benchmark-workstream",
    ...(options.needsCapabilitySteward ? ["capabilities"] : []),
    ...(options.needsRuntimeOrgans ? ["runtime-organs"] : []),
  ];
  const nodes: ChatTaskPlanNode[] = [
    {
      id: "inspect",
      title: "Inspect parallel work context",
      objective:
        `Inspect the current roadmap/docs context and benchmark or run-state context needed for: ${input.task}` +
        inspectionEvidence.objectiveAdditions.join(""),
      role: "researcher",
      lane: "researcher",
      dependsOn: [],
      successCriteria: [
        "Roadmap scope and benchmark/run-state scope are identified before work starts.",
        ...inspectionEvidence.successCriteria,
      ],
      expectedEvidence: [
        "roadmap/doc references plus benchmark/run status or failure evidence",
        ...inspectionEvidence.expectedEvidence,
      ],
    },
  ];

  if (options.needsCapabilitySteward) {
    nodes.push(capabilityStewardNode(input, ["inspect"], "capabilities", capabilityEvidence));
  }

  if (options.needsRuntimeOrgans) {
    nodes.push(runtimeOrganNode(
      input,
      [options.needsCapabilitySteward ? "capabilities" : "inspect"],
      "runtime-organs",
      runtimeEvidence,
    ));
  }

  nodes.push(
    {
      id: "roadmap-workstream",
      title: "Advance roadmap workstream",
      objective: `Advance the roadmap/docs workstream as a separate reviewable lane for: ${input.task}`,
      role: "coder",
      lane: "coder",
      dependsOn: workstreamDependencies,
      successCriteria: ["Roadmap or documentation changes are scoped, reusable, and independently reviewable."],
      expectedEvidence: ["roadmap/doc diff summary or explicit no-edit receipt"],
    },
    {
      id: "benchmark-workstream",
      title: "Advance benchmark/run workstream",
      objective:
        `Advance the benchmark or run-status workstream as a separate evidence lane for: ${input.task}. ` +
        "Use normal Omega task distribution and command evidence, not benchmark-specific decomposition modules.",
      role: "researcher",
      lane: "researcher",
      dependsOn: workstreamDependencies,
      successCriteria: ["Run progress, failure cause, parser state, or benchmark result is captured with command/status evidence."],
      expectedEvidence: ["command output, test result, status receipt, or explicit blocked reason"],
    },
    {
      id: "review",
      title: "Review parallel workstream evidence",
      objective:
        `Review roadmap and benchmark/run workstream evidence, merge readiness, and unsupported completion claims for: ${input.task}` +
        reviewEvidence.objectiveAdditions.join(""),
      role: "reviewer",
      lane: "coder",
      dependsOn: reviewDependencies,
      successCriteria: [
        "Each workstream has evidence, remaining gaps are named, and no unfinished run is claimed complete.",
        ...reviewEvidence.successCriteria,
      ],
      expectedEvidence: [
        "review notes with roadmap evidence and benchmark/run evidence",
        ...reviewEvidence.expectedEvidence,
      ],
    },
    {
      id: "coordinate",
      title: "Coordinate parallel workstreams",
      objective:
        `Make a receipt-visible final coordinator decision that combines roadmap, benchmark/run, safety, ` +
        `and task-distribution evidence for: ${input.task}` +
        finalEvidence.objectiveAdditions.join(""),
      role: "owner",
      lane: "direct",
      dependsOn: ["review"],
      successCriteria: [
        "The coordinator decision states what can proceed in parallel, what must wait, and what evidence remains missing.",
        ...finalEvidence.successCriteria,
      ],
      expectedEvidence: [
        "receipt-visible direct coordinator decision",
        ...finalEvidence.expectedEvidence,
      ],
    },
    {
      id: "integrate",
      title: "Integrate workstream evidence",
      objective:
        `Use governed society synthesis to integrate the parallel workstream evidence for: ${input.task}` +
        finalEvidence.objectiveAdditions.join(""),
      role: "integrator",
      lane: "society",
      dependsOn: ["coordinate"],
      successCriteria: [
        "The final response is grounded in both workstream receipts and does not claim unverified completion.",
        ...finalEvidence.successCriteria,
      ],
      expectedEvidence: [
        "task-tree receipt, workstream artifacts, and integration summary",
        ...finalEvidence.expectedEvidence,
      ],
    },
  );

  return {
    mode: "tree",
    rationale:
      (
        source === "thin_tree"
          ? `Workflow routing selected parallel roadmap/benchmark organism entry; planner returned a thin tree (${input.plan.rationale}), `
          : `Workflow routing selected parallel roadmap/benchmark organism entry; planner chose single (${input.plan.rationale}), `
      ) +
      "so Omega split the work into receipt-safe roadmap and benchmark/run lanes.",
    nodes,
  };
}

export function distributedComponentWorkstreamFallbackPlan(
  input: WorkstreamInput,
  options: {
    readonly needsExternalResearch: boolean;
    readonly source?: WorkstreamSource;
  },
): ChatTaskPlan {
  const source = options.source ?? "single";
  const inspectionEvidence = inspectionEvidenceAdditions(input);
  const capabilityEvidence = capabilityMapEvidenceAdditions(input);
  const distributionEvidence = distributionWorkstreamEvidenceAdditions(input);
  const componentEvidence = componentWorkstreamEvidenceAdditions(input);
  const memoryEvidence = memoryWorkstreamEvidenceAdditions(input);
  const runtimeEvidence = runtimeOrganEvidenceAdditions(input);
  const reviewEvidence = reviewEvidenceAdditions(input);
  const finalEvidence = finalSynthesisEvidenceAdditions(input);
  const planningWorkstream = distributedPlanningWorkstreamNode(input, distributionEvidence, componentEvidence);
  const workstreamIds = [
    planningWorkstream.id,
    "memory-workstream",
    "runtime-workstream",
  ];
  const nodes: ChatTaskPlanNode[] = [
    inspectContextNode(input, inspectionEvidence),
    ...(options.needsExternalResearch ? [externalResearchNode(input)] : []),
    capabilityStewardNode(
      input,
      options.needsExternalResearch ? ["inspect", "external-research"] : ["inspect"],
      "capabilities",
      capabilityEvidence,
    ),
    planningWorkstream,
    {
      id: "memory-workstream",
      title: "Advance memory workstream",
      objective:
        `Give a dedicated isolated team slice to memory, durable context, and recall/write/forget integration for: ${input.task}` +
        memoryEvidence.objectiveAdditions.join(""),
      role: "coder",
      lane: "coder",
      dependsOn: ["capabilities"],
      successCriteria: [
        "Memory-related changes or explicit no-op decisions are scoped to a reviewable workstream.",
        "Memory workstream evidence names durable-context, recall, write, forget, or transparency boundaries.",
        ...memoryEvidence.successCriteria,
      ],
      expectedEvidence: [
        "isolated memory worktree/background artifact and merge-review handle",
        "memory capability proof or explicit memory no-op rationale",
        ...memoryEvidence.expectedEvidence,
      ],
    },
    {
      id: "runtime-workstream",
      title: "Advance runtime workstream",
      objective:
        `Give a dedicated isolated team slice to framework/tool-forge, realtime, and session-continuity integration for: ${input.task}` +
        runtimeEvidence.objectiveAdditions.join(""),
      role: "coder",
      lane: "coder",
      dependsOn: ["capabilities"],
      successCriteria: [
        "Runtime, framework, realtime, or session-continuity work is scoped to a reviewable workstream.",
        ...runtimeEvidence.successCriteria,
      ],
      expectedEvidence: [
        "isolated runtime worktree/background artifact and merge-review handle",
        ...runtimeEvidence.expectedEvidence,
      ],
    },
    reviewEvidenceNode(input, workstreamIds, true, "review", reviewEvidence),
    coordinateNode(input, ["review"], "coordinate", finalEvidence),
    integrateEvidenceNode(input, ["coordinate"], "integrate", finalEvidence),
  ];

  return {
    mode: "tree",
    rationale:
      (
        source === "thin_tree"
          ? `Workflow routing selected distributed component workstreams; planner returned a thin tree (${input.plan.rationale}), `
          : `Workflow routing selected distributed component workstreams; planner chose single (${input.plan.rationale}), `
      ) +
      "so Omega split the subagent/team request into isolated roadmap/component, memory, and runtime workstreams" +
      `${options.needsExternalResearch ? " with a current external-research lane" : ""}.`,
    nodes,
  };
}

export function hasParallelRoadmapBenchmarkWorkstreamCoverage(nodes: readonly ChatTaskPlanNode[]): boolean {
  const hasRoadmapWorkstream = nodes.some((node) => nodeMatchesText(node, [
    /\broadma?p.*(?:workstream|team|lane)\b/iu,
    /\b(?:workstream|team|lane).*roadma?p\b/iu,
  ]));
  const hasBenchmarkWorkstream = nodes.some((node) => nodeMatchesText(node, [
    /\b(?:benchmark|bench|run[- ]?state|run status|parser).*(?:workstream|team|lane)\b/iu,
    /\b(?:workstream|team|lane).*(?:benchmark|bench|run[- ]?state|run status|parser)\b/iu,
  ]));
  return hasRoadmapWorkstream && hasBenchmarkWorkstream;
}

export function hasDistributedComponentWorkstreamCoverage(nodes: readonly ChatTaskPlanNode[]): boolean {
  const hasPlanningOrComponentWorkstream = nodes.some((node) => nodeMatchesText(node, [
    /\b(?:roadmap|component|distribution|planning).*(?:workstream|team|lane)\b/iu,
    /\b(?:workstream|team|lane).*(?:roadmap|component|distribution|planning)\b/iu,
  ]));
  const hasMemoryWorkstream = nodes.some((node) => nodeMatchesText(node, [
    /\bmemory.*(?:workstream|team|lane)\b/iu,
    /\b(?:workstream|team|lane).*memory\b/iu,
  ]));
  const hasRuntimeWorkstream = nodes.some((node) => nodeMatchesText(node, [
    /\b(?:runtime|framework|realtime|tool[- ]?forge).*(?:workstream|team|lane)\b/iu,
    /\b(?:workstream|team|lane).*(?:runtime|framework|realtime|tool[- ]?forge)\b/iu,
  ]));
  return hasPlanningOrComponentWorkstream && hasMemoryWorkstream && hasRuntimeWorkstream;
}

export function needsParallelRoadmapBenchmarkWorkstreams(input: WorkstreamInput): boolean {
  return hasComplexitySignal({
    complexitySignals: input.complexitySignals,
    patterns: [/^parallel roadmap and benchmark workstreams$/iu],
  }) || (
    hasTaskPattern(input.task, /\b(parallel|background|concurrent|same time|two things|2 things|workstreams?|tracks?|lanes?)\b/iu) &&
    hasTaskPattern(input.task, /\b(roadmap|roadmpa|milestone|plan|planning|docs?)\b/iu) &&
    hasTaskPattern(input.task, /\b(benchmark|benchmarks?|bench work|terminal\s+bench|run|progress|failure|parser)\b/iu)
  );
}

export function needsDistributedComponentWorkstreams(input: WorkstreamInput): boolean {
  if (!needsDistributedTeamWorkflow(input)) {
    return false;
  }
  return hasEnvironmentCapability({
    environmentSnapshot: input.environmentSnapshot,
    patterns: [
      /available omega capability stack/iu,
      /task-tree orchestration/iu,
      /society\/direct synthesis/iu,
      /\bmemory\b/iu,
      /framework\/tool-forge organs/iu,
      /realtime\/session continuity/iu,
      /component\/release audit/iu,
      /scheduling and safety/iu,
    ],
  }) || hasTaskPattern(input.task, /\b(roadmap|roadmpa|memory|realtime|framework|forge|components?|features?|tooling?|tools?|safety|society|task[- ]?distribution|incremental pieces?)\b/iu);
}

export function needsDistributedTeamWorkflow(input: WorkstreamInput): boolean {
  return hasComplexitySignal({
    complexitySignals: input.complexitySignals,
    patterns: [/^distributed subagent team\/worktree workflow$/iu],
  }) || (
    hasTaskPattern(input.task, /\b(subagents?|sub-agents?|teams?|workers?|lanes?|distributed|parallel)\b/iu) &&
    hasTaskPattern(input.task, /\b(worktrees?|git[- ]?trees?|own tree|isolated|merge|merge[- ]?review|small goals?|incremental pieces?)\b/iu)
  );
}

function distributedPlanningWorkstreamNode(
  input: WorkstreamInput,
  additions = distributionWorkstreamEvidenceAdditions(input),
  componentAdditions = componentWorkstreamEvidenceAdditions(input),
): ChatTaskPlanNode {
  const isRoadmapWork = hasTaskPattern(input.task, /\b(roadmap|roadmpa|milestone|plan|planning|documentation)\b/iu);
  if (isRoadmapWork) {
    return {
      id: "roadmap-workstream",
      title: "Advance roadmap workstream",
      objective:
        `Give a dedicated isolated team slice to roadmap, handoff, and sequencing work for: ${input.task}` +
        additions.objectiveAdditions.join(""),
      role: "coder",
      lane: "coder",
      dependsOn: ["capabilities"],
      successCriteria: [
        "Roadmap or documentation changes are scoped, reusable, and independently reviewable.",
        ...additions.successCriteria,
      ],
      expectedEvidence: [
        "isolated roadmap worktree/background artifact and merge-review handle",
        ...additions.expectedEvidence,
      ],
    };
  }
  return {
    id: "component-workstream",
    title: "Advance component workstream",
    objective:
      `Give a dedicated isolated team slice to component, tool, and safety wiring for: ${input.task}` +
      additions.objectiveAdditions.join("") +
      componentAdditions.objectiveAdditions.join(""),
    role: "coder",
    lane: "coder",
    dependsOn: ["capabilities"],
    successCriteria: [
      "Component, tooling, or safety changes are scoped, reusable, and independently reviewable.",
      ...additions.successCriteria,
      ...componentAdditions.successCriteria,
    ],
    expectedEvidence: [
      "isolated component worktree/background artifact and merge-review handle",
      ...additions.expectedEvidence,
      ...componentAdditions.expectedEvidence,
    ],
  };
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
