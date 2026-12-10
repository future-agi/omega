import { describe, expect, it } from "vitest";
import type { ChatWorkflowLaneProgress } from "../background-workflow-ref.js";

const load = () => import("./workflow-live-chip.js");

const BANNED_DISPLAY_WORDS = /\b(society|organism|task-tree|elastic|lane|signal|receipt|run_task_tree|drive_task_tree)\b/i;

const progress: ChatWorkflowLaneProgress = {
  steps: [
    { nodeId: "collect", kind: "input", state: "done" },
    { nodeId: "draft", kind: "agent", label: "Draft summary", state: "done" },
    { nodeId: "approve", kind: "approval", state: "waiting" },
    { nodeId: "check", kind: "agent", state: "pending" },
    { nodeId: "publish", kind: "output", state: "pending" },
  ],
  supersteps: 3,
  updatedAt: "2026-01-02T00:00:01.000Z",
};

describe("workflow lane progress chip", () => {
  it("workflowLaneProgressChip shows step counts while running", async () => {
    const { workflowLaneProgressChip } = await load();
    const chip = workflowLaneProgressChip({ phase: "running", progress });
    expect(chip).toEqual({ label: "workflow 2/5 steps", tone: "highlight" });
    expect(workflowLaneProgressChip({ phase: "running" })).toEqual({ label: "workflow running", tone: "highlight" });
    const failed = workflowLaneProgressChip({
      phase: "failed",
      progress: { ...progress, steps: progress.steps.map((step) => step.nodeId === "draft" ? { ...step, state: "failed" as const } : step) },
    });
    expect(failed).toEqual({ label: "workflow failed at Draft summary", tone: "warn" });
    expect(BANNED_DISPLAY_WORDS.test(chip.label)).toBe(false);
  });

  it("workflowLaneProgressChip names the approval ID and its distinct step ID", async () => {
    const { workflowLaneProgressChip } = await load();
    const chip = workflowLaneProgressChip({
      phase: "waiting",
      progress,
      approvals: [{ approvalId: "release-approval", nodeId: "approve" }],
    });
    expect(chip).toEqual({ label: "waiting for approval: release-approval (step approve)", tone: "warn" });
    expect(workflowLaneProgressChip({ phase: "waiting", progress }).tone).toBe("warn");
    expect(BANNED_DISPLAY_WORDS.test(chip.label)).toBe(false);
  });

  it("workflowLaneProgressChip omits a duplicate step ID", async () => {
    const { workflowLaneProgressChip } = await load();
    expect(workflowLaneProgressChip({
      phase: "waiting", progress, approvals: [{ approvalId: "approve", nodeId: "approve" }]
    })).toEqual({ label: "waiting for approval: approve", tone: "warn" });
  });

  it("bounds the compact approval label to 60 characters, clipping the step first", async () => {
    const { workflowLaneProgressChip } = await load();
    const withStep = workflowLaneProgressChip({
      phase: "waiting", approvals: [{ approvalId: "release-signoff", nodeId: "x".repeat(140) }]
    });
    expect(withStep.label).toBe(`waiting for approval: release-signoff (step ${"x".repeat(14)}…)`);
    const longId = workflowLaneProgressChip({
      phase: "waiting", approvals: [{ approvalId: "x".repeat(140), nodeId: "approve" }]
    });
    expect(longId.label).toBe(`waiting for approval: ${"x".repeat(37)}…`);
  });

  it("workflowLiveHudChip is unchanged", async () => {
    const { workflowLiveHudChip } = await load();
    expect(workflowLiveHudChip({ mode: "direct", label: "direct override", signalCount: 0 })).toEqual({ label: "answering", tone: "muted" });
    expect(workflowLiveHudChip({ mode: "society", label: "society", signalCount: 1 } as Parameters<typeof workflowLiveHudChip>[0]))
      .toEqual({ label: "agents working", tone: "highlight" });
    expect(workflowLiveHudChip({ mode: "organism", label: "organism", signalCount: 2 } as Parameters<typeof workflowLiveHudChip>[0]))
      .toEqual({ label: "planning tasks", tone: "highlight" });
  });
});
