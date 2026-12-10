import { afterEach, describe, expect, it } from "vitest";
import { approvalStep, defineWorkflow, InMemoryWorkflowRunStore, OmegaRuntime, ProviderRegistry, subworkflowStep, type AgentWorkflow, type JsonValue } from "@omega/core";
import { withStudioToken, type StudioInterruptList, type StudioReceiptList } from "@omega/studio-protocol";
import { startStudioServer, type StudioServerHandle } from "./server.js";

const handles: StudioServerHandle[] = [];
afterEach(async () => { await Promise.all(handles.splice(0).map((handle) => handle.close())); });

async function start(workflow: AgentWorkflow) {
  const store = new InMemoryWorkflowRunStore();
  const server = await startStudioServer({ store, fixture: { workflow, runnerOptions: {
    runtime: new OmegaRuntime({ providers: new ProviderRegistry() }), agents: []
  } } });
  handles.push(server);
  const request = (path: string, body?: unknown, headers?: Record<string, string>) => fetch(server.url + path, withStudioToken(server.token, {
    ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json", ...headers } })
  }));
  const started = await request("/studio/v1/runs", { input: "release" });
  expect(started.status).toBe(200);
  const { id, status, checkpoints } = await started.json();
  expect(status).toBe("waiting");
  const checkpointId = checkpoints.at(-1).id as string;
  const run = `/studio/v1/runs/${encodeURIComponent(id)}`;
  const rows = async () => (await (await request(`/studio/v1/interrupts?runId=${encodeURIComponent(id)}&status=all`)).json() as StudioInterruptList).interrupts;
  const decisionReceipts = async () => (await (await request(`/studio/v1/receipts?runId=${encodeURIComponent(id)}`)).json() as StudioReceiptList).receipts
    .filter((item) => item.action === "run.resume" || item.action === "interrupt.resolve");
  const noDecision = async () => {
    const record = await store.get(id);
    expect(record?.status).toBe("waiting");
    expect(record?.run.checkpoints.at(-1)?.id).toBe(checkpointId);
    expect(record?.input.metadata?.workflowApprovals).toBeUndefined();
    const pending = await rows();
    expect(pending.length).toBeGreaterThan(0);
    for (const row of pending) expect(row).toMatchObject({ status: "pending", resolution: null });
    expect(await decisionReceipts()).toEqual([]);
  };
  return { rows, resumeReceipts: decisionReceipts, noDecision,
    resolve: (id: string, decision: object) => request(`/studio/v1/interrupts/${encodeURIComponent(id)}/resolve`, decision),
    resume: (decision: object, headers?: Record<string, string>) => request(`${run}/resume`, { checkpointId, ...decision }, headers),
    continue: (answer: object) => request(`${run}/continue`, { checkpointId, answer })
  };
}

const oneGate = (allowedDecisions: JsonValue): AgentWorkflow => ({ id: "review", name: "Review", edges: [], nodes: [{ id: "gate", kind: "approval",
  config: { approvalId: "release", allowedDecisions, inputSchema: { type: "object" } } }] });

async function expectRefusal(response: Response, allowed: string[]) {
  expect(response.status).toBe(422);
  expect((await response.json()).error).toMatchObject({ code: "invalid_decision", details: { field: "decision", allowed } });
}

