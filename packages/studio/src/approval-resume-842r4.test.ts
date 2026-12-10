import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { createOmegaAgent } from "@omega/agent-harness/agents";
import {
  approvalStep, createOmega, defineTool, defineWorkflow, InMemoryWorkflowRunStore, mapStep, OmegaRuntime, ProviderRegistry,
  toolStep, workflowRunApprovalRequests, workflowRunRecord, type AgentWorkflow, type JsonObject
} from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { omegaAgentEntry, omegaAgentEntryKind } from "@omega/studio-adapter-omega-agents";
import { STUDIO_DECISION_REASON_LIMIT, withStudioToken, type StudioReceiptList } from "@omega/studio-protocol";
import { StudioClient, listInterrupts, resolveInterrupt } from "@omega/studio-protocol/client";
import { interruptsOfRecord } from "./interrupts/projection.js";
import { startStudioServer, type StudioServerHandle } from "./server.js";
import { StudioDevStore } from "./store/dev-store.js";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

function request(server: StudioServerHandle, route: string, body?: unknown) {
  return fetch(server.url + route, withStudioToken(server.token, body === undefined ? undefined : {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body)
  }));
}

async function serveWorkflow(workflow: AgentWorkflow) {
  const store = new InMemoryWorkflowRunStore();
  const server = await startStudioServer({ store, fixture: { workflow, runnerOptions: {
    runtime: new OmegaRuntime({ providers: new ProviderRegistry() }), agents: []
  } } });
  cleanups.push(() => server.close());
  return { server, store, client: new StudioClient({ baseUrl: server.url, token: server.token }) };
}

async function start(server: StudioServerHandle, input: unknown) {
  const response = await request(server, "/studio/v1/runs", { input });
  expect(response.status).toBe(200);
  const waiting = await response.json();
  expect(waiting.status).toBe("waiting");
  return waiting;
}

async function resume(server: StudioServerHandle, runId: string, body: object) {
  const response = await request(server, `/studio/v1/runs/${encodeURIComponent(runId)}/resume`, body);
  const run = await response.json();
  expect(response.status, JSON.stringify(run)).toBe(200);
  const list = await request(server, `/studio/v1/receipts?runId=${encodeURIComponent(runId)}`);
  expect(list.status).toBe(200);
  const receipts: StudioReceiptList = await list.json();
  const receipt = receipts.receipts.find((row) => row.id === response.headers.get("studio-receipt-id"));
  expect(receipt).toMatchObject({ action: "run.resume", runId });
  return { run, receipt: receipt! };
}

it("projects the declaring step's decisions and edit schema onto a checkpoint Send approval", async () => {
  const inputSchema: JsonObject = { type: "object", required: ["amount"], properties: { amount: { type: "integer" } } };
  const input = { amount: 12 };
  const dispatch = defineTool({ name: "dispatch-review", description: "Dispatch a review", returnsCommand: true,
    inputSchema: { type: "object" }, execute: () => ({ omegaCommand: { send: [{ node: "gate", input }] } }) });
  const workflow = defineWorkflow({ name: "Sent review", steps: [
    toolStep("dispatch", dispatch), approvalStep("gate", { allowedDecisions: ["edit"], inputSchema })
  ] });
  const run = await createOmega().runWorkflow(workflow, {});
  expect(run.status).toBe("waiting");
  const checkpoint = run.checkpoints.at(-1)!;
  const [sendId] = checkpoint.nextNodeIds;
  expect(sendId).toMatch(/^send:/u);
  expect(checkpoint.state.sendInstances).toMatchObject({ [sendId!]: { node: "gate", input } });
  const rows = interruptsOfRecord(workflowRunRecord({ workflow: workflow.workflow, input: { input: {} }, run }));
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ kind: "approval", nodeId: sendId, checkpointId: checkpoint.id, input });
  expect(rows[0]).toMatchObject({ decisions: ["edit"], allowedDecisions: ["edit"], inputSchema });
});

