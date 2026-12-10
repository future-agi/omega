import { afterEach, expect, it, vi } from "vitest";
import {
  approvalStep, defineTool, defineWorkflow, InMemoryWorkflowRunStore, OmegaRuntime, ProviderRegistry, toolStep
} from "@omega/core";
import { withStudioToken, type StudioReceiptList, type StudioRunView } from "@omega/studio-protocol";
import { startStudioServer, type StudioServerHandle } from "./server.js";

const cleanup: StudioServerHandle[] = [];
afterEach(async () => { await Promise.all(cleanup.splice(0).map(server => server.close())); });

async function fixture(expiresAfterMs?: number) {
  const publish = vi.fn(() => "published");
  const effect = defineTool({ name: "publish", description: "Publish the reviewed release", inputSchema: { type: "object" }, execute: publish });
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry() });
  runtime.tools.register(effect);
  const { workflow } = defineWorkflow({ name: "Two approval occurrences", steps: [
    approvalStep("first", { approvalId: "release", ...(expiresAfterMs === undefined ? {} : { expiresAfterMs }) }),
    approvalStep("second", { approvalId: "release" }), toolStep("effect", effect)
  ] });
  const store = new InMemoryWorkflowRunStore();
  const server = await startStudioServer({ store, fixture: { workflow, runnerOptions: { runtime, agents: [],
    ...(expiresAfterMs === undefined ? {} : { now: () => 1_000 }) } } });
  cleanup.push(server);
  const request = (path: string, body?: unknown) => fetch(server.url + path, withStudioToken(server.token, body === undefined ? undefined : {
    method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" }
  }));
  const start = async () => {
    const response = await request("/studio/v1/runs", { input: { amount: 12 } });
    expect(response.status).toBe(200);
    const run = await response.json() as StudioRunView;
    expect(run.status).toBe("waiting");
    return run;
  };
  const resume = (run: StudioRunView, binding: string, extra?: object) => request(`/studio/v1/runs/${encodeURIComponent(run.id)}/resume`, {
    checkpointId: run.lastCheckpointId, metadata: { workflowApprovals: { [binding]: true } }, ...extra
  });
  const receipts = async (run: StudioRunView) => ((await (await request(`/studio/v1/receipts?runId=${encodeURIComponent(run.id)}`)).json()) as StudioReceiptList)
    .receipts.filter(receipt => receipt.action === "run.resume");
  return { publish, store, start, resume, receipts };
}

it("refuses copied and consumed review IDs without another receipt or tool execution", async () => {
  const f = await fixture();
  const left = await f.start(), right = await f.start();
  const binding = left.approvals![0]!.id;
  const wrongRun = await f.resume(right, binding);
  expect(wrongRun.status).toBe(409);
  expect(wrongRun.headers.get("studio-receipt-id")).toBeNull();
  expect(await f.receipts(right)).toEqual([]);
  expect((await f.store.get(right.id))?.run.checkpoints.at(-1)?.id).toBe(right.lastCheckpointId);

  const movedInput = await f.resume(left, binding, { input: { amount: 99 } });
  expect(movedInput.status).toBe(409);
  expect(movedInput.headers.get("studio-receipt-id")).toBeNull();
  expect(await f.receipts(left)).toEqual([]);
  const approved = await f.resume(left, binding);
  expect(approved.status).toBe(200);
  const next = await approved.json() as StudioRunView;
  expect(next.approvals).toMatchObject([{ nodeId: "second", approvalId: "release" }]);
  expect(next.approvals![0]!.id).not.toBe(binding);
  for (const run of [left, next]) {
    const stale = await f.resume(run, binding);
    expect(stale.status).toBe(409);
    expect(stale.headers.get("studio-receipt-id")).toBeNull();
  }
  expect(await f.receipts(left)).toMatchObject([{ detail: { approvalBinding: binding, decision: "approve" } }]);
  expect(f.publish).not.toHaveBeenCalled();
  expect((await f.resume(next, next.approvals![0]!.id)).status).toBe(200);
  expect(f.publish).toHaveBeenCalledTimes(1);
});

it("refuses an expired approval without a receipt or side effect", async () => {
  const f = await fixture(250);
  const run = await f.start();
  expect(run.approvals![0]!.expiresAt).toBe("1970-01-01T00:00:01.250Z");
  const refused = await f.resume(run, run.approvals![0]!.id);
  expect(refused.status).toBe(409);
  expect(refused.headers.get("studio-receipt-id")).toBeNull();
  expect(await f.receipts(run)).toEqual([]);
  expect((await f.store.get(run.id))?.run.checkpoints.at(-1)?.id).toBe(run.lastCheckpointId);
  expect(f.publish).not.toHaveBeenCalled();
});
