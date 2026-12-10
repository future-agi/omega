import { describe, expect, it } from "vitest";
import type { ToolResult } from "@omega/core";
import { previewToolResult } from "./tool-output-preview.js";
import { summarizeToolResult } from "./tool-result-summary.js";
import { deriveToolResultState } from "./tool-result-status.js";

const RUN = "omega-chat-task-tree-run/v0";
const DRIVE = "omega-chat-task-tree-drive/v0";
const ADVANCE = "omega-chat-task-advance/v0";
const DIRECT = "omega-chat-task-direct/v0";
const ELASTIC = "omega-chat-task-elastic/v0";

function card(name: string, content: unknown, ok = true) {
  const result = { id: "receipt-1", name, content, ok } as ToolResult;
  const summary = summarizeToolResult(name, content, ok);
  return { state: deriveToolResultState(result), summary, ...previewToolResult(result, summary) };
}

function failedAdvance(reason = "node_result_not_deliverable") {
  return {
    ok: false, protocol: ADVANCE, phase: "elastic", executes: true,
    result: {
      ok: false, protocol: ELASTIC, executes: true, reason,
      node: { id: "bg-3" }, nodeArtifact: { ok: true, status: "failed", taskId: "artifact-3" },
      elasticResult: { text: "I will inspect the inputs", deliverable: false },
    },
  };
}

function drive(stopReason: string, fields: Record<string, unknown> = {}) {
  return { ok: true, protocol: DRIVE, complete: false, stopReason, executes: true, ...fields };
}

