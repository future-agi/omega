import { afterEach, expect, it, vi } from "vitest";
import {
  agent, agentStep, approvalStep, defineTool, defineWorkflow, InMemoryWorkflowRunStore, mapStep, OmegaRuntime,
  ProviderRegistry, toolStep, type AgentWorkflow, type JsonObject
} from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { withStudioToken, type StudioForkResult, type StudioInterruptList, type StudioReceiptList, type StudioRunView } from "@omega/studio-protocol";
import { startStudioServer } from "./server.js";
import { StudioDevStore } from "./store/dev-store.js";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

type Shape = "one" | "two" | "loop" | "map";

async function fixture(shape: Shape, { expires = false, customStore = false } = {}) {
  const effect = vi.fn(() => "recorded");
  const rendered = vi.fn(() => "done");
  const provider = functionModel({ id: "verify-a-scripted", respond: rendered });
  const reporter = agent({ id: "review-reporter", name: "Review reporter", instructions: "Report the result", model: provider.id, memory: false });
  const publish = defineTool({ name: "record-review", description: "Record the reviewed result", inputSchema: { type: "object" }, execute: effect });
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider) });
  runtime.tools.register(publish);
  const review = (id: string) => approvalStep(id, { approvalId: "release", inputFrom: "input", ...(expires ? { expiresAfterMs: 200 } : {}) });
  const afterReview = () => [toolStep("record", publish, { inputFrom: "input" }), agentStep("report", reporter, { inline: true })];
  const item = defineWorkflow({ name: "Review item", steps: [review("gate"), ...afterReview()] });
  const workflow: AgentWorkflow = shape === "loop" ? {
    id: "repeat-review", name: "Repeat review", entryNodeIds: ["packet"], outputNodeId: "result",
    nodes: [{ id: "packet", kind: "workflow", config: { workflow: item.workflow as unknown as JsonObject } }, { id: "result", kind: "output" }],
    edges: [{ id: "repeat", source: "packet", target: "packet", loop: { maxPasses: 2, until: { path: "output.stop", equals: true } } },
      { id: "exit", source: "packet", target: "result", kind: "fallback" }]
  } : defineWorkflow({ name: `Review ${shape}`, steps: shape === "map" ? [mapStep("items", item)]
    : shape === "one" ? [review("gate"), ...afterReview()]
      : [review("first"), review("second"), ...afterReview()] }).workflow;
  const store = new InMemoryWorkflowRunStore();
  const devStore = customStore ? undefined : await StudioDevStore.open({ location: ":memory:" });
  if (devStore !== undefined) cleanup.push(() => devStore.close());
  const server = await startStudioServer({ ...(devStore === undefined ? { store } : { devStore }), fixture: { workflow,
    runnerOptions: { runtime, agents: [], ...(expires ? { now: () => 1_000 } : {}) } } });
  cleanup.push(() => server.close());
  const request = (path: string, body?: unknown) => fetch(`${server.url}/studio/v1${path}`, withStudioToken(server.token, body === undefined ? undefined : {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body)
  }));
  const read = async <T>(response: Response, status: number) => {
    const text = await response.text();
    expect(response.status, text).toBe(status);
    return JSON.parse(text) as T;
  };
  const runPath = (id: string) => `/runs/${encodeURIComponent(id)}`;
  const get = (id: string) => request(runPath(id)).then(response => read<StudioRunView>(response, 200));
  const start = async () => {
    const run = await read<StudioRunView>(await request("/runs", { input: shape === "map" ? [{ amount: 21 }, { amount: 34 }] : { amount: 21 } }), 200);
    expect(run.status).toBe("waiting");
    return run;
  };
  const list = async (id: string) => (await read<StudioInterruptList>(await request(`/interrupts?runId=${encodeURIComponent(id)}&status=all`), 200)).interrupts;
  const receipts = async (id: string) => (await read<StudioReceiptList>(await request(`/receipts?runId=${encodeURIComponent(id)}`), 200)).receipts.map(row => row.id).sort();
  const resumeWith = (run: StudioRunView, extra: object) => request(`${runPath(run.id)}/resume`, { checkpointId: run.lastCheckpointId, ...extra });
  const resume = (run: StudioRunView, key: string, extra?: object) => resumeWith(run, { metadata: { workflowApprovals: { [key]: true } }, ...extra });
  const decide = (rowId: string) => request(`/interrupts/${encodeURIComponent(rowId)}/resolve`, { decision: "approve" });
  const fork = async (run: StudioRunView, checkpointId: string) => (await read<StudioForkResult>(await request(`${runPath(run.id)}/fork`, {
    checkpointId, reason: "Verify isolated review"
  }), 201)).run;
  const refuse = async (head: StudioRunView, go: () => Promise<Response>, statuses = [409, 422, 404]) => {
    const before = await receipts(head.id);
    const count = effect.mock.calls.length;
    const reports = rendered.mock.calls.length;
    const response = await go();
    const text = await response.text();
    expect.soft(statuses, `HTTP ${response.status}; body prefix: ${text.slice(0, 280)}`).toContain(response.status);
    expect.soft(response.headers.get("studio-receipt-id")).toBeNull();
    expect.soft(await receipts(head.id)).toEqual(before);
    expect.soft((await get(head.id)).lastCheckpointId).toBe(head.lastCheckpointId);
    expect.soft(effect).toHaveBeenCalledTimes(count);
    expect(rendered).toHaveBeenCalledTimes(reports);
  };
  return { start, get, store, list, read, resume, resumeWith, decide, fork, refuse, receipts, effect };
}

