import { omegaRepositoryWorkspace, requestNamesOmegaRepositoryModule } from "./task-tree-omega-workspace.js";

export type TaskTreePlanningIntent = "auto" | "organism_entry";

export const OMEGA_CHAT_ORGANISM_WORKSTREAM_CONTRACT_PROTOCOL =
  "omega-chat-organism-workstream-contract/v0" as const;

export interface OrganismEntryWorkstreamContract {
  readonly protocol: typeof OMEGA_CHAT_ORGANISM_WORKSTREAM_CONTRACT_PROTOCOL;
  readonly implementation: {
    readonly concreteLaneBeforeReview: true;
    readonly reviewBeforeFinalSynthesis: true;
  };
  readonly parallelRoadmapRun: {
    readonly roadmapNodeId: "roadmap-workstream";
    readonly runStatusNodeId: "benchmark-workstream";
    readonly evidence: "run/status";
  };
  readonly distributedSubagentWorktree: {
    readonly workstreamFamilies: readonly ["roadmap/component", "memory", "runtime"];
    readonly mergeReviewRequired: true;
    readonly finalSynthesis: readonly ["direct coordination", "society integration"];
  };
  readonly safety: {
    readonly benchmarkSpecificDecompositionModules: false;
  };
}

export function parseTaskTreePlanningIntent(value: unknown): TaskTreePlanningIntent | undefined {
  return value === "organism_entry" || value === "auto" ? value : undefined;
}

export function organismEntryWorkstreamContract(): OrganismEntryWorkstreamContract {
  return {
    protocol: OMEGA_CHAT_ORGANISM_WORKSTREAM_CONTRACT_PROTOCOL,
    implementation: {
      concreteLaneBeforeReview: true,
      reviewBeforeFinalSynthesis: true,
    },
    parallelRoadmapRun: {
      roadmapNodeId: "roadmap-workstream",
      runStatusNodeId: "benchmark-workstream",
      evidence: "run/status",
    },
    distributedSubagentWorktree: {
      workstreamFamilies: ["roadmap/component", "memory", "runtime"],
      mergeReviewRequired: true,
      finalSynthesis: ["direct coordination", "society integration"],
    },
    safety: {
      benchmarkSpecificDecompositionModules: false,
    },
  };
}

/**
 * The workstream contract a value carries (any object whose `protocol` is
 * {@link OMEGA_CHAT_ORGANISM_WORKSTREAM_CONTRACT_PROTOCOL}), or `undefined`. It says nothing about whether
 * the request is about Omega: a tool call's or a receipt's contract is honoured only through
 * {@link workstreamContractForRequest}.
 */
export function parseOrganismEntryWorkstreamContract(value: unknown): OrganismEntryWorkstreamContract | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const record = value as Partial<OrganismEntryWorkstreamContract>;
  return record.protocol === OMEGA_CHAT_ORGANISM_WORKSTREAM_CONTRACT_PROTOCOL
    ? organismEntryWorkstreamContract()
    : undefined;
}

export function formatOrganismEntryWorkstreamContractSummary(
  contract: OrganismEntryWorkstreamContract,
): string {
  return [
    "workstream contract:",
    contract.implementation.concreteLaneBeforeReview ? "implementation-before-review" : "implementation-unverified",
    `${contract.parallelRoadmapRun.roadmapNodeId}+${contract.parallelRoadmapRun.runStatusNodeId}`,
    contract.distributedSubagentWorktree.workstreamFamilies.join("+"),
    contract.safety.benchmarkSpecificDecompositionModules ? "benchmark modules allowed" : "no benchmark modules",
  ].join(" ");
}

export function organismEntryWorkstreamPromptLines(): readonly string[] {
  return [
    "For frontier/full-capability chat-OS work, preserve the full organism lane mix when useful: background researcher/coder lanes for evidence or implementation, society lanes for memory/capability synthesis and integration, and direct lanes for receipt-visible coordinator decisions.",
    "For organism-entry implementation work, do not collapse concrete coder work into generic inspect/final nodes; include the concrete implementation lane before review and final synthesis.",
    "For organism-entry parallel roadmap/run requests, include a roadmap-workstream node and a benchmark-workstream node for run/status evidence, then review, direct coordination, and society integration; use normal Omega command/status evidence, not benchmark-specific decomposition modules.",
    "For organism-entry distributed subagent/worktree requests, include dedicated roadmap/component, memory, and runtime workstream nodes, then merge-review, direct coordination, and society integration.",
    "Parallel teams: a society node in your plan that depends on two or more workstream nodes runs one team per workstream, unless it is an integrator, a recommendation, or the final synthesis, which each run as one team.",
  ];
}

/**
 * What Omega tells the planner for a routed (`organism_entry`) plan.
 *
 * The workstream contract's lines (lane mix, roadmap/benchmark workstreams, distributed team families)
 * are Omega's shape for work ON Omega. They go to the planner only for a request about Omega itself:
 * `aboutOmega` (the turn's routing decided it, so the run carries Omega's workstream contract) or a
 * task that {@link taskTreeRequestConcernsOmega} says is. Any other routed task is planned from its own
 * steps. Without a `task` (a caller that has none) the contract lines are kept, as before.
 */
