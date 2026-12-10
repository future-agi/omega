// Read-only recovery of a checkpoint frame already made durable by Studio, not real SDK execution proof.
// Native history rows match adapters/langgraph.py:768-780 and bootstrap.py history's exact JSON envelope.
// The edit identity frame is yielded only after owned cleanup: adapters/langgraph.py:707-710.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AgentWorkflowCheckpoint, AgentWorkflowStreamEvent } from "@omega/core";
import { afterEach, describe, expect, it } from "vitest";
import { BridgeClient } from "./client.js";
import { bridgeApp } from "./events.js";
import { bridgeWorkflow } from "./kind.js";
import { BridgeThreadStore } from "./thread-state.js";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const entry = { id: "graph", label: "Graph", framework: "langgraph", state: "native" as const, streams: [], interrupts: true,
  requiredEnv: [], checkpointReplay: "idle-root-sdk-v1" as const, stateEdit: "native-update-only-v1" as const };
const checkpoint: AgentWorkflowCheckpoint = {
  id: "studio-edit-checkpoint", phase: "after_superstep", superstep: 1, createdAt: "2026-01-01T00:00:00.000Z",
  completedNodeIds: [], scheduledNodeIds: [], matchedEdgeIds: [], nextNodeIds: ["next"],
  state: { input: { count: 0 }, bridge: { entryId: "graph", state: "native", stateEdit: "native-update-only-v1",
    sdkCheckpoint: { threadId: "thread", checkpointNs: "", checkpointId: "sdk-edit" } } }
};
const NS = "sub:task-1";
const nsCheckpoint: AgentWorkflowCheckpoint = { ...checkpoint, state: { ...checkpoint.state, bridge: { ...(checkpoint.state.bridge as object),
  sdkCheckpoint: { threadId: "thread", checkpointNs: NS, checkpointId: "sdk-edit" } } } };
function setup(missing = false, ns = "", wrongNamespace = false) {
  const root = mkdtempSync(path.join(tmpdir(), "bridge-edit-recovery-"));
  roots.push(root);
  const requests: Array<{ route: string; body: unknown }> = [];
  const client = new BridgeClient({ port: 1, token: "fixture-token" }, async (url, init) => {
    const body = JSON.parse(String(init.body)) as { checkpoint_ns?: string };
    requests.push({ route: new URL(url).pathname, body });
    if (ns !== "") {
      // A namespaced edit is only visible in that namespace's own history; the root holds the same id nowhere.
      if (body.checkpoint_ns !== ns) return Response.json({ entryId: "graph", threadId: "thread", checkpoints: [
        { checkpoint_id: "sdk-root", parent_checkpoint_id: null, checkpoint_ns: "", next: ["sub"], values: { count: 0 } }] });
      const rowNs = wrongNamespace ? "other:task-9" : ns;
      return Response.json({ entryId: "graph", threadId: "thread", checkpoints: [
        { checkpoint_id: "sdk-newer", parent_checkpoint_id: "sdk-edit", checkpoint_ns: rowNs, next: [], values: { note: "later" } },
        ...(missing ? [] : [{ checkpoint_id: "sdk-edit", parent_checkpoint_id: "sdk-source", checkpoint_ns: rowNs, next: ["sb"], values: { note: "edited" } }])] });
    }
    return Response.json({ entryId: "graph", threadId: "thread", checkpoints: [
      { checkpoint_id: "sdk-newer", parent_checkpoint_id: "sdk-edit", checkpoint_ns: "", next: [], values: { count: 99 } },
      ...(missing ? [] : [{ checkpoint_id: "sdk-edit", parent_checkpoint_id: "sdk-source", checkpoint_ns: "", next: ["next"], values: { count: 7 } }])
    ] });
  });
  const workflow = bridgeWorkflow(entry);
  const threads = new BridgeThreadStore(root, entry.id);
  const app = bridgeApp({ entry, client, threads, hidden: [], lastLine: () => "" }, workflow);
  const events: AgentWorkflowStreamEvent[] = [];
  const recover = () => app.resumeWorkflow(workflow, { __omega_command__: { update: { count: 7 }, checkpoint_id: "sdk-source", ...(ns === "" ? {} : { checkpoint_ns: ns }) } }, {
    sessionId: "thread", metadata: { studioBridgeStateEdit: { checkpointId: "studio-source-checkpoint" } }, checkpoint: ns === "" ? checkpoint : nsCheckpoint,
    previousSteps: [], previousCheckpoints: [ns === "" ? checkpoint : nsCheckpoint], onEvent: event => { events.push(event); }
  });
  return { recover, events, requests, threads };
}

describe("native state edit recovery, without replaying the mutation", () => {
  it("R24R2-RECOVER-CHECKPOINT-ONLY recovers the recorded edit, not a newer native head, without writing bridge state", async () => {
    const { recover, events, requests, threads } = setup();
    const run = await recover();
    expect(run).toMatchObject({ status: "succeeded", output: { count: 7 } });
    expect(run.checkpoints.at(-1)).toMatchObject({ nextNodeIds: ["next"], state: { values: { count: 7 }, bridge: {
      sdkCheckpoint: { checkpointId: "sdk-edit" }, stateEditOutcome: "committed"
    } } });
    expect(requests).toEqual([{ route: "/omega-bridge/v1/threads/thread/history", body: { entryId: "graph", limit: 100 } }]);
    expect(events.filter(event => event.kind === "workflow.step.finished")).toHaveLength(1); // Envelope settlement, not a native node.
    expect(threads.read("thread")).toBeUndefined();
  });

  it("R24R2-RECOVER-MISSING-COMMIT refuses before any event when history cannot confirm the recorded commit", async () => {
    const { recover, events, requests } = setup(true);
    await expect(recover()).rejects.toMatchObject({ status: 409, code: "invalid_run", details: { refusal: "bridge_state_edit_uncertain" } });
    expect(events).toEqual([]);
    expect(requests.map(request => request.route)).toEqual(["/omega-bridge/v1/threads/thread/history"]);
  });

  it("NS-RECOVER recovers a subgraph-namespace edit from that namespace's own history, read-only, without re-sending update_state", async () => {
    const { recover, requests, threads } = setup(false, NS);
    const run = await recover();
    expect(run).toMatchObject({ status: "succeeded", output: { note: "edited" } });
    expect(run.checkpoints.at(-1)).toMatchObject({ nextNodeIds: ["sb"], state: { values: { note: "edited" }, bridge: {
      sdkCheckpoint: { checkpointNs: NS, checkpointId: "sdk-edit" }, stateEditOutcome: "committed" } } });
    expect(requests).toEqual([{ route: "/omega-bridge/v1/threads/thread/history", body: { entryId: "graph", limit: 100, checkpoint_ns: NS } }]);
    expect(requests.some(request => request.route.endsWith("/runs"))).toBe(false);
    expect(threads.read("thread")).toBeUndefined();
  });

  it("NS-RECOVER-WRONG-NAMESPACE refuses when the id is found only in another namespace, and when it is missing", async () => {
    for (const [missing, wrong] of [[false, true], [true, false]] as const) {
      const { recover, events, requests } = setup(missing, NS, wrong);
      await expect(recover()).rejects.toMatchObject({ status: 409, code: "invalid_run", details: { refusal: "bridge_state_edit_uncertain" } });
      expect(events).toEqual([]);
      expect(requests.every(request => request.route.endsWith("/history"))).toBe(true);
    }
  });
});
