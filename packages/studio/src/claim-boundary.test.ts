import { afterEach, describe, expect, it } from "vitest";
import { InMemoryWorkflowRunStore, OmegaRuntime, ProviderRegistry, type AgentWorkflow, type JsonObject } from "@omega/core";
import { scriptedModel } from "@omega/core/testing";
import { startStudioServer, type StudioServerHandle } from "./server.js";
import { withStudioToken } from "@omega/studio-protocol";

// The server refuses API requests without its start token; tests start it with this one and send it.
const TOKEN = "studio_unit_test_token_00000000000000000000";
const fetch: typeof globalThis.fetch = (input, init) => globalThis.fetch(input, withStudioToken(TOKEN, init));

// Core keeps its resume claim at WorkflowRunRecord.metadata.workflowRunClaim. Clients may not set
// that reserved control key, and a user's own data that happens to use the name is never altered.
const handles: StudioServerHandle[] = [];
afterEach(async () => { await Promise.all(handles.splice(0).map((handle) => handle.close())); });

const workflow: AgentWorkflow = {
  id: "echo", name: "Echo", nodes: [
    { id: "review", kind: "approval", config: { approvalId: "release", reason: "Check first" } },
    { id: "answer", kind: "agent", config: { agentId: "agent" } },
    { id: "out", kind: "output", config: { inputFrom: "input" } }
  ], edges: [{ id: "review-answer", source: "review", target: "answer" }, { id: "answer-out", source: "answer", target: "out" }], outputNodeId: "out"
};
const userInput = { workflowRunClaim: "user-value", keep: 1 };
const userMetadata = { context: { workflowRunClaim: "mine" } };
// The server freezes the model selection at admission (agent default here) beside the user's keys; clients cannot set it.
const studioModel = { agentId: "agent", effective: "gated-local", source: "agent" };
const forgedClaim = { claimId: "forged", claimedAt: "2026-10-13T00:00:00Z", source: "client" };

async function setup() {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const model = scriptedModel({ id: "gated-local", turns: [async () => { await gate; return "Reviewed"; }] });
  const store = new InMemoryWorkflowRunStore();
  const server = await startStudioServer({ token: TOKEN, store, fixture: { workflow, runnerOptions: {
    runtime: new OmegaRuntime({ providers: new ProviderRegistry().register(model) }),
    agents: [{ id: "agent", name: "Agent", model: model.id, tools: [], instructions: "Reply" }]
  } } });
  handles.push(server);
  return { server, store, model, release };
}
function post(server: StudioServerHandle, route: string, body: unknown, async = false) {
  const headers = { "content-type": "application/json", ...(async ? { prefer: "respond-async" } : {}) };
  return fetch(server.url + route, { method: "POST", headers, body: JSON.stringify(body) });
}
function frames(text: string): JsonObject[] {
  return text.split("\n\n").filter((frame) => frame.startsWith("id: ")).map((frame) => JSON.parse(frame.slice(frame.indexOf("data: ") + 6)) as JsonObject);
}
const has = (value: unknown, key: string) => typeof value === "object" && value !== null && Object.hasOwn(value, key);

