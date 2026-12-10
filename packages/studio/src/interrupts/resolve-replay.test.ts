import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { agent, agentStep, createOmega, defineWorkflow, tool, type AgentWorkflow } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { StudioClient, STUDIO_RECEIPT_HEADER, type StudioInterruptList, type StudioInterruptResolved } from "@omega/studio-protocol";
import { listReceipts, withStudioToken } from "@omega/studio-protocol/client";
import { afterEach, describe, expect, it } from "vitest";
import { EDITED_VALUE_WITHHELD } from "../content-lane/review-decision-view.js";
import { dropPostgresStudioRunStoreSchema } from "../runs/postgres-run-store.js";
import { openStudioRunStoreUrl } from "../runs/run-store-url.js";
import { startStudioServer, type StudioServerOptions } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { studioApproveTool } from "../tool-approvals/attempt-scope.js";
import { remoteProject } from "../worker/remote-project.js";

const url = process.env.OMEGA_TEST_POSTGRES_URL;
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function setup(backend: "SQLite" | "Postgres") {
  const fixtures = fileURLToPath(new URL("../../../../.omega/studio-resolve-replay", import.meta.url));
  await mkdir(fixtures, { recursive: true });
  const root = await mkdtemp(join(fixtures, "case-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const schema = `omega_resolve_replay_${randomUUID().replaceAll("-", "")}`;
  if (backend === "Postgres") cleanups.push(() => dropPostgresStudioRunStoreSchema(url!, schema));
  const external = backend === "Postgres" ? await openStudioRunStoreUrl(url!, {
    schema, masks: { key: Buffer.alloc(32, 7), deployment: "resolve-replay-test" }
  }) : undefined;
  if (external) cleanups.push(() => external.close());
  const devStore = await StudioDevStore.open({ location: join(root, "studio.sqlite"),
    ...(external === undefined ? {} : { runStore: external.store, runs: external.runs }) });
  cleanups.push(() => devStore.close());
  const start = async (options: Pick<StudioServerOptions, "contentLane" | "fixture" | "project">) => {
    const server = await startStudioServer({ ...options, devStore,
      ...(external?.masks === undefined ? {} : { sharedMasks: external.masks }) });
    cleanups.push(() => server.close());
    const client = new StudioClient({ baseUrl: server.url, token: server.token });
    return { server, client };
  };
  return { root, devStore, start };
}

const pending = (client: StudioClient, runId: string) => client.send<StudioInterruptList>("GET", `/studio/v1/interrupts?runId=${runId}`);

async function resolveHttp<T>(server: { url: string; token: string }, interruptId: string, key: string, decision: unknown) {
  const http = await fetch(`${server.url}/studio/v1/interrupts/${encodeURIComponent(interruptId)}/resolve`, withStudioToken(server.token, {
    method: "POST", headers: { "content-type": "application/json", "idempotency-key": key }, body: JSON.stringify(decision)
  }));
  return { status: http.status, receiptId: http.headers.get(STUDIO_RECEIPT_HEADER), replayed: http.headers.get("idempotent-replayed"), body: await http.json() as T };
}

describe.each(["SQLite", "Postgres"] as const)("%s keyed interrupt resolve", (backend) => {
  const test = it.skipIf(backend === "Postgres" && !url);

  test.each([
    { name: "uses the reviewed arguments when projecting a cached receipt on a server with capture off", lane: "local",
      original: { amount: 80, currency: "EUR" }, edits: { amount: 25, currency: "EUR" }, changed: "amount" },
    { name: "keeps a withheld edit whose reviewed value already matched the disclosure marker", lane: "off",
      original: { amount: 80, currency: EDITED_VALUE_WITHHELD }, edits: { amount: 80, currency: "EUR" }, changed: "currency" }
  ] as const)("$name", async ({ lane, original, edits, changed }) => {
    const { start } = await setup(backend);
    const withheld = { [changed]: EDITED_VALUE_WITHHELD };
    const executed: unknown[] = [];
    const refund = tool({ name: "refund", description: "Refund an order", inputSchema: { amount: "number", currency: "string" },
      annotations: { approval: { mode: "always" } }, execute({ amount, currency }) {
        if (typeof amount !== "number" || typeof currency !== "string") throw new Error("Invalid refund arguments in test");
        const args = { amount, currency };
        executed.push(args);
        return args;
      } });
    const model = functionModel({ id: "replay-edit", respond: ({ messages }) => messages.some(({ role }) => role === "tool")
      ? "done" : { content: "", toolCalls: [{ id: "refund-1", name: "refund", arguments: original }] } });
    const desk = agent({ id: "desk", name: "Desk", instructions: "Handle refunds", model: model.id, tools: [refund], memory: false });
    const definition = defineWorkflow({ id: "desk", name: "Desk", steps: [agentStep("answer", desk)] });
    const app = createOmega({ providers: [model], approveTool: studioApproveTool });
    const fixture = { workflow: definition.workflow, app, definition };
    const primary = await start({ fixture, contentLane: lane });
    const { id } = await primary.client.run({ entry: "desk", input: "refund" }, { background: true });
    await expect.poll(async () => (await pending(primary.client, id)).interrupts[0]?.status, { timeout: 10_000 }).toBe("pending");
    const interruptId = (await pending(primary.client, id)).interrupts[0]!.id;
    const resolve = (server: typeof primary.server) => resolveHttp<StudioInterruptResolved>(server, interruptId, "edit-replay", { decision: "approve", edits });
    const first = await resolve(primary.server);
    expect(first).toMatchObject({ status: 200, replayed: null, receiptId: expect.any(String) });
    expect(first.body.receipt.detail.edits).toEqual(lane === "off" ? withheld : edits);
    expect(executed).toEqual([edits]);
    await primary.server.close();

    const off = await start({ fixture, contentLane: "off" });
    const replay = await resolve(off.server);
    expect(replay).toMatchObject({ status: 200, replayed: "true", receiptId: first.receiptId });
    expect(replay.body.receipt).toMatchObject({ id: first.body.receipt.id, hash: first.body.receipt.hash });
    expect(replay.body.interrupt.input).toEqual(original);
    expect(replay.body.interrupt.resolution?.edits).toEqual({ ...original, ...withheld });
    expect(replay.body.receipt.detail.editsWithheld).toBe(true);
    expect(replay.body.receipt.detail.edits).toEqual(withheld);
    expect(executed).toEqual([edits]);
  }, 25_000);

  test("replays the run view error and recorded receipt when an approval dispatch is refused", async () => {
    const { root, devStore, start } = await setup(backend);
    const model = functionModel({ id: "approval-recovery", respond: () => "completed" });
    const agents = [{ id: "agent", name: "Agent", instructions: "Answer", model: model.id, tools: [] }];
    const app = createOmega({ agents, providers: [model], autoTracing: false });
    const workflow: AgentWorkflow = {
      id: "flow", name: "Flow", entryNodeIds: ["input"], outputNodeId: "answer",
      nodes: [{ id: "input", kind: "input" }, { id: "review", kind: "approval", config: { approvalId: "review" } },
        { id: "answer", kind: "agent", config: { agentId: "agent" } }],
      edges: [{ id: "one", source: "input", target: "review" }, { id: "two", source: "review", target: "answer" }]
    };
    let resumed = 0;
    const project = remoteProject({ root, source: "manifest", name: "Flow", secretValues: [], tracing: "off", entries: [
      { id: "flow", kind: "workflow", label: "Flow", source: { module: "unused.ts", export: "flow" },
        configuredModels: [{ id: model.id, provider: "test", displayName: model.id, available: true }],
        body: { workflow, agents, tools: [], runnable: true } }
    ] }, 1, async (_generation, { from, options, input }) => {
      if (from === undefined) return app.runWorkflow(workflow, input, options);
      if (++resumed === 1) {
        const basis = { workflowId: workflow.id, traceId: "synthetic-trace", timestamp: new Date().toISOString() };
        await options.onEvent?.({ ...basis, kind: "workflow.started", workflowRunId: "recorded-start" });
        await options.onEvent?.({ ...basis, kind: "workflow.superstep.started", workflowRunId: "wrong-dispatch", superstep: 1, currentNodeIds: ["answer"] });
        throw new Error("The store should have refused the mismatched dispatch event");
      }
      return app.resumeWorkflow(workflow, input, { ...options, ...from });
    });
    const { client, server } = await start({ project });
    const run = await client.run({ entry: "flow", input: "go" });
    expect(run.status).toBe("waiting");
    const waiting = await pending(client, run.id);
    expect(waiting.interrupts).toHaveLength(1);
    const interruptId = waiting.interrupts[0]!.id;
    const resolve = () => resolveHttp(server, interruptId, "approval-recovery", { decision: "approve" });
    const first = await resolve();
    const retry = await resolve();
    expect(first).toMatchObject({ status: 500, replayed: null, body: { error: {
      code: "run_failed", message: expect.stringContaining("Approval dispatch execution ID does not match")
    } } });
    const { receipts } = await listReceipts(client, { runId: run.id });
    const decisionReceipts = receipts.filter((receipt) => receipt.action === "interrupt.resolve");
    expect(decisionReceipts).toHaveLength(1);
    expect.soft(first.receiptId).toBe(decisionReceipts[0]!.id);
    expect.soft(first.body).toMatchObject({ error: { details: { receiptId: decisionReceipts[0]!.id } } });
    expect.soft(retry).toEqual({ ...first, replayed: "true" });
    expect(resumed).toBe(1);
    expect((await devStore.runStore.index.get(run.id))?.status).toBe("interrupted");
    expect((await devStore.runStore.events.list(run.id)).some(({ event }) => event.workflowRunId === "wrong-dispatch")).toBe(false);
    expect(model.calls).toBe(0);
    expect(await client.send("POST", `/studio/v1/runs/${run.id}/continue`, { checkpointId: run.lastCheckpointId })).toMatchObject({ status: "succeeded" });
    expect(model.calls).toBe(1);
  }, 25_000);
});