describe("native task-tree receipts through the settled tool-card pipeline", () => {
  it("shows failure for the captured GATE-RC-006 outer-success/native-failure projection", () => {
    // Exact available top-level fields of the captured serial TUI receipt; raw was truncated.
    // This is a projection, not a reconstructed full receipt or a live-model replay.
    const receipt = { ok: false, protocol: RUN, phase: "drive", stopReason: "drive_step_failed", executes: true, verified: false };
    const result = card("run_task_tree", receipt);
    expect(result.state).toBe("failed");
    expect(result.summary).toContain("failed");
    expect(result.output).toContain("drive_step_failed");
    expect(JSON.parse(result.raw ?? "null")).toEqual(receipt);
  });

  it("shows the actual nested elastic cause, even though its failed artifact was persisted", () => {
    const result = card("advance_task_tree", failedAdvance());
    expect(result.state).toBe("failed");
    expect(result.summary).toContain("failed");
    expect(result.output).toContain("node_result_not_deliverable");
    expect(result.output).toContain("bg-3");
    expect(result.output).not.toContain("I will inspect");
  });

  it("uses the latest failed step, without selecting dependency text or an old failed attempt", () => {
    const receipt = {
      ok: false, protocol: RUN, phase: "drive", stopReason: "drive_step_failed",
      dispatch: { reason: "stale_dispatch_reason" },
      drive: drive("step_failed", {
        ok: false, steps: [
          { result: failedAdvance("old_failure") },
          { result: { ok: false, protocol: ADVANCE, phase: "direct", result: {
            ok: false, protocol: DIRECT, reason: "invalid_decision", node: { id: "coordinator" },
            dependencyEvidence: [{ reason: "stale_dependency_reason" }],
          } } },
        ],
      }),
    };
    const result = card("run_task_tree", receipt);
    expect(result.output).toContain("invalid_decision");
    expect(result.output).toContain("coordinator");
    expect(result.output).not.toMatch(/old_failure|stale_/);
  });

  it.each(["merge_pending", "waiting_or_running", "background_started", "blocked", "idle", "step_limit"])("keeps %s distinct from task completion", (stopReason) => {
    const result = card("drive_task_tree", drive(stopReason));
    expect(result.state).toBe("ok"); // Tool call succeeded; task completion is a separate fact.
    expect(result.output).not.toBe("done");
    expect(result.output).not.toContain("evidence complete");
    expect(result.output).toContain(stopReason);
  });

  it("shows merge review pending even when all node evidence is complete", () => {
    const result = card("run_task_tree", {
      ok: true, protocol: RUN, stopReason: "drive_merge_pending",
      drive: drive("merge_pending", { complete: true, finalStatus: { complete: true, mergePending: ["coder"] } }),
    });
    expect(result.summary).toBe("merge review pending");
    expect(result.output).not.toContain("evidence complete");
  });

  it("requires explicit complete evidence and no pending work before displaying tree completion", () => {
    expect(card("drive_task_tree", drive("complete", { complete: true, finalStatus: { complete: true } })).summary)
      .toBe("task-tree evidence complete");
    for (const fields of [ {}, { complete: false }, { complete: true, finalStatus: { complete: false } },
      { complete: true, finalStatus: { complete: true, running: ["still-running"] } } ]) {
      expect(card("drive_task_tree", drive("complete", fields)).summary).toBe("task tree incomplete");
    }
  });

  it.each([["run_task_tree_direct", DIRECT], ["run_task_tree_elastic", ELASTIC], ["run_task_tree_society", "omega-chat-task-society/v0"]])("labels %s success as a node result", (name, protocol) => {
    const result = card(name!, { ok: true, protocol, executes: true, node: { id: "coordinator" }, nodeArtifact: { ok: true, status: "done" } });
    expect(result.summary).toBe("node result recorded");
    expect(result.output).toContain("coordinator");
    expect(result.output).not.toContain("evidence complete");
  });

  it("does not label an advance or single-path choice as whole-tree completion", () => {
    expect(card("advance_task_tree", { ok: true, protocol: ADVANCE, phase: "direct", executes: true,
      result: { ok: true, protocol: DIRECT, executes: true } }).summary).toBe("node result recorded");
    expect(card("run_task_tree", { ok: true, protocol: RUN, stopReason: "single_path", executes: false }).summary).toBe("direct path selected");
  });

  it("shows no-execution budget deferral without inventing executed failure or completion", () => {
    const result = card("advance_task_tree", { ok: false, protocol: ADVANCE, phase: "elastic", executes: false,
      result: { ok: false, protocol: ELASTIC, executes: false, reason: "tool_budget_exhausted" } });
    expect(result.state).toBe("failed"); // Preserve the existing state contract.
    expect(result.summary).toBe("deferred · no execution");
    expect(result.output).toContain("tool_budget_exhausted");
  });

  it("never renders successful inner content as success when the outer tool failed", () => {
    const result = card("drive_task_tree", drive("complete", { complete: true }), false);
    expect(result.state).toBe("failed");
    expect(result.summary).toContain("failed");
    expect(result.output).not.toContain("evidence complete");
  });

  it("handles managed string receipts before preview truncation and retains the raw evidence", () => {
    const receipt = failedAdvance();
    const result = card("server__advance_task_tree", JSON.stringify(receipt));
    expect(result.summary).toContain("failed");
    expect(result.output).toContain("node_result_not_deliverable");
    expect(JSON.parse(result.raw ?? "null")).toEqual(receipt);
  });

  it("does not treat an unrelated document or wrong protocol as a task-tree receipt", () => {
    expect(card("read_file", JSON.stringify({ ok: false, protocol: RUN })).summary).toBe("1 line");
    expect(card("run_task_tree", { ok: true, protocol: "foreign/v0" }).summary).toBe("done");
    expect(card("some_other_tool", { ok: true, protocol: RUN }).summary).toBe("done");
  });

  it("redacts and bounds inline causes and strips terminal control sequences", () => {
    const result = card("advance_task_tree", failedAdvance(`\u001b[31mfailed api_key=secret-value\n${"x".repeat(1000)}`));
    expect(result.output).toContain("[redacted]");
    expect(result.output).not.toMatch(/secret-value|\u001b|I will inspect/);
    expect(result.output.length).toBeLessThan(600);
    expect(result.summary!.length).toBeLessThanOrEqual(100);
  });
});
