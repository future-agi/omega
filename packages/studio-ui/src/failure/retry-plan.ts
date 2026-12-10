// "Retry this step" (STUDIO-10X §6.9, calm rule 13): one concern, pure. Which checkpoint the retry replays from (the
// one before the failed step, so every earlier step is reused), and the one line the card shows under the button
// before anything runs, built only from the server's dry run: what is reused, what runs again, what asks again, and
// what a retry cannot undo. Nothing is created until the person presses the button.

import type { StudioCheckpoint, StudioForkPlan } from "@omega/studio-protocol/client";

/**
 * What a retry asked for while its plan was not yet in (Add a model got a key before the dry run answered) does now:
 * `run` once the plan is ready and nothing is starting, `drop` when the plan was refused (the card says why), else `wait`.
 * So a key given from the card always ends in the step running again, never in a sheet that closed and nothing after.
 */
export function pendingRetry(pending: boolean, plan: "loading" | "ready" | "refused" | "unavailable", busy: boolean): "run" | "wait" | "drop" | "none" {
  if (!pending) return "none";
  if (plan === "refused" || plan === "unavailable") return "drop";
  return plan === "ready" && !busy ? "run" : "wait";
}

/** The checkpoint before `nodeId`'s failed step: the newest after-step checkpoint that was about to run it. */
export function retryCheckpoint(checkpoints: readonly StudioCheckpoint[], nodeId: string): StudioCheckpoint | undefined {
  const before = checkpoints.filter((checkpoint) => checkpoint.phase === "after_superstep" && checkpoint.nextNodeIds.includes(nodeId)).at(-1);
  return before ?? checkpoints.filter((checkpoint) => checkpoint.phase === "failed").at(-1);
}

/**
 * The retry runs your new code: the dry run reports drift, and every step it names as changed is one the retry runs
 * again. A changed step the retry reuses (it is earlier than the failed one) keeps its old result, so the button does
 * not promise new code then; the plan line still says the code changed.
 */
export function retriesNewCode(plan: StudioForkPlan): boolean {
  return plan.drift.status === "warn" && plan.drift.nodeIds.length > 0 && plan.drift.nodeIds.every((id) => plan.willRun.includes(id));
}

const list = (names: readonly string[]) => names.length <= 1 ? names.join("")
  : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;

/**
 * "Reuses Look up order and Draft reply (no new model calls). Runs Sync to CRM again, then can run Answer. Not undone:
 * outside services, sandbox files, memory." Names are the nodes' words (`title`), never ids.
 */
export function retryPlanLine(plan: StudioForkPlan, title: (nodeId: string) => string, hidden: ReadonlySet<string> = new Set(["input"])): string {
  const reused = plan.inheritedNodeIds.filter((id) => !hidden.has(id)).map(title);
  const first = plan.frontier.map(title);
  const after = plan.willRun.filter((id) => !plan.frontier.includes(id)).map(title);
  const asked = [...new Set(plan.droppedDecisions.flatMap((item) => (item.nodeId === null ? [] : [title(item.nodeId)])))];
  const parts = [
    ...(reused.length === 0 ? [] : [`Reuses ${list(reused)} (no new calls for ${reused.length === 1 ? "it" : "them"}).`]),
    first.length === 0 ? "Nothing runs: the turn ends at this step." : `Runs ${list(first)} again${after.length === 0 ? "" : `, then can run ${list(after)}`}.`,
    ...(asked.length === 0 ? [] : [`Asks you again at ${list(asked)}.`]),
    ...(plan.drift.status === "warn" ? [`Your code changed since this turn${plan.drift.reason === null ? "" : ` (${plan.drift.reason})`}.`] : []),
    `Not undone: ${plan.notRewound.filter((item) => item !== "model sampling").join(", ")}.`
  ];
  return parts.join(" ");
}
