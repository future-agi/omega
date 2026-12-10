/**
 * One concern: given the settled node states of a task tree, summarize the artifact-only
 * degradation (results that are proposals pending merge because their lane had no writable
 * worktree) and phrase it honestly for operators and for tool receipts.
 *
 * This is the reporting half of the fail-closed completion gate (ST8gm/ST8lm follow-on): the
 * settlement gate itself lives in `background-merge-review.ts`; this module makes sure the
 * degradation is never silent.
 */

/** The minimal node shape this summary needs — structural, so any status-node projection works. */
export interface TaskTreeArtifactPendingNodeInput {
  readonly state: string;
  readonly artifactOnly?: boolean;
  readonly worktreeUnavailableReason?: string;
}

export interface TaskTreeArtifactPendingSummary {
  /** Nodes settled as merge_pending (done work whose result has not landed yet). */
  readonly pendingMerge: number;
  /** Merge-pending nodes whose lane was ENVIRONMENTALLY blocked from file writes. */
  readonly environmentallyBlocked: number;
  /** The dominant environmental reason (e.g. `not_git_workspace`), if any. */
  readonly worktreeUnavailableReason?: string;
}

export function summarizeTaskTreeArtifactPending(
  nodes: readonly TaskTreeArtifactPendingNodeInput[],
): TaskTreeArtifactPendingSummary {
  let pendingMerge = 0;
  let environmentallyBlocked = 0;
  const reasonCounts = new Map<string, number>();
  for (const node of nodes) {
    if (node.state !== "merge_pending") {
      continue;
    }
    pendingMerge += 1;
    if (node.worktreeUnavailableReason !== undefined) {
      environmentallyBlocked += 1;
      reasonCounts.set(
        node.worktreeUnavailableReason,
        (reasonCounts.get(node.worktreeUnavailableReason) ?? 0) + 1,
      );
    }
  }
  const dominantReason = [...reasonCounts.entries()].sort((left, right) => right[1] - left[1])[0]?.[0];
  return {
    pendingMerge,
    environmentallyBlocked,
    ...(dominantReason !== undefined ? { worktreeUnavailableReason: dominantReason } : {}),
  };
}

/**
 * Operator-facing note lines (≤2, plain words) for an environmentally degraded tree.
 * Empty when nothing was environmentally blocked, so healthy trees render unchanged.
 */
export function taskTreeArtifactPendingNoteLines(
  summary: TaskTreeArtifactPendingSummary,
): readonly string[] {
  if (summary.environmentallyBlocked === 0) {
    return [];
  }
  const first = `${summary.pendingMerge} result${summary.pendingMerge === 1 ? "" : "s"} pending merge — no files written yet.`;
  if (summary.worktreeUnavailableReason === "not_git_workspace") {
    return [
      first,
      "This folder is not a git repo: run `git init` to enable file writes, or ask directly in chat for simple file tasks.",
    ];
  }
  return [
    first,
    `Parallel file writes were unavailable (${summary.worktreeUnavailableReason ?? "unknown reason"}); apply each result with /merge-task.`,
  ];
}

/**
 * Model-facing next-action string for receipts when settled results were environmentally blocked
 * from file writes. Undefined when the degradation is absent.
 */
export function taskTreeArtifactPendingAction(
  summary: TaskTreeArtifactPendingSummary,
): string | undefined {
  if (summary.environmentallyBlocked === 0) {
    return undefined;
  }
  const reason = summary.worktreeUnavailableReason ?? "worktree_unavailable";
  return `${summary.environmentallyBlocked} node(s) finished artifact-only because file writes were unavailable (${reason}); ` +
    "their files are NOT in the workspace. Merge each pending result before claiming delivered files" +
    (reason === "not_git_workspace" ? ", or tell the operator to run git init and re-dispatch." : ".");
}
