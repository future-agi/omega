import type { ChatWorkflowTurnReceipt } from "../workflow-turn-receipt.js";
import {
  summarizeWorkflowMemberTools,
  workflowMemberToolSummaryHasFailures,
} from "../workflow-member-tools.js";
import { formatWorkflowTaskTreeLaneMixHudLabel } from "../workflow-lane-mix.js";
import {
  workflowOrganismPreflightAuditIssue,
} from "../workflow-organism-summary.js";
import {
  workflowOperatorActionSummary,
} from "../workflow-operator-actions.js";
import { workflowRouteReadinessSummary } from "./workflow-route-readiness.js";
import {
  workflowTaskTreeProgressLabel,
  workflowTaskTreeSettled,
  workflowTaskTreeSinglePath,
} from "../workflow-task-tree-state.js";

export type TuiWorkflowReceiptChipTone = "muted" | "warn" | "highlight";

/** The chip label for a PLAIN direct turn where nothing extra ran (no agents, plan, tools, operator
 *  action, or warn state). This exact label is the "nothing to report" sentinel — every other outcome
 *  produces "done · …" / "in progress · …" / "needs …". Shared so the notability gate can't drift. */
export const WORKFLOW_RECEIPT_DONE_LABEL = "done";

export interface TuiWorkflowReceiptChip {
  readonly label: string;
  readonly tone: TuiWorkflowReceiptChipTone;
}

/**
 * The settled "how did the last turn run" chip. Plain words only: a normal turn is "done", team
 * turns count agents, planned turns say "planned tasks". Route taxonomy, tool ids, signal counts,
 * and organ/lane coverage stay behind `/route last --json` and the verbose run report — never here.
 */
export function workflowReceiptHudChip(receipt: ChatWorkflowTurnReceipt): TuiWorkflowReceiptChip {
  const preflightIssue = workflowOrganismPreflightAuditIssue(receipt);
  if (preflightIssue !== undefined) {
    return {
      // Not "done" — the setup check FAILED. Lead with the honest state + the one command that
      // diagnoses it, instead of internal audit prose.
      label: "needs setup · run /doctor",
      tone: "warn",
    };
  }

  const taskTree = receipt.execution.taskTree;
  // OMEGA-QA-038 — a task tree that was DECLINED at the approval gate, or that failed, is a terminal
  // non-success. It used to fall through to the `toolCalled` branch below and render
  // "done · planned tasks" / "✓ planned tasks finished" — success wording for work that never ran.
  // This sits above every other branch because no later signal can make a refused action a success.
  if (taskTree.toolCalled && taskTree.ok === false) {
    return {
      label: taskTree.declined === true
        ? "declined · planned tasks were not run"
        : PLAN_NOT_COMPLETE,
      tone: "warn",
    };
  }
  const operatorAction = workflowOperatorActionSummary(receipt);
  if (operatorAction !== undefined && operatorAction.commands.length > 0) {
    return {
      // ONE next action (the first command is the primary one), not a menu of three. The state word
      // comes from how the tree actually stopped: only running lanes are "in progress".
      label: `${operatorAction.urgent ? "needs action" : workflowTaskTreeProgressLabel(taskTree)} · ${operatorAction.commands[0]}`,
      tone: "warn",
    };
  }
  if (!workflowTaskTreeSettled(taskTree) && (taskTree.expected || taskTree.toolCalled) && (taskTree.nextActions?.length ?? 0) > 0) {
    return {
      // The plan is NOT complete — it has a next step. Not "done".
      label: `${workflowTaskTreeProgressLabel(taskTree)} · plan has remaining steps`,
      tone: "warn",
    };
  }
  const routeReadiness = workflowRouteReadinessSummary(receipt);
  if (routeReadiness !== undefined) {
    return {
      label: `in progress · ${routeReadiness.readiness.nextProofCommand}`,
      tone: "warn",
    };
  }

  const society = receipt.execution.society;
  const failedAgents = society?.failedAgents ?? 0;
  if (society !== undefined && failedAgents > 0) {
    // A member that failed or timed out is not "finished", whatever its own tool runs reported.
    return {
      label: `done · ${failedAgents} of ${Math.max(society.totalAgents, failedAgents)} agents failed`,
      tone: "warn",
    };
  }

  const memberTools = summarizeWorkflowMemberTools(receipt.execution.memberTools);
  if (memberTools.length > 0) {
    const runs = memberTools.reduce((total, item) => total + item.count, 0);
    const failed = memberTools.reduce((total, item) => total + item.failed, 0);
    return {
      label: failed > 0
        ? `done · ${runs} agent tool run${runs === 1 ? "" : "s"} · ${failed} failed`
        : `done · ${runs} agent tool run${runs === 1 ? "" : "s"}`,
      tone: workflowMemberToolSummaryHasFailures(memberTools) ? "warn" : "highlight",
    };
  }

  if (society !== undefined) {
    return {
      label: society.totalAgents > 0 ? `done · ${society.totalAgents}-agent team` : "done · agent team",
      tone: "highlight",
    };
  }

  const parallelTeams = receipt.execution.taskTree.parallelTeamExecutions;
  if (parallelTeams !== undefined && parallelTeams.length > 0) {
    const teams = parallelTeams.reduce((total, item) => total + item.parallelTeams.length, 0);
    return {
      label: `done · ${teams} team${teams === 1 ? "" : "s"}`,
      tone: "highlight",
    };
  }
  if (taskTree.organCoverage !== undefined) {
    return {
      label: "done · planned tasks",
      tone: taskTree.organCoverage.fullStackOrganCoverage ? "highlight" : "warn",
    };
  }
  if (taskTree.laneMix !== undefined) {
    return {
      label: `done · ${formatWorkflowTaskTreeLaneMixHudLabel(taskTree.laneMix)}`,
      tone: taskTree.laneMix.fullOrganismLaneMix ? "highlight" : "warn",
    };
  }
  if (workflowTaskTreeSinglePath(taskTree)) {
    // The planner chose the direct path and the turn answered itself; no planned tasks ran.
    return { label: "done · answered directly", tone: "muted" };
  }
  if (
    taskTree.expected ||
    taskTree.toolCalled ||
    receipt.execution.suggestedTool === "run_task_tree" ||
    receipt.execution.suggestedTool === "drive_task_tree"
  ) {
    return {
      // "done · plan not run yet" is self-contradictory — a not-yet-run plan isn't done.
      label: taskTree.toolCalled ? "done · planned tasks" : "plan not run yet",
      tone: taskTree.toolCalled ? "highlight" : "warn",
    };
  }

  const routeMode = receipt.routeMode === "auto" ? "direct" : receipt.routeMode;
  if (routeMode === "direct") {
    return { label: WORKFLOW_RECEIPT_DONE_LABEL, tone: "muted" };
  }
  return {
    label: routeMode === "organism" ? "done · planned tasks" : "done · agent team",
    tone: "muted",
  };
}