export function taskTreePlanningIntentPromptLines(
  intent?: TaskTreePlanningIntent,
  task?: string,
  aboutOmega = false,
): readonly string[] {
  if (intent !== "organism_entry") {
    return [];
  }
  return [
    "Planning intent: deterministic organism entry.",
    "This call was selected by Omega workflow routing before model planning. Prefer mode \"tree\" unless the task is clearly a greeting, a narrow factual lookup, a clarifying question, or malformed.",
    "Do not reject tree mode only because the provided complexity signal list has fewer than two labels; explicit organism-entry routing is already the escalation decision.",
    ...(aboutOmega || task === undefined || taskTreeRequestConcernsOmega(task)
      ? organismEntryWorkstreamPromptLines()
      : [USER_REQUEST_PLANNING_LINE]),
  ];
}

/** The planner line for a routed task that is not about Omega itself. */
export const USER_REQUEST_PLANNING_LINE =
  "This task is the user's own work, not work on Omega itself: plan only the steps the task needs, " +
  "and add no Omega capability-map, runtime-organ or workstream-contract nodes.";

/**
 * How a plan knows its request is about Omega itself when its text alone does not say so: the turn's
 * routing decided it (with the workspace, see {@link taskTreeRequestConcernsOmega}) and handed the run
 * Omega's workstream contract, which the run keeps only after checking its own task
 * ({@link workstreamContractForRequest}). A plan with the contract is planned and repaired as a request
 * about Omega.
 */
export interface TaskTreeOmegaScope {
  readonly workstreamContract?: OrganismEntryWorkstreamContract | undefined;
}

/**
 * Words that make a request about Omega itself, in any workspace: it names Omega (not omega-3 or omega-6),
 * its organism (not living organisms) or chat OS, asks for a map of the chat's own capabilities, or names
 * an `@omega/` package or an organism tool. A capability question about the chat ("what can you do?")
 * counts; a task that only USES the chat ("compare two rate limiters", "use the task tree for this")
 * does not.
 */
const OMEGA_SELF_REQUEST_PATTERNS: readonly RegExp[] = [
  /\bomega\b(?![-\s]?\d)/iu,
  /\b(?:this|your|its|omega(?:'|\u2019)?s|the\s+chat(?:'|\u2019)?s|chat|full|route)\s+organism\b(?!s)/iu,
  /\borganism[-_\s](?:route|routing|workflow|entry|status|cockpit|lanes?|mode|turn|tools?|stack|organs?|evidence|integration|readiness)\b/iu,
  /\bchat[- ]?os\b/iu,
  /\bfull[- ]?capabilit(?:y|ies)\b/iu,
  /\bcapabilit(?:y|ies)\s+(?:map|stack|inventory|coverage)\b/iu,
  /\bmap\s+(?:your|its|the\s+chat(?:'|\u2019)?s?)\s+(?:own\s+)?(?:capabilit|tools|organs|lanes)/iu,
  /\byour\s+own\s+(?:capabilities|tools|organs|lanes|modules|code)\b/iu,
  /\bwhat\s+(?:can|could)\s+you\s+do\b/iu,
  /@omega\//u,
  /\b(?:organism_status|run_task_tree|delegate_to_society|forge_tool|memory_steward)\b/u,
];

/**
 * Whether a task-tree request is about Omega itself, which is when Omega's organism-entry workstream
 * contract, its capability-steward and runtime-organ nodes and its organism status preflight apply.
 * Every other request runs the plan the planner made from the request.
 *
 * With the chat's `workspaceRoot`, a request in Omega's own repository also counts when it names the
 * repository itself or one of its modules in a code-like form (`requestNamesOmegaRepositoryModule`: a
 * path, a hyphenated module name, "the <name> package"); the same words in any other workspace are
 * about the user's own project.
 */
export function taskTreeRequestConcernsOmega(task: string, workspaceRoot?: string | undefined): boolean {
  return OMEGA_SELF_REQUEST_PATTERNS.some((pattern) => pattern.test(task)) ||
    requestNamesOmegaRepositoryModule(task, omegaRepositoryWorkspace(workspaceRoot));
}

/**
 * The workstream contract a tool call or a dispatch carries, honoured only when its own `task` is about
 * Omega itself ({@link taskTreeRequestConcernsOmega}, with the chat's `workspaceRoot`). The request
 * decides, never the caller's claim: a `{ protocol }` object on a question that is not about Omega gives
 * `undefined`, so that run is planned from its own steps and derives no parallel team.
 */
export function workstreamContractForRequest(
  value: unknown,
  task: string,
  workspaceRoot?: string | undefined,
): OrganismEntryWorkstreamContract | undefined {
  const contract = parseOrganismEntryWorkstreamContract(value);
  return contract !== undefined && taskTreeRequestConcernsOmega(task, workspaceRoot) ? contract : undefined;
}
