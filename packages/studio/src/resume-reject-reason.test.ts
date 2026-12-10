// A reject sent through the run's own resume route needs a reason, as it does on every other decision surface (the
// interrupts route, `omega interrupts resolve`, the SDK decision API): without one the route refuses it with 422
// invalid_decision on the field `reason`; with one, the reason is kept on the run's approval, the gate's error and the
// interrupt row the resume resolves and the run.resume receipt.
import { afterEach, describe, expect, it } from "vitest";
import { approvalStep, defineWorkflow, subworkflowStep, InMemoryWorkflowRunStore, OmegaRuntime, ProviderRegistry, type AgentWorkflow } from "@omega/core";
import { withStudioToken, type StudioInterrupt, type StudioReceiptList } from "@omega/studio-protocol";
import { startStudioServer, type StudioServerHandle } from "./server.js";

const TOKEN = "studio_unit_test_token_00000000000000000000";
const fetch: typeof globalThis.fetch = (input, init) => globalThis.fetch(input, withStudioToken(TOKEN, init));

const handles: StudioServerHandle[] = [];
afterEach(async () => { await Promise.all(handles.splice(0).map((handle) => handle.close())); });

const workflow: AgentWorkflow = {
  id: "review", name: "Review", nodes: [
    { id: "review", kind: "approval", config: { approvalId: "release", reason: "Check the release first" } },
    { id: "output", kind: "output", config: { inputFrom: "nodes.review.approved" } }
  ], edges: [{ id: "review-output", source: "review", target: "output" }], outputNodeId: "output"
};

async function waiting(graph: AgentWorkflow = workflow) {
  const store = new InMemoryWorkflowRunStore();
  const server = await startStudioServer({ token: TOKEN, store, fixture: { workflow: graph, runnerOptions: {
    runtime: new OmegaRuntime({ providers: new ProviderRegistry() }), agents: []
  } } });
  handles.push(server);
  const started = await post(server, "/studio/v1/runs", { input: "release" });
  expect(started.status).toBe(200);
  const parked = await started.json();
  expect(parked.status).toBe("waiting");
  return { server, store, runId: parked.id as string, checkpointId: parked.checkpoints.at(-1).id as string };
}