describe("Studio claim boundary (scripted (deterministic) gated model)", () => {
  it("refuses client-supplied workflowRunClaim metadata with 400 on run and resume, executing nothing", async () => {
    const { server, store, model, release } = await setup();
    try {
      const refused = await post(server, "/studio/v1/runs", { input: "hello", metadata: { workflowRunClaim: forgedClaim } });
      expect(refused.status).toBe(400);
      expect((await refused.json()).error).toMatchObject({ code: "invalid_run", details: { field: "metadata.workflowRunClaim", reserved: true } });
      expect(await store.list()).toHaveLength(0);
      const parked = await post(server, "/studio/v1/runs", { input: "hello" }).then((r) => r.json());
      expect(parked.status).toBe("waiting");
      const before = await store.get(parked.id);
      const checkpointId = parked.checkpoints.at(-1).id as string;
      const route = `/studio/v1/runs/${parked.id}/resume`;
      for (const async of [true, false]) {
        const forged = { checkpointId, approval: { nodeId: "review", approved: true }, metadata: { workflowRunClaim: forgedClaim } };
        const resume = await post(server, route, forged, async);
        expect(resume.status).toBe(400);
        const body = await resume.json();
        expect(body.error).toMatchObject({ code: "invalid_run", details: { field: "metadata.workflowRunClaim", reserved: true } });
        expect(body.error.message).toContain("metadata.workflowRunClaim");
      }
      expect(await store.get(parked.id)).toEqual(before);
      expect(model.calls).toBe(0);
      release();
      const resumed = await post(server, route, { checkpointId, approval: { nodeId: "review", approved: true } });
      expect(resumed.status).toBe(200);
      expect((await resumed.json()).status).toBe("succeeded");
      expect(model.calls).toBe(1);
    } finally { release(); }
  });

  it("returns a user's workflowRunClaim keys verbatim on 200, 202, active GET, live SSE, final GET and stored replay", async () => {
    const { server, store, model, release } = await setup();
    try {
      const created = await post(server, "/studio/v1/runs", { input: userInput, metadata: userMetadata });
      expect(created.status).toBe(200);
      const parked = await created.json();
      const waiting = (await store.get(parked.id))!;
      expect(waiting.input).toEqual({ input: userInput, metadata: { ...userMetadata, studioModel } });
      expect(parked.output).toEqual(waiting.run.output);
      expect(parked.checkpoints).toEqual(waiting.run.checkpoints);
      expect(parked.approvals.map((approval: JsonObject) => approval.input)).toEqual([userInput]);

      const route = `/studio/v1/runs/${parked.id}/resume`;
      const accepted = await post(server, route, { checkpointId: parked.checkpoints.at(-1).id, approval: { nodeId: "review", approved: true } }, true);
      expect(accepted.status).toBe(202);
      const snapshot = await accepted.json();
      const claimed = (await store.get(parked.id))!;
      expect(claimed.metadata?.workflowRunClaim).toBeDefined();
      expect(has(snapshot.metadata, "workflowRunClaim")).toBe(false);
      expect(snapshot.checkpoints).toEqual(waiting.run.checkpoints);
      expect(snapshot.steps.slice(0, waiting.run.steps.length)).toEqual(waiting.run.steps);
      const active = await fetch(`${server.url}/studio/v1/runs/${parked.id}`).then((r) => r.json());
      expect(active.status).toBe("running");
      expect(has(active.metadata, "workflowRunClaim")).toBe(false);
      expect(active.checkpoints.slice(0, waiting.run.checkpoints.length)).toEqual(waiting.run.checkpoints);

      const live = await fetch(`${server.url}/studio/v1/runs/${parked.id}/stream`);
      release();
      const liveFrames = frames(await live.text());
      const final = (await store.get(parked.id))!;
      expect(final.status).toBe("succeeded");
      expect(final.run.output).toEqual(userInput);
      expect(liveFrames).toEqual(final.streamEvents);

      const durable = await fetch(`${server.url}/studio/v1/runs/${parked.id}`).then((r) => r.json());
      expect(durable.output).toEqual(userInput);
      expect(durable.output).toEqual(final.run.output);
      expect(durable.steps).toEqual(final.run.steps);
      expect(durable.checkpoints).toEqual(final.run.checkpoints);
      expect(has(durable.metadata, "workflowRunClaim")).toBe(false);
      expect(final.input).toEqual({ input: userInput, metadata: { ...userMetadata, studioModel, workflowApprovals: { release: true } } });
      const replay = frames(await fetch(`${server.url}/studio/v1/runs/${parked.id}/stream`).then((r) => r.text()));
      expect(replay).toEqual(final.streamEvents);
      expect(JSON.stringify(replay)).toContain("user-value");
      expect(model.calls).toBe(1);
    } finally { release(); }
  });

  it("returns a user's workflowRunClaim output on a synchronous 200 resume", async () => {
    const { server, store, release } = await setup();
    release();
    const parked = await post(server, "/studio/v1/runs", { input: userInput }).then((r) => r.json());
    const decision = { checkpointId: parked.checkpoints.at(-1).id, approval: { nodeId: "review", approved: true } };
    const resumed = await post(server, `/studio/v1/runs/${parked.id}/resume`, decision);
    expect(resumed.status).toBe(200);
    const body = await resumed.json();
    expect(body.status).toBe("succeeded");
    expect(body.output).toEqual(userInput);
    expect(body.output).toEqual((await store.get(parked.id))!.run.output);
  });
});