it.each(["two", "loop"] as const)("refuses copies of the first decision on a later %s gate", async shape => {
  const f = await fixture(shape), first = await f.start(), approval = first.approvals![0]!;
  const row = (await f.list(first.id))[0]!;
  const resolved = await f.decide(row.id);
  expect(resolved.status).toBe(200);
  const later = await f.get(first.id);
  expect(later.status).toBe("waiting");
  expect(later.approvals![0]!.id).not.toBe(approval.id);
  await f.refuse(later, () => f.resume(later, approval.id));
  await f.refuse(later, () => f.decide(row.id));
});

it("refuses another run's displayed identity at the requesting run's checkpoint", async () => {
  const f = await fixture("one"), first = await f.start(), other = await f.start();
  await f.refuse(other, () => f.resume(other, first.approvals![0]!.id));
});

it("refuses a parent's displayed identity on an independent fork", async () => {
  const f = await fixture("one"), parent = await f.start();
  const forkPoint = parent.checkpoints?.find(checkpoint => checkpoint.phase === "after_superstep");
  expect(forkPoint).toBeDefined();
  const fork = await f.fork(parent, forkPoint!.id);
  expect(fork.id).not.toBe(parent.id);
  expect(fork.status).toBe("waiting");
  expect(fork.approvals![0]!.approvalId).toBe(parent.approvals![0]!.approvalId);
  await f.refuse(fork, () => f.resume(fork, parent.approvals![0]!.id));
});

it("consumes an interrupt decision and its checkpoint before the next submission", async () => {
  const f = await fixture("one"), head = await f.start(), row = (await f.list(head.id))[0]!;
  expect((await f.decide(row.id)).status).toBe(200);
  const finished = await f.get(head.id);
  expect(finished.status).toBe("succeeded");
  expect(f.effect).toHaveBeenCalledTimes(1);
  await f.refuse(finished, () => f.decide(row.id));
  await f.refuse(finished, () => f.resume(head, head.approvals![0]!.id));
});

it("refuses displayed identities after review arguments change under the same checkpoint", async () => {
  const f = await fixture("one", { customStore: true }), before = await f.start();
  const displayed = before.approvals![0]!, row = (await f.list(before.id))[0]!;
  const record = (await f.store.get(before.id))!, checkpoint = structuredClone(record.run.checkpoints.at(-1)!);
  const steps = checkpoint.state.steps as JsonObject[];
  (steps.find(step => step.nodeId === "gate")!.waiting as JsonObject).input = { amount: 999 };
  await f.store.save({ ...record, run: { ...record.run, checkpoints: [...record.run.checkpoints.slice(0, -1), checkpoint] } });
  const changed = await f.get(before.id);
  expect(changed.approvals![0]).toMatchObject({ checkpointId: displayed.checkpointId, input: { amount: 999 } });
  expect(changed.approvals![0]!.id).not.toBe(displayed.id);
  await f.refuse(changed, () => f.resume(changed, displayed.id));
  await f.refuse(changed, () => f.decide(row.id));
});

it("refuses expired review through decision and resume routes", async () => {
  const f = await fixture("one", { expires: true }), head = await f.start();
  expect(head.approvals![0]!.expiresAt).toBe("1970-01-01T00:00:01.200Z");
  const row = (await f.list(head.id))[0]!;
  await f.refuse(head, () => f.decide(row.id));
  await f.refuse(head, () => f.resume(head, head.approvals![0]!.id));
});

it("refuses a reused native gate alias on a later gate even with the current checkpoint", async () => {
  const f = await fixture("two"), head = await f.start(), approval = head.approvals![0]!;
  const later = await f.read<StudioRunView>(await f.resume(head, approval.id), 200);
  expect(later.approvals![0]!.approvalId).toBe(approval.approvalId);
  await f.refuse(later, () => f.resume(later, approval.approvalId));
});

it("refuses a retained node target from the preceding loop pass", async () => {
  const f = await fixture("loop"), head = await f.start(), approval = head.approvals![0]!;
  const later = await f.read<StudioRunView>(await f.resume(head, approval.id), 200);
  expect(later.approvals![0]!.nodeId).toBe(approval.nodeId);
  await f.refuse(later, () => f.resumeWith(head, { approval: { approved: true, nodeId: approval.nodeId } }));
});

it("refuses a shared map node target and applies a listed choice only to the selected item", async () => {
  const f = await fixture("map"), head = await f.start();
  const rows = await f.list(head.id);
  expect(rows).toHaveLength(2);
  await f.refuse(head, () => f.resumeWith(head, { approval: { approved: true, nodeId: "items" } }), [422]);
  const second = rows.find(row => (row.input as JsonObject).amount === 34)!;
  const resolved = await f.decide(second.id);
  expect(resolved.status).toBe(200);
  const later = await f.get(head.id);
  expect(later.approvals).toMatchObject([{ input: { amount: 21 } }]);
  expect(f.effect.mock.calls).toMatchObject([[{ amount: 34 }, expect.anything()]]);
  await f.refuse(later, () => f.decide(second.id));
});


it("admits only one decision when resume and interrupt resolution claim the same checkpoint", async () => {
  const f = await fixture("one"), head = await f.start(), row = (await f.list(head.id))[0]!;
  const before = await f.receipts(head.id);
  const responses = await Promise.all([f.resume(head, head.approvals![0]!.id), f.decide(row.id)]);
  expect(responses.map(response => response.status).sort()).toEqual([200, 409]);
  expect(responses.find(response => response.status === 409)?.headers.get("studio-receipt-id")).toBeNull();
  expect((await f.receipts(head.id)).filter(id => !before.includes(id))).toHaveLength(1);
  expect(f.effect).toHaveBeenCalledTimes(1);
});
