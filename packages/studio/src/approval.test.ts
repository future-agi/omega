import { afterEach, describe, expect, it } from "vitest";
import { InMemoryWorkflowRunStore, OmegaRuntime, ProviderRegistry, type AgentWorkflow, type WorkflowRunStore } from "@omega/core";
import { scriptedModel } from "@omega/core/testing";
import { startStudioServer, type StudioServerHandle } from "./server.js";
import { withStudioToken } from "@omega/studio-protocol";

// The server refuses API requests without its start token; tests start it with this one and send it.
const TOKEN = "studio_unit_test_token_00000000000000000000";
const fetch: typeof globalThis.fetch = (input, init) => globalThis.fetch(input, withStudioToken(TOKEN, init));

const handles: StudioServerHandle[] = [];
afterEach(async () => { await Promise.all(handles.splice(0).map((handle) => handle.close())); });
const workflow: AgentWorkflow = {
  id: "review", name: "Review", nodes: [
    { id: "review", kind: "approval", config: { approvalId: "release", reason: "Check the release first" } },
    { id: "answer", kind: "agent", config: { agentId: "agent" } },
    { id: "final-review", kind: "approval", config: { approvalId: "final", reason: "Check the final result" } },
    { id: "output", kind: "output", config: { inputFrom: "nodes.final-review.approved" } }
  ], edges: [
    { id: "review-answer", source: "review", target: "answer" },
    { id: "answer-final", source: "answer", target: "final-review" },
    { id: "final-output", source: "final-review", target: "output" }
  ], outputNodeId: "output"
};
async function setup(store = new InMemoryWorkflowRunStore() as WorkflowRunStore) {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const model = scriptedModel({ id: "local-model", turns: [async () => { await gate; return "Reviewed"; }] });
  const server = await startStudioServer({ token: TOKEN, store, fixture: { workflow, runnerOptions: {
    runtime: new OmegaRuntime({ providers: new ProviderRegistry().register(model) }),
    agents: [{ id: "agent", name: "Agent", model: model.id, tools: [], instructions: "Reply" }]
  } } });
  handles.push(server);
  const initial = await post(server, "/studio/v1/runs", { input: "release", metadata: { workflowBudget: { maxModelCalls: 2 }, nested: { keep: true } } });
  expect(initial.status).toBe(200);
  const parked = await initial.json();
  return { server, store, model, release, parked, checkpointId: parked.checkpoints.at(-1).id as string };
}
function post(server: StudioServerHandle, route: string, body: unknown, async = false) {
  return fetch(server.url + route, { method: "POST", headers: { "content-type": "application/json", ...(async ? { prefer: "respond-async" } : {}) }, body: JSON.stringify(body) });
}

