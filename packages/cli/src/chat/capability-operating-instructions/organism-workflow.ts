import type { CapabilityInstructionInput } from "./types.js";
import { ORGANISM_WORKFLOW_COMPLEXITY_SIGNALS } from "../organism-workflow-choice.js";
import { omegaTaskDistributionInventory } from "../task-distribution-catalog.js";
import { omegaTaskTreeCoreInventory } from "../task-tree-core-catalog.js";

export function organismWorkflowPolicyInstructions(input: CapabilityInstructionInput): readonly string[] {
  const { names } = input;
  const taskTree = omegaTaskTreeCoreInventory(names);
  const distribution = omegaTaskDistributionInventory(names);
  const hasRun = taskTree.organismEntrypoints.includes("run_task_tree");
  const hasDispatchDrive = taskTree.organismEntrypoints.includes("dispatch_task_tree") &&
    taskTree.organismEntrypoints.includes("drive_task_tree");
  const hasAnyOrganismTool =
    hasRun ||
    hasDispatchDrive ||
    distribution.society.tools.includes("delegate_to_society") ||
    distribution.background.tools.includes("start_background_task") ||
    distribution.direct.tools.includes("run_task_tree_direct") ||
    distribution.society.tools.includes("run_task_tree_elastic") ||
    distribution.society.tools.includes("run_task_tree_society");
  if (!hasAnyOrganismTool) {
    return [];
  }

  const lines = [
    "Workflow choice rubric: stay direct for simple factual/conversational turns, clarifying questions, " +
    "one-step edits, and single read-only lookups; do not create task trees just to answer small questions.",
  ];

  if (hasRun) {
    lines.push(
      "Use the organism path by calling `run_task_tree` first when the user task has two or more organism " +
      `signals (${ORGANISM_WORKFLOW_COMPLEXITY_SIGNALS.join("; ")}), or when the user explicitly asks for ` +
      "the full Omega organism/society/background workflow.",
    );
  } else if (hasDispatchDrive) {
    lines.push(
      "Use the organism path by calling `dispatch_task_tree` first, then `drive_task_tree`, when the user task " +
      `has two or more organism signals (${ORGANISM_WORKFLOW_COMPLEXITY_SIGNALS.join("; ")}), or when the user ` +
      "explicitly asks for the full Omega organism/society/background workflow.",
    );
  }

  if (hasRun || hasDispatchDrive) {
    lines.push(
      "For organism-path calls, pass the original user objective unchanged, include concise `complexitySignals` " +
      "from the detected signals, and add an `environmentSnapshot` only when local context is already known; do " +
      "not manually simulate tree/society/background orchestration in prose.",
    );
    lines.push(
      "Only a request about Omega itself (its organism, chat-OS capabilities or, in Omega's own repository, a module named as a path, a hyphenated module name or 'the <name> package') gets " +
      "Omega's organism-entry workstream contract, which the turn's routing note and the organism-entry planner add. " +
      "Pass any other request's objective " +
      "unchanged, so the plan follows the user's own steps and adds no Omega capability-map or workstream nodes.",
    );
    lines.push(
      "After organism-path tools run, ground the answer in receipts, background artifacts, memory/tool results, " +
      "task-tree status, `laneMix`, and `organCoverage` when present; say what is done, running, blocked, unmerged, " +
      "missing three-lane organism coverage, or missing full-stack organ coverage instead of claiming unsupported completion.",
    );
    lines.push(
      "When the user asks for subagents, teams, isolated worktrees, or incremental mergeable pieces, use task-tree " +
      "background lanes for the small goals and keep merge-review evidence explicit; do not claim worktree output is merged.",
    );
  }

  return lines;
}

export function taskTreePlannerWorkflowRubric(): readonly string[] {
  return [
    "Planner workflow rubric:",
    "Use mode \"single\" for simple factual/conversational turns, clarifying questions, one-step edits, or a single ordinary tool call.",
    "Use mode \"tree\" only when the task crosses two or more organism signals: " +
      ORGANISM_WORKFLOW_COMPLEXITY_SIGNALS.join("; ") + ".",
    "When tree mode is justified, prefer researcher/coder background lanes for independent evidence or implementation, " +
      "prefer direct nodes for receipt-visible owner coordination, and prefer society nodes for synthesis, critique, memory stewardship, and integration.",
    "For distributed subagent/team/worktree requests, model small goals as background researcher/coder nodes and keep merge-review evidence explicit.",
  ];
}

export { ORGANISM_WORKFLOW_COMPLEXITY_SIGNALS };