function post(server: StudioServerHandle, route: string, body: unknown) {
  return fetch(server.url + route, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
}

const resume = (server: StudioServerHandle, runId: string, body: unknown) => post(server, `/studio/v1/runs/${encodeURIComponent(runId)}/resume`, body);

async function interruptsOf(server: StudioServerHandle, runId: string, status = "all"): Promise<StudioInterrupt[]> {
  const listed = await fetch(`${server.url}/studio/v1/interrupts?status=${status}&runId=${encodeURIComponent(runId)}`);
  expect(listed.status).toBe(200);
  return (await listed.json()).interrupts;
}

async function receiptsOf(server: StudioServerHandle, runId: string): Promise<StudioReceiptList["receipts"]> {
  const listed = await fetch(`${server.url}/studio/v1/receipts?runId=${encodeURIComponent(runId)}`);
  expect(listed.status).toBe(200);
  return (await listed.json()).receipts;
}

describe("POST /studio/v1/runs/{runId}/resume: a reject needs a reason", () => {
  it("refuses a reject with no reason: 422 invalid_decision on reason, and the run still waits", async () => {
    const { server, store, runId, checkpointId } = await waiting();
    const refused = await resume(server, runId, { checkpointId, approval: { nodeId: "review", approved: false } });
    expect(refused.status).toBe(422);
    expect((await refused.json()).error).toMatchObject({
      code: "invalid_decision", message: "Add a reason to reject: it is kept on the receipt and passed to the workflow", details: { field: "reason" }
    });
    const after = await store.get(runId);
    expect(after?.status).toBe("waiting");
    expect(after?.input.metadata?.workflowApprovals).toBeUndefined();
    expect((await interruptsOf(server, runId, "pending")).map((item) => item.nodeId)).toEqual(["review"]);
  });

  it("refuses a reject whose reason is blank: 422 invalid_decision on reason", async () => {
    const { server, store, runId, checkpointId } = await waiting();
    const refused = await resume(server, runId, { checkpointId, approval: { nodeId: "review", approved: false, reason: "  " } });
    expect(refused.status).toBe(422);
    expect((await refused.json()).error).toMatchObject({ code: "invalid_decision", details: { field: "reason" } });
    expect((await store.get(runId))?.status).toBe("waiting");
  });

  it("takes a reject with a reason: the run's approval, the gate's error and the resolved interrupt keep the reason", async () => {
    const { server, store, runId, checkpointId } = await waiting();
    const rejected = await resume(server, runId, { checkpointId, approval: { nodeId: "review", approved: false, reason: " not safe " } });
    expect(rejected.status).toBe(200);
    const receiptId = rejected.headers.get("studio-receipt-id");
    expect(receiptId).toEqual(expect.any(String));
    const run = await rejected.json();
    expect(run.status).toBe("refused");
    expect(JSON.stringify(run.steps.filter((step: { nodeId: string }) => step.nodeId === "review").at(-1))).toContain("Approval release was rejected: not safe");
    expect((await store.get(runId))?.input.metadata?.workflowApprovals).toEqual({ release: { approved: false, reason: "not safe" } });
    const [row] = await interruptsOf(server, runId);
    expect(row).toMatchObject({ nodeId: "review", status: "resolved", resolution: { decision: "reject", reason: "not safe", receiptId } });
    const receipt = (await receiptsOf(server, runId)).find((item) => item.id === receiptId);
    expect(receipt).toMatchObject({ action: "run.resume", detail: { nodeId: "review", decision: "reject", reason: "not safe", status: "refused" } });
  });

  it("refuses a reject with no reason sent in the legacy workflowApprovals bag too", async () => {
    const { server, store, runId, checkpointId } = await waiting();
    for (const value of [false, { approved: false }, { approved: false, reason: " " }]) {
      const refused = await resume(server, runId, { checkpointId, metadata: { workflowApprovals: { release: value } } });
      expect(refused.status).toBe(422);
      expect((await refused.json()).error).toMatchObject({ code: "invalid_decision", details: { field: "reason" } });
    }
    expect((await store.get(runId))?.status).toBe("waiting");
  });

  it("control: an approve with no reason is taken as before", async () => {
    const { server, store, runId, checkpointId } = await waiting();
    const approved = await resume(server, runId, { checkpointId, approval: { nodeId: "review", approved: true } });
    expect(approved.status).toBe(200);
    expect(await approved.json()).toMatchObject({ id: runId, status: "succeeded", output: true });
    expect((await store.get(runId))?.input.metadata?.workflowApprovals).toEqual({ release: true });
    const receiptId = approved.headers.get("studio-receipt-id");
    expect((await receiptsOf(server, runId)).find((item) => item.id === receiptId)?.detail)
      .toMatchObject({ nodeId: "review", decision: "approve", reason: null });
  });

  it("an approve with a reason keeps the reason, as the interrupts route does", async () => {
    const { server, store, runId, checkpointId } = await waiting();
    const approved = await resume(server, runId, { checkpointId, approval: { nodeId: "review", approved: true, reason: " Checked " } });
    expect(approved.status).toBe(200);
    expect(await approved.json()).toMatchObject({ id: runId, status: "succeeded" });
    expect((await store.get(runId))?.input.metadata?.workflowApprovals).toEqual({ release: { approved: true, reason: "Checked" } });
  });

  it("control: the interrupts route refuses a reject with no reason", async () => {
    const { server, runId } = await waiting();
    const [row] = await interruptsOf(server, runId, "pending");
    const refused = await post(server, `/studio/v1/interrupts/${encodeURIComponent(row!.id)}/resolve`, { decision: "reject" });
    expect(refused.status).toBe(422);
    expect((await refused.json()).error).toMatchObject({ code: "invalid_decision", details: { field: "reason" } });
  });
});

describe("POST /studio/v1/runs/{runId}/resume: approval decision allowlists", () => {
  it.each([
    { kind: "approve", value: true, allowed: "reject" },
    { kind: "approve", value: { approved: true }, allowed: "reject" },
    { kind: "reject", value: { approved: false, reason: "Hold the release" }, allowed: "approve" }
  ] as const)("refuses $kind from workflowApprovals ($value) when only $allowed is listed", async ({ kind, value, allowed }) => {
    const { server, store, runId, checkpointId } = await waiting({
      ...workflow,
      nodes: workflow.nodes.map((node) => node.id === "review" ? { ...node, config: { ...node.config, allowedDecisions: [allowed] } } : node),
      edges: [{ ...workflow.edges[0]!, condition: { path: "output.approved", equals: true } }]
    });
    const [row] = await interruptsOf(server, runId, "pending");
    const control = await post(server, `/studio/v1/interrupts/${encodeURIComponent(row!.id)}/resolve`, {
      decision: kind, ...(kind === "reject" ? { reason: "Hold the release" } : {})
    });
    expect(control.status).toBe(422);
    expect((await control.json()).error).toMatchObject({ code: "invalid_decision", details: { field: "decision", allowed: [allowed] } });

    const refused = await resume(server, runId, { checkpointId, metadata: { workflowApprovals: { release: value } } });
    expect.soft(refused.status).toBe(422);
    expect.soft((await refused.json()).error).toMatchObject({ code: "invalid_decision", details: { field: "decision", allowed: [allowed] } });
    const after = await store.get(runId);
    const gate = after?.run.steps.findLast((step) => step.nodeId === "review");
    expect.soft(after?.status, `Gate after resume request: ${JSON.stringify(gate?.output)}`).toBe("waiting");
    expect.soft(after?.run.checkpoints.at(-1)?.id).toBe(checkpointId);
    expect.soft(after?.input.metadata?.workflowApprovals).toBeUndefined();
    expect.soft(await interruptsOf(server, runId)).toMatchObject([{ id: row!.id, status: "pending", resolution: null }]);
    expect.soft((await receiptsOf(server, runId)).filter((item) => item.action === "run.resume")).toEqual([]);
  });
});

describe("interrupts lifted from a subworkflow's approval step", () => {
  it.each([
    { allowed: "reject", refused: "approve" },
    { allowed: "approve", refused: "reject" }
  ] as const)("lists only $allowed and refuses $refused on the child's approval", async ({ allowed, refused }) => {
    const child = defineWorkflow({ name: "Release review", steps: [
      approvalStep("check", { approvalId: "release", allowedDecisions: [allowed] })
    ] });
    const parent = defineWorkflow({ name: "Release", steps: [subworkflowStep("child", child)] });
    const { server, store, runId } = await waiting(parent.workflow);
    const [row] = await interruptsOf(server, runId, "pending");
    expect(row).toMatchObject({ kind: "approval", nodeId: "child", key: "child/release", status: "pending" });
    expect.soft(row?.decisions).toEqual([allowed]);
    const response = await post(server, `/studio/v1/interrupts/${encodeURIComponent(row!.id)}/resolve`, {
      decision: refused, ...(refused === "reject" ? { reason: "Hold the release" } : {})
    });
    expect.soft(response.status).toBe(422);
    expect.soft((await response.json()).error).toMatchObject({ code: "invalid_decision", details: { field: "decision", allowed: [allowed] } });
    expect.soft((await store.get(runId))?.status).toBe("waiting");
    expect.soft(await interruptsOf(server, runId)).toMatchObject([{ id: row!.id, status: "pending", resolution: null }]);
  });
});
