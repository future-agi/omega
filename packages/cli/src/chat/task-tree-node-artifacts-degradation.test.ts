import { describe, expect, it } from "vitest";
import {
  summarizeTaskTreeArtifactPending,
  taskTreeArtifactPendingAction,
  taskTreeArtifactPendingNoteLines,
} from "./task-tree-node-artifacts.js";

describe("task-tree artifact-only degradation summary", () => {
  it("counts merge-pending nodes and environmental blocks with the dominant reason", () => {
    const summary = summarizeTaskTreeArtifactPending([
      { state: "done" },
      { state: "merge_pending", artifactOnly: true, worktreeUnavailableReason: "not_git_workspace" },
      { state: "merge_pending", artifactOnly: true, worktreeUnavailableReason: "not_git_workspace" },
      { state: "merge_pending" },
      { state: "ready" },
    ]);

    expect(summary).toEqual({
      pendingMerge: 3,
      environmentallyBlocked: 2,
      worktreeUnavailableReason: "not_git_workspace",
    });
  });

  it("is empty for a healthy tree", () => {
    const summary = summarizeTaskTreeArtifactPending([
      { state: "done" },
      { state: "running" },
    ]);

    expect(summary).toEqual({ pendingMerge: 0, environmentallyBlocked: 0 });
    expect(taskTreeArtifactPendingNoteLines(summary)).toEqual([]);
    expect(taskTreeArtifactPendingAction(summary)).toBeUndefined();
  });

  it("stays silent for ordinary worktree merge-pending nodes (no environmental block)", () => {
    const summary = summarizeTaskTreeArtifactPending([
      { state: "merge_pending" },
    ]);

    expect(summary.pendingMerge).toBe(1);
    expect(taskTreeArtifactPendingNoteLines(summary)).toEqual([]);
    expect(taskTreeArtifactPendingAction(summary)).toBeUndefined();
  });

  it("phrases the non-git degradation honestly for operators, in two plain lines", () => {
    const lines = taskTreeArtifactPendingNoteLines({
      pendingMerge: 3,
      environmentallyBlocked: 3,
      worktreeUnavailableReason: "not_git_workspace",
    });

    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain("3 results pending merge");
    expect(lines[0]).toContain("no files written yet");
    expect(lines[1]).toContain("not a git repo");
    expect(lines[1]).toContain("git init");
    expect(lines[1]).toContain("ask directly in chat");
  });

  it("phrases other environmental reasons with the /merge-task action", () => {
    const lines = taskTreeArtifactPendingNoteLines({
      pendingMerge: 1,
      environmentallyBlocked: 1,
      worktreeUnavailableReason: "worktree_path_exists",
    });

    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain("1 result pending merge");
    expect(lines[1]).toContain("worktree_path_exists");
    expect(lines[1]).toContain("/merge-task");
  });

  it("gives receipts a model-facing action that forbids claiming delivered files", () => {
    const action = taskTreeArtifactPendingAction({
      pendingMerge: 2,
      environmentallyBlocked: 2,
      worktreeUnavailableReason: "not_git_workspace",
    });

    expect(action).toContain("2 node(s) finished artifact-only");
    expect(action).toContain("not_git_workspace");
    expect(action).toContain("NOT in the workspace");
    expect(action).toContain("git init");
  });
});
