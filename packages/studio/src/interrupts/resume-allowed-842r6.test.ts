import { afterEach, expect, it } from "vitest";
import { InMemoryWorkflowRunStore, type AgentWorkflow } from "@omega/core";
import { withStudioToken, type StudioInterruptList, type StudioReceiptList, type StudioRunView } from "@omega/studio-protocol";
import { startStudioServer, type StudioServerHandle } from "../server.js";

let server: StudioServerHandle | undefined;
afterEach(async () => { await server?.close(); server = undefined; });

it("refuses respond through run resume when the approval excludes it, matching interrupts", async () => {
  const workflow: AgentWorkflow = {
    id: "response-policy", name: "Response policy", outputNodeId: "output",
    nodes: [
      { id: "review", kind: "approval", config: { approvalId: "release", allowedDecisions: ["approve", "reject"] } },
      { id: "output", kind: "output", config: { inputFrom: "nodes.review.response" } }
    ],
    edges: [{ id: "declined", source: "review", target: "output", condition: { path: "output.approved", equals: false } }]
  };
  const store = new InMemoryWorkflowRunStore();
  server = await startStudioServer({ store, fixture: { workflow } });
  const request = (path: string, body?: unknown) => fetch(`${server!.url}/studio/v1${path}`, withStudioToken(server!.token,
    body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }));
  const started = await request("/runs", { input: "release" });
  expect(started.status).toBe(200);
  const run = await started.json() as StudioRunView;
  expect(run.status).toBe("waiting");
  const checkpointId = run.checkpoints.at(-1)!.id;
  const list = async () => ((await (await request(`/interrupts?runId=${run.id}&status=all`)).json()) as StudioInterruptList).interrupts;
  const [row] = await list();
  expect(row).toMatchObject({ key: "release", decisions: ["approve", "reject"], status: "pending" });
  const response = "Mention the migration.";
  const control = await request(`/interrupts/${encodeURIComponent(row!.id)}/resolve`, { decision: "respond", response });
  expect(control.status).toBe(422);
  const { error } = await control.json();
  expect(error).toMatchObject({ code: "invalid_decision", details: { field: "decision", allowed: ["approve", "reject"] } });

  const resumed = await request(`/runs/${run.id}/resume`, { checkpointId, metadata: { workflowApprovals: { release: { approved: false, response } } } });
  expect(resumed.status).toBe(422);
  expect((await resumed.json()).error).toEqual(error);
  expect((await store.get(run.id))?.run.checkpoints.at(-1)?.id).toBe(checkpointId);
  expect(await list()).toMatchObject([{ id: row!.id, status: "pending", resolution: null }]);
  const { receipts } = await (await request(`/receipts?runId=${run.id}`)).json() as StudioReceiptList;
  expect(receipts.some(receipt => receipt.action === "run.resume")).toBe(false);
});
