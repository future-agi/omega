// The agent runs a tool step starts with `app.run` (a team written as one tool: plan, then review). The runtime
// records each one's start and end in the app's trace only; Studio stores one `studio.agent_run` event at each, in
// the log of the run whose tool step started it, with the agent's id and name and the step's node. Runs started
// outside a tool step (agent steps, which Studio records as steps) and the runs an ask starts (recorded as asked
// runs) are left out.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agent, createOmega, defineWorkflow, InMemoryTraceSink, inputStep, outputStep, tool, toolStep, withStreamWriterScope,
  type JsonObject, type TraceEvent, type TraceSink
} from "@omega/core";
import { functionModel } from "@omega/core/testing";
import {
  foldStudioAgentRuns, STUDIO_AGENT_RUN_EVENT_KIND, StudioClient, studioAgentRunOfFrame, type StudioAgentRun, type StudioModeFrame, type StudioRunView
} from "@omega/studio-protocol";
import { loadWorkflowEntry } from "../project/kinds/workflow.js";
import type { StudioProject } from "../project/types.js";
import { startStudioServer, type StudioServerHandle } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { markStudioAskedRun, tapStudioAgentRuns } from "./agent-run-tap.js";

const at = "2026-11-29T10:00:00.000Z";
const traceEvent = (kind: string, runId: string, data: JsonObject): TraceEvent =>
  ({ id: `${kind}:${runId}`, traceId: "trace", runId, kind, timestamp: at, data } as unknown as TraceEvent);

function tapped(): { sink: TraceSink; recorded: TraceEvent[]; stored: Array<{ kind: string; metadata: JsonObject }> } {
  const recorded: TraceEvent[] = [];
  const stored: Array<{ kind: string; metadata: JsonObject }> = [];
  const sink: TraceSink = { record: (event) => { recorded.push(event); } };
  tapStudioAgentRuns(sink, (kind, metadata) => { stored.push({ kind, metadata }); return true; });
  return { sink, recorded, stored };
}

describe("tapStudioAgentRuns", () => {
  it("stores a start and an end for a run a tool step started, with its agent and the step's node", async () => {
    const { sink, recorded, stored } = tapped();
    await withStreamWriterScope({ nodeId: "answer", path: [], workflowRunId: "wf_1" }, async () => {
      await sink.record(traceEvent("run.started", "run_p", { agentId: "planner", agentName: "Planner", sessionId: "s" }));
      await sink.record(traceEvent("run.finished", "run_p", { toolResults: 0 }));
      await sink.record(traceEvent("run.started", "run_r", { agentId: "reviewer", sessionId: "s" }));
      await sink.record(traceEvent("run.failed", "run_r", { error: "boom" }));
    });
    expect(recorded).toHaveLength(4);
    expect(stored.every((item) => item.kind === STUDIO_AGENT_RUN_EVENT_KIND)).toBe(true);
    expect(stored.map((item) => item.metadata)).toEqual([
      { protocol: "studio-agent-runs/1", runId: "run_p", agentId: "planner", agentName: "Planner", nodeId: "answer", status: "running", startedAt: at, endedAt: null },
      { protocol: "studio-agent-runs/1", runId: "run_p", agentId: "planner", agentName: "Planner", nodeId: "answer", status: "succeeded", startedAt: at, endedAt: at },
      { protocol: "studio-agent-runs/1", runId: "run_r", agentId: "reviewer", agentName: null, nodeId: "answer", status: "running", startedAt: at, endedAt: null },
      { protocol: "studio-agent-runs/1", runId: "run_r", agentId: "reviewer", agentName: null, nodeId: "answer", status: "failed", startedAt: at, endedAt: at }
    ]);
  });

  it("stores nothing for a run outside a tool step, a run an ask started, or an end it did not see start", async () => {
    const { sink, stored } = tapped();
    await sink.record(traceEvent("run.started", "run_step", { agentId: "planner", agentName: "Planner" }));
    await sink.record(traceEvent("run.finished", "run_step", {}));
    await withStreamWriterScope({ nodeId: "answer", path: [] }, async () => {
      markStudioAskedRun("run_asked");
      await sink.record(traceEvent("run.started", "run_asked", { agentId: "reviewer", agentName: "Reviewer" }));
      await sink.record(traceEvent("run.finished", "run_asked", {}));
      await sink.record(traceEvent("run.finished", "run_unseen", {}));
    });
    expect(stored).toEqual([]);
  });

  it("wraps a sink once", async () => {
    const { sink, stored } = tapped();
    tapStudioAgentRuns(sink, () => true);
    await withStreamWriterScope({ nodeId: "answer", path: [] }, () => sink.record(traceEvent("run.started", "run_p", { agentId: "planner" })));
    expect(stored).toHaveLength(1);
  });
});

