import type {
  ChatBackgroundMergeReceipt,
  ChatBackgroundTask,
} from "./background-tasks.js";

export interface ChatBackgroundTaskMergeReview {
  readonly mergeRequired: true;
  readonly mergeReviewed: boolean;
  readonly mergeReceiptId?: string;
  readonly mergeReceiptStatus?: ChatBackgroundMergeReceipt["status"];
}

export function backgroundTaskMergeReview(task: ChatBackgroundTask): ChatBackgroundTaskMergeReview | undefined {
  if (task.status !== "done") {
    return undefined;
  }
  const worktree = task.artifact?.worktree ?? task.worktree;
  if (worktree === undefined) {
    // Fail-closed settlement gate (ST8gm/ST8lm follow-on): a lane that wanted file writes but was
    // ENVIRONMENTALLY blocked from an isolated worktree (e.g. `not_git_workspace`) only produced a
    // proposal — nothing landed on disk. It must not settle as plain "done"; it needs merge review.
    // By-design read-only lanes (no recorded reason) are unchanged.
    const reason = backgroundTaskWorktreeUnavailableReason(task);
    if (reason === undefined) {
      return undefined;
    }
    return mergeReviewFromReceipt(task);
  }
  // Any role that may write leaves its files in the worktree: `coder`, `writer` or a project's own. A read-only
  // lane can have a worktree too. A `coder` record without its artifact still counts.
  if (task.artifact?.scope !== "all" && task.target !== "coder") return undefined;
  return mergeReviewFromReceipt(task);
}

/** The recorded ENVIRONMENTAL worktree-unavailable reason for a lane, if any. */
export function backgroundTaskWorktreeUnavailableReason(task: ChatBackgroundTask): string | undefined {
  const reason = task.artifact?.worktreeUnavailableReason ?? task.worktreeUnavailableReason;
  return reason === undefined || reason === "read_only_agent" ? undefined : reason;
}

function mergeReviewFromReceipt(task: ChatBackgroundTask): ChatBackgroundTaskMergeReview {
  const receipt = task.artifact?.mergeReceipts?.at(-1);
  return {
    mergeRequired: true,
    mergeReviewed: receipt !== undefined,
    ...(receipt !== undefined
      ? {
          mergeReceiptId: receipt.id,
          mergeReceiptStatus: receipt.status,
        }
      : {}),
  };
}