/**
 * Did this settled turn actually DO something worth a "how this ran" report? True for agent teams,
 * planned tasks, tool runs, operator actions, a non-direct route, or any warn/attention state. A plain
 * direct answer with nothing extra (e.g. "hello" → a one-line reply) returns FALSE — the run panel is
 * pure noise there (route auto·auto, 0 signals, plan not expected), so it should not render even under
 * `/verbose`. Reuses the chip as the single source of truth: only the plain-direct branch yields the
 * bare {@link WORKFLOW_RECEIPT_DONE_LABEL}.
 */
export function workflowReceiptIsNotable(receipt: ChatWorkflowTurnReceipt): boolean {
  return workflowReceiptHudChip(receipt).label !== WORKFLOW_RECEIPT_DONE_LABEL;
}

const PLAN_NOT_COMPLETE = "failed · planned tasks did not complete";

/** The chip's state and command in the person's words: what is open, and the one command that is for them. */
function plainNeed(label: string): string {
  // This line stands under an answer: the message did not fail, and Omega may have made itself what the agents left open.
  if (label === PLAN_NOT_COMPLETE) return "the agents did not finish their own plan";
  const open = /^(in progress|paused|stalled|blocked) · /u.exec(label)?.[1];
  if (open !== undefined) return `the plan is ${open === "in progress" ? "not finished yet" : open}`;
  if (/^done · \d+ background · /u.test(label)) return "planned tasks finished";
  return label.replace(/^needs action · (\/merge-task \S+)$/u, "background changes are ready · $1 brings them in");
}

export interface TuiWorkflowReceiptSettledLine {
  readonly label: string;
  readonly tone: TuiWorkflowReceiptChipTone;
}

/**
 * The ONE optional line shown under a settled reply. Ordinary turns (a plain answer, nothing extra
 * ran) return `undefined` — nothing renders. When agents / planned tasks / background work actually
 * ran, this returns a single plain sentence with one follow-up command.
 */
export function workflowReceiptSettledLine(receipt: ChatWorkflowTurnReceipt): TuiWorkflowReceiptSettledLine | undefined {
  const chip = workflowReceiptHudChip(receipt);
  if (chip.tone === "warn") {
    // Something needs the user (setup, a stalled plan, a failed tool) — always worth one line.
    return { label: plainNeed(chip.label), tone: "warn" };
  }

  const society = receipt.execution.society;
  if (society !== undefined) {
    const agents = society.totalAgents;
    // OMEGA-QA-047 — "9 agents finished" was printed over a fan-out in which every lane failed. The
    // agents' own tool runs are the evidence of what happened, so a run with failures reports them
    // instead of a check mark; the /verbose report lists the team and its tool errors.
    const failures = summarizeWorkflowMemberTools(receipt.execution.memberTools)
      .reduce((total, item) => total + item.failed, 0);
    if (failures > 0) {
      return {
        label: `${agents > 0 ? `${agents} agent${agents === 1 ? "" : "s"} ran` : "the agent team ran"}`
          + ` · ${failures} tool run${failures === 1 ? "" : "s"} FAILED · /verbose for the errors`,
        tone: "warn",
      };
    }
    return {
      label: agents > 0
        ? `✓ ${agents} agent${agents === 1 ? "" : "s"} finished · /verbose for details`
        : "✓ agent team finished · /verbose for details",
      tone: "muted",
    };
  }

  const memberTools = summarizeWorkflowMemberTools(receipt.execution.memberTools);
  if (memberTools.length > 0) {
    const runs = memberTools.reduce((total, item) => total + item.count, 0);
    return {
      label: `✓ agents finished · ${runs} tool run${runs === 1 ? "" : "s"} · /verbose for details`,
      tone: "muted",
    };
  }

  if (receipt.execution.taskTree.toolCalled && !workflowTaskTreeSinglePath(receipt.execution.taskTree)) {
    // OMEGA-QA-038 — belt and braces: the chip's warn branch already short-circuits above, but this
    // line must never be able to say "finished" for a tree that was declined or failed on its own.
    if (receipt.execution.taskTree.ok === false) {
      return {
        label: receipt.execution.taskTree.declined === true
          ? "⚠ declined — the planned tasks were not run · /verbose for details"
          : "⚠ the planned tasks did not complete · /verbose for details",
        tone: "warn",
      };
    }
    return { label: "✓ planned tasks finished · /verbose for details", tone: "muted" };
  }

  // A plain direct answer: no extra line under the reply.
  return undefined;
}