const TOKEN = "studio_unit_test_token_agent_run_tap_000000";
const planned = functionModel({ id: "agent-run-planner", respond: async () => ({ content: "Planner: The report is ready." }) });
const reviewed = functionModel({ id: "agent-run-reviewer", respond: async () => ({ content: "Reviewer: I verified the report." }) });
const planner = agent({ id: "planner", name: "Planner", model: planned.id, instructions: "Answer.", memory: false });
const reviewer = agent({ id: "reviewer", name: "Reviewer", model: reviewed.id, instructions: "Review.", memory: false });
const app = createOmega({ agents: [planner, reviewer], providers: [planned, reviewed], trace: new InMemoryTraceSink() });
const compose = tool({
  name: "compose_reply", description: "Plan, then review.", inputSchema: { input: "string" },
  execute: async ({ input }: { input: string }) => {
    const draft = await app.run("planner", input);
    const review = await app.run("reviewer", `${input}\n${String(draft.content)}`);
    return `${String(draft.content)} ${String(review.content)}`;
  }
});
const desk = defineWorkflow({
  id: "desk", name: "Desk",
  steps: [inputStep("input"), toolStep("answer", compose, { arguments: { input: "{{input}}" }, failOnError: true }), outputStep("final", { inputFrom: "nodes.answer.content" })]
});

let server: StudioServerHandle;
let devStore: StudioDevStore;
let dir: string;
beforeAll(async () => {
  dir = mkdtempSync(path.join(tmpdir(), "omega-studio-agent-run-tap-"));
  const project: StudioProject = {
    name: "agent-run-tap-unit", root: process.cwd(), source: "manifest", secretValues: [],
    entries: [{ id: "desk", kind: "workflow", label: "Desk", source: { module: "./entries/desk.ts", export: "workflow" },
      body: loadWorkflowEntry(desk, { module: { app }, where: "./entries/desk.ts#workflow" }) }]
  };
  devStore = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  server = await startStudioServer({ token: TOKEN, project, devStore });
}, 60_000);
afterAll(async () => { await server?.close(); devStore?.close(); rmSync(dir, { recursive: true, force: true }); });

describe("a tool step that runs two agents, served", () => {
  it("stores each agent's run in the turn's events, in order, with its name and the step's node", async () => {
    const client = new StudioClient({ baseUrl: server.url, token: TOKEN });
    const view = await client.run({ entry: "desk", input: "Is the report ready?" }) as StudioRunView;
    expect(view.status).toBe("succeeded");
    expect(view.output).toBe("Planner: The report is ready. Reviewer: I verified the report.");
    const runs: StudioAgentRun[] = [];
    await client.streamRunModes(view.id, ["events"], {
      lastEventId: "0",
      onFrame: (frame) => {
        if (frame.event !== "events") return;
        const run = studioAgentRunOfFrame(JSON.parse(frame.data) as StudioModeFrame);
        if (run !== undefined) runs.push(run);
      }
    }).done;
    expect(runs.map((run) => [run.agentId, run.agentName, run.nodeId, run.status])).toEqual([
      ["planner", "Planner", "answer", "running"], ["planner", "Planner", "answer", "succeeded"],
      ["reviewer", "Reviewer", "answer", "running"], ["reviewer", "Reviewer", "answer", "succeeded"]
    ]);
    expect(foldStudioAgentRuns(runs).map((run) => [run.agentName, run.status])).toEqual([["Planner", "succeeded"], ["Reviewer", "succeeded"]]);
  }, 30_000);
});
