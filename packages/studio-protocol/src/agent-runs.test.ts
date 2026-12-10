// The agent runs a tool step started (`studio.agent_run` events of a run's `events` mode): a frame is read only when it
// is one, well formed; folding keeps one entry per run, in the order the runs started, its latest record winning, and a
// replayed stream folds the same.
import { describe, expect, it } from "vitest";
import {
  foldStudioAgentRuns, STUDIO_AGENT_RUN_EVENT_KIND, STUDIO_AGENT_RUNS_PROTOCOL, studioAgentRunOfFrame, type StudioAgentRun
} from "./index.js";
import * as client from "./client/index.js";

const at = "2026-11-29T10:00:00.000Z";
const later = "2026-11-29T10:00:02.000Z";
const record = (extra: Partial<StudioAgentRun> = {}): StudioAgentRun => ({
  protocol: STUDIO_AGENT_RUNS_PROTOCOL, runId: "run_planner", agentId: "planner", agentName: "Planner", nodeId: "answer",
  status: "running", startedAt: at, endedAt: null, ...extra
});
const frame = (metadata: unknown, kind: string = STUDIO_AGENT_RUN_EVENT_KIND, mode = "events") => ({ mode, data: { kind, metadata } });

describe("studio agent runs", () => {
  it("reads a well-formed studio.agent_run frame of the events mode", () => {
    expect(STUDIO_AGENT_RUN_EVENT_KIND).toBe("studio.agent_run");
    expect(studioAgentRunOfFrame(frame(record()))).toEqual(record());
    expect(studioAgentRunOfFrame(frame(record({ agentName: null, status: "failed", endedAt: later })))).toEqual(
      record({ agentName: null, status: "failed", endedAt: later }));
    expect(client.studioAgentRunOfFrame).toBe(studioAgentRunOfFrame);
  });

  it("reads nothing from another mode, another kind or a malformed record", () => {
    expect(studioAgentRunOfFrame(frame(record(), STUDIO_AGENT_RUN_EVENT_KIND, "custom"))).toBeUndefined();
    expect(studioAgentRunOfFrame(frame(record(), "studio.handoff"))).toBeUndefined();
    expect(studioAgentRunOfFrame(frame({ ...record(), protocol: "studio-agent-runs/0" }))).toBeUndefined();
    expect(studioAgentRunOfFrame(frame({ ...record(), status: "done" }))).toBeUndefined();
    expect(studioAgentRunOfFrame(frame({ ...record(), agentId: "" }))).toBeUndefined();
    expect(studioAgentRunOfFrame(frame({ ...record(), nodeId: 3 }))).toBeUndefined();
    expect(studioAgentRunOfFrame(frame({ ...record(), startedAt: undefined }))).toBeUndefined();
    expect(studioAgentRunOfFrame(frame("Planner"))).toBeUndefined();
    expect(studioAgentRunOfFrame({ mode: "events", data: null })).toBeUndefined();
  });

  it("folds to one entry per run, in start order, its latest record winning; a replay folds the same", () => {
    const planner = record();
    const plannerDone = record({ status: "succeeded", endedAt: later });
    const reviewer = record({ runId: "run_reviewer", agentId: "reviewer", agentName: "Reviewer", startedAt: later });
    const reviewerDone = { ...reviewer, status: "succeeded" as const, endedAt: later };
    const once = foldStudioAgentRuns([planner, plannerDone, reviewer, reviewerDone]);
    expect(once.map((run) => [run.agentName, run.status])).toEqual([["Planner", "succeeded"], ["Reviewer", "succeeded"]]);
    expect(foldStudioAgentRuns([planner, plannerDone, reviewer, reviewerDone, planner, plannerDone, reviewer, reviewerDone])).toEqual(once);
    // A start replayed after its end does not reopen the run.
    expect(foldStudioAgentRuns([plannerDone, planner]).map((run) => run.status)).toEqual(["succeeded"]);
  });
});