it("audits the mixed outcomes of a per-call resume instead of reporting a blanket approval", async () => {
  const root = await mkdtemp(join(tmpdir(), "studio-resume-audit-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, "accepted.txt"), "before");
  await writeFile(join(root, "denied.txt"), "before");
  const entry = omegaAgentEntry({ id: "guarded", name: "Guarded", create: () => createOmegaAgent({ workspaceRoot: root,
    durableApprovals: true, provider: functionModel({ id: "guarded-audit", stream: true, respond(request) {
      return request.messages.some((message) => message.role === "tool") ? "done" : { toolCalls: [
        { id: "call-a", name: "workspace_edit", arguments: { path: "accepted.txt", oldText: "before", newText: "after" } },
        { id: "call-b", name: "workspace_edit", arguments: { path: "denied.txt", oldText: "before", newText: "after" } }
      ] };
    } }) }) });
  const devStore = await StudioDevStore.open({ location: join(root, "studio.sqlite") });
  cleanups.push(() => devStore.close());
  const server = await startStudioServer({ devStore, project: { root, name: "Guarded", source: "manifest", secretValues: [], entries: [
    { id: "guarded", kind: "omega-agent", label: "Guarded", source: { module: "guarded.ts", export: "guarded" }, body: omegaAgentEntryKind.load(entry) }
  ] } });
  cleanups.push(() => server.close());
  const client = new StudioClient({ baseUrl: server.url, token: server.token });
  const thread = await client.createThread({ entryId: "guarded" });
  const waiting = await client.sendChatMessage(thread.id, { message: "Edit both files." });
  expect(waiting.status).toBe("waiting");
  const { interrupts } = await listInterrupts(client, { runId: waiting.id });
  expect(interrupts).toHaveLength(1);
  const [row] = interrupts;
  const calls = Object.fromEntries((row!.input as { requests: { callId: string; arguments: { path: string } }[] }).requests
    .map(({ callId, arguments: args }) => [callId, args.path === "accepted.txt"]));
  expect(Object.values(calls).sort()).toEqual([false, true]);
  const { run, receipt } = await resume(server, waiting.id, {
    checkpointId: row!.checkpointId, metadata: { workflowApprovals: { [row!.key]: { approved: true, calls } } }
  });
  expect(run.status).toBe("succeeded");
  expect(await readFile(join(root, "accepted.txt"), "utf8")).toBe("after");
  expect(await readFile(join(root, "denied.txt"), "utf8")).toBe("before");
  expect.soft(receipt.detail?.decision).not.toBe("approve");
  expect(receipt.detail).toMatchObject({ calls });
});

it.each([
  { label: "surrounding whitespace", text: "Release reviewed" },
  { label: "a reason near the size limit", text: "r".repeat(STUDIO_DECISION_REASON_LIMIT - 4) }
])("uses the same trimmed legacy reason in Core and the receipt for $label", async ({ text }) => {
  const workflow = defineWorkflow({ name: "Release review", steps: [approvalStep("gate", { approvalId: "release" })] });
  const { server, store } = await serveWorkflow(workflow.workflow);
  const waiting = await start(server, { artifact: "sample" });
  const { run, receipt } = await resume(server, waiting.id, {
    checkpointId: waiting.checkpoints.at(-1).id,
    metadata: { workflowApprovals: { release: { approved: true, reason: ` \t${text} \n` } } }
  });
  expect(run.status).toBe("succeeded");
  expect(receipt.detail).toMatchObject({ decision: "approve", reason: text });
  const core = (await store.get(waiting.id))?.run.steps.filter((step) => step.nodeId === "gate").at(-1);
  expect(core?.output).toMatchObject({ approved: true, reason: receipt.detail!.reason });
});

it("lists distinct Core and Studio review identities for two runs of the same gate", async () => {
  const workflow = defineWorkflow({ name: "Release review", steps: [approvalStep("gate", { approvalId: "release" })] });
  const { server, store, client } = await serveWorkflow(workflow.workflow);
  const runs = [await start(server, { amount: 12 }), await start(server, { amount: 12 })];
  const coreIds = new Set<string>();
  const studioIds = new Set<string>();
  for (const { id } of runs) {
    const record = await store.get(id);
    expect(record).toBeDefined();
    const core = workflowRunApprovalRequests(record!);
    expect(core).toMatchObject([{ runId: id, nodeId: "gate", input: { amount: 12 } }]);
    coreIds.add(core[0]!.id);
    const { interrupts } = await listInterrupts(client, { runId: id });
    expect(interrupts).toMatchObject([{ runId: id, nodeId: "gate", status: "pending", input: { amount: 12 } }]);
    studioIds.add(interrupts[0]!.id);
  }
  expect(coreIds.size).toBe(runs.length);
  expect(studioIds.size).toBe(runs.length);
});

it("refuses a node-targeted decision when two map items need review", async () => {
  const item = defineWorkflow({ name: "Item review", steps: [approvalStep("gate", { approvalId: "release" })] });
  const workflow = defineWorkflow({ name: "Batch review", steps: [mapStep("items", item)] });
  const { server, client } = await serveWorkflow(workflow.workflow);
  const waiting = await start(server, [{ amount: 12 }, { amount: 84 }]);
  const { interrupts } = await listInterrupts(client, { runId: waiting.id });
  expect(interrupts).toHaveLength(2);
  const first = interrupts.find((row) => row.key === "items[0]/release");
  const second = interrupts.find((row) => row.key === "items[1]/release");
  expect(first).toMatchObject({ nodeId: "items", input: { amount: 12 }, status: "pending" });
  expect(second).toMatchObject({ nodeId: "items", input: { amount: 84 }, status: "pending" });
  const response = await request(server, `/studio/v1/runs/${encodeURIComponent(waiting.id)}/resume`, {
    checkpointId: second!.checkpointId, approval: { approved: true, nodeId: second!.nodeId }
  });
  expect(response.status).toBe(422);
  expect(response.headers.get("studio-receipt-id")).toBeNull();
  const after = (await listInterrupts(client, { runId: waiting.id, status: "all" })).interrupts;
  expect(after).toHaveLength(2);
  expect(after).toEqual(expect.arrayContaining(interrupts.map(({ id, key }) =>
    expect.objectContaining({ id, key, status: "pending", resolution: null }))));
});

it("resolving the second listed map approval leaves the first item pending", async () => {
  const item = defineWorkflow({ name: "Item review", steps: [approvalStep("gate", { approvalId: "release" })] });
  const workflow = defineWorkflow({ name: "Batch review", steps: [mapStep("items", item)] });
  const { server, client } = await serveWorkflow(workflow.workflow);
  const waiting = await start(server, [{ amount: 12 }, { amount: 84 }]);
  const list = async () => (await listInterrupts(client, { runId: waiting.id, status: "all" })).interrupts;
  const rows = await list();
  expect(rows).toHaveLength(2);
  const first = rows.find((row) => row.key === "items[0]/release");
  const second = rows.find((row) => row.key === "items[1]/release");
  expect(first).toMatchObject({ input: { amount: 12 }, status: "pending" });
  expect(second).toMatchObject({ input: { amount: 84 }, status: "pending" });
  await resolveInterrupt(client, second!.id, { decision: "approve" });
  expect(await list()).toEqual(expect.arrayContaining([
    expect.objectContaining({ key: first!.key, status: "pending", resolution: null }),
    expect.objectContaining({ id: second!.id, key: second!.key, status: "resolved", resolution: expect.objectContaining({ decision: "approve" }) })
  ]));
});