describe("current approval claims", () => {
  it("derives approval ids and reasons from waiting checkpoint; rejects forged, stale and duplicate decisions", async () => {
    const { server, parked, checkpointId, release, model, store } = await setup();
    try {
      expect(parked.approvals).toEqual([expect.objectContaining({ nodeId: "review", approvalId: "release", checkpointId, reason: "Check the release first" })]);
      const route = `/studio/v1/runs/${parked.id}/resume`;
      for (const body of [
        { checkpointId: "stale", approval: { nodeId: "review", approved: true } },
        { checkpointId, approval: { nodeId: "final-review", approved: true } },
        { checkpointId, metadata: { workflowApprovals: { final: true } } },
        { checkpointId, metadata: { workflowApprovals: { release: true, final: true } } },
        { checkpointId, metadata: { workflowResumes: { review: true } } },
        { checkpointId, metadata: { workflowApprovals: { release: true }, workflowBudget: { maxModelCalls: 999 } } },
        { checkpointId, metadata: { workflowApprovals: { release: true }, nested: { keep: false } } }
      ]) {
        expect((await post(server, route, body)).status).toBe(409);
        expect(model.calls).toBe(0);
      }
      release();
      const resumed = await post(server, route, { checkpointId, approval: { nodeId: "review", approved: true } });
      expect(resumed.status).toBe(200);
      const waitingAgain = await resumed.json();
      expect(waitingAgain.status).toBe("waiting");
      expect(waitingAgain.approvals).toEqual([expect.objectContaining({ nodeId: "final-review", approvalId: "final" })]);
      expect((await post(server, route, { checkpointId, approval: { nodeId: "review", approved: true } })).status).toBe(409);
      const finalCheckpoint = waitingAgain.checkpoints.at(-1).id;
      expect((await post(server, route, { checkpointId: finalCheckpoint, metadata: { workflowApprovals: { release: true } } })).status).toBe(409);
      const final = await post(server, route, { checkpointId: finalCheckpoint, approval: { nodeId: "final-review", approved: true } });
      expect(await final.json()).toMatchObject({ id: parked.id, status: "succeeded", output: true });
      expect((await store.get(parked.id))?.input.metadata).toEqual({ workflowBudget: { maxModelCalls: 2 }, nested: { keep: true }, workflowApprovals: { release: true, final: true },
        // The server freezes the model selection at admission (agent default here); clients cannot set this key.
        studioModel: { agentId: "agent", effective: "local-model", source: "agent" } });
      expect((await post(server, route, { checkpointId: finalCheckpoint, approval: { nodeId: "final-review", approved: true } })).status).toBe(409);
      expect(model.calls).toBe(1);
    } finally { release(); }
  });

  it("allows only one concurrent continuation while the actual model is blocked", async () => {
    const { server, parked, checkpointId, release, model, store } = await setup();
    const before = (await store.get(parked.id))!;
    await store.save({ ...before, metadata: { visible: "keep" } });
    try {
      const route = `/studio/v1/runs/${parked.id}/resume`;
      const decision = { checkpointId, approval: { nodeId: "review", approved: true } };
      const responses = await Promise.all([post(server, route, decision, true), post(server, route, decision, true)]);
      expect(responses.map((r) => r.status).sort()).toEqual([202, 409]);
      const accepted = await responses.find((r) => r.status === 202)!.json();
      // The accepted continuation answers with the run as it executes again, under its own id.
      expect(accepted).toMatchObject({ id: parked.id, status: "running" });
      expect(accepted.metadata).toEqual({ visible: "keep" });
      expect(JSON.stringify(accepted)).not.toContain("workflowRunClaim");
      expect((await store.get(parked.id))?.metadata?.workflowRunClaim).toBeDefined();
      const active = await fetch(`${server.url}/studio/v1/runs/${parked.id}`).then((r) => r.json());
      expect(active.status).toBe("running");
      expect(active.metadata).toEqual({ visible: "keep" });
      const streaming = await fetch(`${server.url}/studio/v1/runs/${parked.id}/stream`);
      release();
      expect(await streaming.text()).not.toContain("workflowRunClaim");
      const durable = await fetch(`${server.url}/studio/v1/runs/${parked.id}`).then((r) => r.json());
      expect(JSON.stringify(durable)).not.toContain("workflowRunClaim");
      expect(model.calls).toBe(1);
    } finally { release(); }
  });

  it("retains claim after continuation persistence fails instead of enabling repeated side effects", async () => {
    const base = new InMemoryWorkflowRunStore();
    let failFinalSave = false;
    const store: WorkflowRunStore = {
      get: base.get.bind(base), list: base.list.bind(base), save: base.save.bind(base),
      saveIf: (id, build) => base.saveIf(id, (current) => {
        const next = build(current);
        if (failFinalSave && next?.metadata?.resumedFromCheckpointId) throw new Error("write refused");
        return next;
      })
    };
    const { server, parked, checkpointId, release, model } = await setup(store);
    failFinalSave = true; release();
    const body = { checkpointId, approval: { nodeId: "review", approved: true } };
    const route = `/studio/v1/runs/${parked.id}/resume`;
    expect((await post(server, route, body)).status).toBe(503);
    expect((await base.get(parked.id))?.metadata?.workflowRunClaim).toBeDefined();
    expect((await post(server, route, body)).status).toBe(409);
    expect((await fetch(`${server.url}/studio/v1/runs/${parked.id}`)).status).toBe(500);
    expect(model.calls).toBe(1);
  });

  it("refuses continuation without atomic store claims rather than promising exactly-once", async () => {
    const base = new InMemoryWorkflowRunStore();
    const { server, parked, checkpointId, release, model } = await setup({ save: base.save.bind(base), get: base.get.bind(base), list: base.list.bind(base) });
    release();
    const response = await post(server, `/studio/v1/runs/${parked.id}/resume`, { checkpointId, approval: { nodeId: "review", approved: true } });
    expect(response.status).toBe(409);
    expect((await response.json()).error.message).toContain("atomic saveIf");
    expect(model.calls).toBe(0);
  });

  it("keeps legacy wait-node resumption functional", async () => {
    const store = new InMemoryWorkflowRunStore();
    const server = await startStudioServer({ token: TOKEN, store, fixture: { workflow: { id: "wait", name: "Wait", nodes: [{ id: "reply", kind: "wait", config: { resumeKey: "answer" } }], edges: [] } } });
    handles.push(server);
    const parked = await post(server, "/studio/v1/runs", { input: "hello" }).then((r) => r.json());
    const response = await post(server, `/studio/v1/runs/${parked.id}/resume`, { checkpointId: parked.checkpoints.at(-1).id, metadata: { workflowResumes: { answer: "received" } } });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ status: "succeeded", output: { resumed: true, value: "received" } });
  });
});
