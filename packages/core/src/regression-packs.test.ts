import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  FileRegressionPackStore,
  InMemoryRegressionPackStore,
  createRegressionSuiteFromTraceEvents,
  createWorkflowRegressionSuiteFromTraceEvents,
  traceEvent,
  type TraceEvent
} from "./index.js";

const tempRoots: string[] = [];

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("regression packs", () => {
  it("versions agent trace regressions with review metadata and provenance", async () => {
    const suite = createRegressionSuiteFromTraceEvents(agentTraceFixture(), {
      id: "agent-trace-pack",
      input: "lookup omega",
      expectedOutputContains: ["done"]
    });
    const store = new InMemoryRegressionPackStore();

    const candidate = await store.save({
      kind: "agent",
      suite,
      ownerId: "quality",
      tags: ["release-gate"],
      metadata: { optimizer: "trace-capture" }
    });
    const duplicate = await store.save({ kind: "agent", suite, ownerId: "quality" });
    const reviewed = await store.review(candidate.id, {
      status: "reviewed",
      reviewerId: "lead",
      releaseId: "release_2026_05",
      metadata: { decision: "promote-to-smoke" }
    });

    expect(duplicate.id).toBe(candidate.id);
    expect(candidate.status).toBe("candidate");
    expect(candidate.sourceTraceIds).toEqual(["trace_agent_pack"]);
    expect(candidate.sourceRunIds).toEqual(["run_agent_pack"]);
    expect(candidate.tags).toEqual(expect.arrayContaining(["agent", "regression-pack", "release-gate"]));
    expect(candidate.cases).toBe(1);
    expect(candidate.judges).toBeGreaterThanOrEqual(3);
    expect(reviewed.status).toBe("reviewed");
    expect(reviewed.reviewerId).toBe("lead");
    expect(reviewed.releaseId).toBe("release_2026_05");
    expect(reviewed.reviewedAt).toBeDefined();
    await expect(store.latest("agent-trace-pack")).resolves.toMatchObject({ id: candidate.id, status: "reviewed" });
    await expect(store.list({ tag: "release-gate" })).resolves.toHaveLength(1);
  });

  it("persists workflow multi-agent regression packs across file store reloads", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "omega-regression-packs-"));
    tempRoots.push(root);
    const storePath = path.join(root, "packs.json");
    const suite = createWorkflowRegressionSuiteFromTraceEvents(workflowTraceFixture(), {
      id: "workflow-trace-pack",
      input: "review the launch plan",
      expectedOutputContains: ["approved"]
    });

    const saved = await new FileRegressionPackStore(storePath).save({
      kind: "workflow",
      suite,
      status: "reviewed",
      sourceWorkflowEvalRunId: "workflow_eval_run_1",
      tags: ["multi-agent", "optimization-baseline"]
    });
    const reloaded = await new FileRegressionPackStore(storePath).get(saved.id);

    expect(reloaded).toMatchObject({
      id: saved.id,
      kind: "workflow",
      status: "reviewed",
      suiteId: "workflow-trace-pack",
      sourceWorkflowEvalRunId: "workflow_eval_run_1"
    });
    expect(reloaded?.sourceTraceIds).toEqual(expect.arrayContaining(["trace_workflow_pack", "trace_analyst_pack", "trace_reviewer_pack"]));
    expect(reloaded?.sourceRunIds).toEqual(expect.arrayContaining(["workflow_run_pack", "run_analyst_pack", "run_reviewer_pack"]));
    expect(reloaded?.tags).toEqual(expect.arrayContaining(["workflow", "regression-pack", "multi-agent", "optimization-baseline"]));
  });
});

function agentTraceFixture(): TraceEvent[] {
  const traceId = "trace_agent_pack";
  const runId = "run_agent_pack";
  return [
    traceEvent(traceId, runId, "run.started", { agentId: "agent_pack", sessionId: "session_pack" }),
    traceEvent(traceId, runId, "model.requested", { model: "echo", turn: 0 }),
    traceEvent(traceId, runId, "model.responded", { turn: 0, hasToolCalls: true, hasHandoff: false }),
    traceEvent(traceId, runId, "tool.started", { name: "lookup", callId: "call_1" }),
    traceEvent(traceId, runId, "tool.finished", { name: "lookup", callId: "call_1", ok: true }),
    traceEvent(traceId, runId, "run.finished", { toolResults: 1, learningItems: 0, memoriesWritten: 0 })
  ];
}

function workflowTraceFixture(): TraceEvent[] {
  const traceId = "trace_workflow_pack";
  const workflowRunId = "workflow_run_pack";
  return [
    traceEvent(traceId, workflowRunId, "workflow.started", { workflowId: "workflow_pack", entryNodeIds: ["input"] }),
    traceEvent(traceId, workflowRunId, "workflow.step.started", { workflowId: "workflow_pack", nodeId: "input", kind: "input", superstep: 0 }),
    traceEvent(traceId, workflowRunId, "workflow.step.finished", { workflowId: "workflow_pack", nodeId: "input", kind: "input", superstep: 0 }),
    traceEvent(traceId, workflowRunId, "workflow.step.started", { workflowId: "workflow_pack", nodeId: "draft", kind: "agent", superstep: 1 }),
    traceEvent("trace_analyst_pack", "run_analyst_pack", "run.started", { agentId: "analyst", sessionId: "workflow-pack" }),
    traceEvent("trace_analyst_pack", "run_analyst_pack", "run.finished", { toolResults: 0, learningItems: 0, memoriesWritten: 0 }),
    traceEvent(traceId, workflowRunId, "workflow.step.finished", {
      workflowId: "workflow_pack",
      nodeId: "draft",
      kind: "agent",
      superstep: 1,
      agentId: "analyst",
      runtimeRunId: "run_analyst_pack",
      runtimeTraceId: "trace_analyst_pack"
    }),
    traceEvent(traceId, workflowRunId, "workflow.step.started", { workflowId: "workflow_pack", nodeId: "review", kind: "agent", superstep: 2 }),
    traceEvent("trace_reviewer_pack", "run_reviewer_pack", "run.started", { agentId: "reviewer", sessionId: "workflow-pack" }),
    traceEvent("trace_reviewer_pack", "run_reviewer_pack", "run.finished", { toolResults: 0, learningItems: 0, memoriesWritten: 0 }),
    traceEvent(traceId, workflowRunId, "workflow.step.finished", {
      workflowId: "workflow_pack",
      nodeId: "review",
      kind: "agent",
      superstep: 2,
      agentId: "reviewer",
      runtimeRunId: "run_reviewer_pack",
      runtimeTraceId: "trace_reviewer_pack"
    }),
    traceEvent(traceId, workflowRunId, "workflow.finished", { workflowId: "workflow_pack", status: "succeeded", steps: 3 })
  ];
}