describe("run approval decisions at the waiting checkpoint", () => {
  it.each([
    { name: "a malformed list", list: "approve", allowed: [] },
    { name: "an edit-only list", list: ["edit"], allowed: ["edit"] }
  ])("refuses a plain node-targeted approval under $name, including an async request", async ({ list, allowed }) => {
    const run = await start(oneGate(list));
    await expectRefusal(await run.resume({ approval: { nodeId: "gate", approved: true } }, { prefer: "respond-async" }), allowed);
    await run.noDecision();
  });

  it.each([
    { id: "other", approvalId: "release", listed: "reject", allowed: ["reject"] },
    { id: "release", approvalId: "other", listed: "reject", allowed: ["reject"] },
    { id: "other", approvalId: "release", listed: "approve", allowed: [] }
  ])("checks both pending gates when $id also reads the submitted key and lists $listed", async ({ id, approvalId, listed, allowed }) => {
    const graph = oneGate(["approve"]);
    const run = await start({ ...graph, nodes: [...graph.nodes, { id, kind: "approval", config: { approvalId, allowedDecisions: [listed] } }] });
    await expectRefusal(await run.resume({ metadata: { workflowApprovals: { release: true } } }), allowed);
    await run.noDecision();
  });

  it("checks the child step when the request names a lifted approval key", async () => {
    const child = defineWorkflow({ name: "Child Review", steps: [approvalStep("gate", { approvalId: "release", allowedDecisions: ["reject"] })] });
    const run = await start(defineWorkflow({ name: "Parent Review", steps: [subworkflowStep("child", child)] }).workflow);
    await expectRefusal(await run.resume({ metadata: { workflowApprovals: { "child/release": true } } }), ["reject"]);
    await run.noDecision();
  });

  it("checks the pass-scoped key and records only the accepted decision", async () => {
    const graph = oneGate(["approve"]);
    const run = await start({ ...graph, nodes: [{ id: "input", kind: "input" }, ...graph.nodes, { id: "output", kind: "output" }], edges: [
      { id: "input-gate", source: "input", target: "gate" },
      { id: "retry", source: "gate", target: "input", loop: { until: { path: "output.approved", equals: true }, maxPasses: 2 } },
      { id: "exit", source: "gate", target: "output", kind: "fallback" }
    ] });
    expect(await run.rows()).toMatchObject([{ key: "release#pass1", status: "pending" }]);
    await expectRefusal(await run.resume({ metadata: { workflowApprovals: { "release#pass1": { approved: false, reason: "Hold" } } } }), ["approve"]);
    await run.noDecision();
    const accepted = await run.resume({ metadata: { workflowApprovals: { "release#pass1": true } } });
    expect(accepted.status).toBe(200);
    expect(await accepted.json()).toMatchObject({ status: "succeeded", steps: expect.arrayContaining([
      expect.objectContaining({ nodeId: "gate", output: expect.objectContaining({ approvalId: "release#pass1", approved: true }) })
    ]) });
    expect(await run.resumeReceipts()).toMatchObject([{ detail: { key: "release#pass1", decision: "approve" } }]);
    expect(await run.rows()).toMatchObject([{ key: "release#pass1", status: "resolved", resolution: { decision: "approve" } }]);
  });

  it("does not accept a native approval ID as an explicit Continue answer", async () => {
    const run = await start(oneGate(["reject"]));
    const continued = await run.continue({ interruptId: "release", value: { approved: true } });
    expect(continued.status).toBe(409);
    expect((await continued.json()).error).toMatchObject({ code: "invalid_run", details: { refusal: "interrupt_not_pending" } });
    await run.noDecision();
  });
});

it.each(["resume", "resolve"] as const)("refuses an ambiguous child approval key on %s before taking a decision", async (route) => {
  const child: AgentWorkflow = { id: "review", name: "Review", edges: [], nodes: [
    { id: "gate", kind: "approval", config: { approvalId: "release", allowedDecisions: ["approve"] } },
    { id: "release", kind: "approval", config: { approvalId: "other", allowedDecisions: ["approve"] } }
  ] };
  const run = await start(defineWorkflow({ name: "Parent Review", steps: [subworkflowStep("child", child)] }).workflow);
  const rows = await run.rows();
  expect(rows.map((row) => row.key).sort()).toEqual(["child/other", "child/release"]);
  const row = rows.find((row) => row.key === "child/release")!;
  const response = route === "resume"
    ? await run.resume({ metadata: { workflowApprovals: { "child/release": true } } })
    : await run.resolve(row.id, { decision: "approve" });
  expect.soft(response.status).toBe(422);
  expect.soft((await response.json()).error).toMatchObject({ code: "invalid_decision", details: { field: "decision", allowed: [] } });
  await run.noDecision();
});
