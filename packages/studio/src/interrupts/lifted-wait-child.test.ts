// A wait lifted from an embedded child (a subworkflow or map step's own wait) is listed on the parent step, as
// core reports it, and names the child step it belongs to: `childNodeId` in the graph's namespaced form
// (`parent:child`, one segment per nesting level, a map invocation by its map node) and that step's label.
// Real core runs and real Studio routes + SQLite; no model.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createOmega, defineWorkflow, inputStep, mapStep, outputStep, subworkflowStep, waitStep, workflowEdge, workflowRunRecord
} from "@omega/core";
import { StudioClient, type StudioInterruptList, type StudioTraceTree } from "@omega/studio-protocol";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { decisionSummary } from "./decision.js";
import { interruptsOfRecord } from "./projection.js";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.unstubAllEnvs();
});

function nested() {
  const item = defineWorkflow({
    name: "Per item", entryNodeIds: ["route"],
    steps: [inputStep("route"), waitStep("quantity", { label: "Quantity", resumeKey: "reply" }), waitStep("title", { resumeKey: "reply" })],
    edges: ["quantity", "title"].map(target => workflowEdge("route", target, { condition: { path: "output.route", equals: target } }))
  });
  const batch = defineWorkflow({ name: "Batch", steps: [mapStep("items", item, { label: "Items" })] });
  return defineWorkflow({ name: "Review", steps: [subworkflowStep("review", batch, { label: "Review batch" })] });
}

describe("a wait lifted from an embedded child names its child step", () => {
  it("through a subworkflow and a map: the namespaced child id and the child's own label, on the parent's row", async () => {
    const flow = nested();
    const input = [{ route: "title" }, { route: "quantity" }];
    const run = await createOmega().runWorkflow(flow, input);
    const rows = interruptsOfRecord(workflowRunRecord({ workflow: flow.workflow, input: { input }, run }));
    expect(rows.map(row => [row.nodeId, row.label, row.key, row.childNodeId, row.childLabel])).toEqual([
      ["review", "Review batch", "review/items[0]/reply", "review:items:title", null],
      ["review", "Review batch", "review/items[1]/reply", "review:items:quantity", "Quantity"]
    ]);
  });

  it("a top-level map's wait: one level down", async () => {
    const child = defineWorkflow({ name: "Per item", steps: [waitStep("ask", { label: "Ask", resumeKey: "reply", reason: "Supply a reply" })] });
    const flow = defineWorkflow({ name: "Batch", steps: [mapStep("m", child)] });
    const run = await createOmega().runWorkflow(flow, [{}]);
    const rows = interruptsOfRecord(workflowRunRecord({ workflow: flow.workflow, input: { input: [{}] }, run }));
    expect(rows).toMatchObject([{ kind: "wait", nodeId: "m", label: null, key: "m[0]/reply", childNodeId: "m:ask", childLabel: "Ask" }]);
  });

  it("names the child from the wait's path, and its label from the wait itself, when the declared graph does not resolve it", async () => {
    const flow = nested();
    const input = [{ route: "title" }, { route: "quantity" }];
    const run = await createOmega().runWorkflow(flow, input);
    const record = workflowRunRecord({ workflow: flow.workflow, input: { input }, run });
    // The stored declaration lost its child graph (a by-reference child): the path still names the steps, and a
    // labelled wait still reports its own label.
    const workflow = { ...record.workflow, nodes: record.workflow.nodes.map(node => ({ ...node, config: {} })) };
    expect(interruptsOfRecord({ ...record, workflow })).toMatchObject([
      { nodeId: "review", label: "Review batch", key: "review/items[0]/reply", childNodeId: "review:items:title", childLabel: null },
      { nodeId: "review", label: "Review batch", key: "review/items[1]/reply", childNodeId: "review:items:quantity", childLabel: "Quantity" }
    ]);
  });

  it("a wait on the run's own graph has no child fields", async () => {
    const flow = defineWorkflow({ name: "Ask", steps: [inputStep("input"), waitStep("ask", { label: "Ask", resumeKey: "reply" }), outputStep("output")] });
    const run = await createOmega().runWorkflow(flow, {});
    const [row] = interruptsOfRecord(workflowRunRecord({ workflow: flow.workflow, input: { input: {} }, run }));
    expect(row).toMatchObject({ kind: "wait", nodeId: "ask", label: "Ask" });
    expect(row).not.toHaveProperty("childNodeId");
    expect(row).not.toHaveProperty("childLabel");
  });

  it("GET /studio/v1/interrupts carries the child fields for a lifted wait", async () => {
    vi.stubEnv("OMEGA_DEPLOY_NAME", "");
    const root = await mkdtemp(path.join(tmpdir(), "studio-lifted-wait-child-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const workflow = nested().workflow;
    const devStore = await StudioDevStore.open({ location: path.join(root, "studio.sqlite") });
    const server = await startStudioServer({ devStore, fixture: { workflow } });
    cleanups.push(async () => { await server.close(); devStore.close(); });
    const client = new StudioClient({ baseUrl: server.url, token: server.token });
    const run = await client.send<{ id: string; status: string }>("POST", "/studio/v1/runs", { input: [{ route: "quantity" }] });
    expect(run.status).toBe("waiting");
    const list = await client.send<StudioInterruptList>("GET", `/studio/v1/interrupts?runId=${encodeURIComponent(run.id)}`);
    expect(list.interrupts).toMatchObject([{ kind: "wait", nodeId: "review", label: "Review batch", childNodeId: "review:items:quantity",
      childLabel: "Quantity", status: "pending" }]);
  });

  it("the run trace tree names each lifted wait by its parent step and its child step", async () => {
    vi.stubEnv("OMEGA_DEPLOY_NAME", "");
    const root = await mkdtemp(path.join(tmpdir(), "studio-lifted-wait-trace-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const workflow = nested().workflow;
    const devStore = await StudioDevStore.open({ location: path.join(root, "studio.sqlite") });
    const server = await startStudioServer({ devStore, fixture: { workflow } });
    cleanups.push(async () => { await server.close(); devStore.close(); });
    const client = new StudioClient({ baseUrl: server.url, token: server.token });
    const run = await client.send<{ id: string; status: string }>("POST", "/studio/v1/runs", { input: [{ route: "title" }, { route: "quantity" }] });
    expect(run.status).toBe("waiting");
    const tree = await client.send<StudioTraceTree>("GET", `/studio/v1/runs/${encodeURIComponent(run.id)}/trace-tree`);
    const waits = tree.nodes.filter(node => node.kind === "wait").map(node => [node.nodeId, node.label]);
    // The child with no label of its own is named by the last segment of its namespaced id.
    expect(waits).toEqual([["review", "Review batch · title"], ["review", "Review batch · Quantity"]]);
  });

  it("the receipt names a lifted wait by both steps", () => {
    const row = { kind: "wait" as const, nodeId: "review", label: "Review batch" };
    expect(decisionSummary({ ...row, childNodeId: "review:items:quantity", childLabel: "Quantity" }, { decision: "answer", answer: 1 }))
      .toBe("Answered Review batch › Quantity");
    expect(decisionSummary({ ...row, childNodeId: "review:items:title", childLabel: null }, { decision: "answer", answer: "x" }))
      .toBe("Answered Review batch › title");
    expect(decisionSummary(row, { decision: "answer", answer: 1 })).toBe("Answered Review batch");
  });
});
