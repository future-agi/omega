import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { approvalStep, createOmega, defineWorkflow, type JsonObject } from "@omega/core";
import type { StudioRunView } from "@omega/studio-protocol";
import { StudioClient, listReceipts } from "@omega/studio-protocol/client";
import { afterEach, expect, it } from "vitest";
import { startStudioServer } from "./server.js";
import { StudioDevStore } from "./store/dev-store.js";
import { StudioWorkerExited } from "./worker/dev-control.js";
import { remoteProject, type StudioRemoteExecute } from "./worker/remote-project.js";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

it.each(["at the approved checkpoint", "after reaching the next gate"] as const)("recovers an interrupted approval %s", async (boundary) => {
  const fixtures = fileURLToPath(new URL("../../../.omega/studio-continue-approval", import.meta.url));
  await mkdir(fixtures, { recursive: true });
  const root = await mkdtemp(path.join(fixtures, "fixture-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const flow = defineWorkflow({ id: "review", name: "Review", steps: [
    approvalStep("first", { approvalId: "release", reason: "Review the first draft." }),
    approvalStep("second", { approvalId: "release", reason: "Review the final draft." })
  ] });
  const app = createOmega({ autoTracing: false });
  const resumed: (JsonObject | undefined)[] = [];
  let crash = true;
  let cutOff!: () => void;
  const interrupted = new Promise<void>((resolve) => { cutOff = resolve; });
  const execute: StudioRemoteExecute = async (_generation, attempt) => {
    const { from, options, input } = attempt;
    if (from === undefined) return app.runWorkflow(flow, input, options);
    resumed.push(options.metadata?.workflowApprovals as JsonObject | undefined);
    if (!crash) return app.resumeWorkflow(flow, input, { ...options, ...from });
    crash = false;
    if (boundary === "at the approved checkpoint") {
      await options.onEvent?.({ kind: "workflow.started", workflowId: flow.workflow.id,
        workflowRunId: "scripted-resume", traceId: "scripted-trace", timestamp: new Date().toISOString() });
      await interrupted;
    } else {
      expect((await app.resumeWorkflow(flow, input, { ...options, ...from })).status).toBe("waiting");
    }
    throw new StudioWorkerExited(12345, null, "SIGKILL", "exit");
  };
  const project = remoteProject({ root, source: "manifest", name: "Review", secretValues: [], tracing: "off", entries: [
    { id: "review", kind: "workflow", label: "Review", source: { module: "review.ts", export: "review" },
      body: { workflow: flow.workflow, agents: [], tools: [], runnable: true } }
  ] }, 1, execute);
  const devStore = await StudioDevStore.open({ location: path.join(root, ".omega", "studio.sqlite") });
  const server = await startStudioServer({ devStore, project });
  cleanups.push(async () => { cutOff(); await server.close(); devStore.close(); });
  const client = new StudioClient({ baseUrl: server.url, token: server.token });
  const waiting = await client.run({ entry: "review", input: "draft" });
  const first = waiting.approvals?.[0];
  expect(first?.nodeId).toBe("first");
  const decision = { checkpointId: waiting.lastCheckpointId!, approval: { nodeId: "first", approved: true } };
  if (boundary === "at the approved checkpoint") {
    await client.resume(waiting.id, decision, { background: true });
    const { receipts } = await listReceipts(client, { runId: waiting.id });
    expect(receipts.find((receipt) => receipt.action === "run.resume")?.detail).toMatchObject({ decision: "approve", approvalBinding: first!.id });
    cutOff();
  } else {
    await expect(client.resume(waiting.id, decision)).rejects.toMatchObject({ status: 503 });
  }
  await expect.poll(async () => (await client.getRun(waiting.id)).status).toBe("interrupted");
  const head = await client.getRun(waiting.id);
  const sameCheckpoint = head.lastCheckpointId === waiting.lastCheckpointId;
  expect(sameCheckpoint).toBe(boundary === "at the approved checkpoint");

  const continued = await client.send<StudioRunView>("POST", `/studio/v1/runs/${waiting.id}/continue`, {});
  expect(continued.status).toBe("waiting");
  expect(continued.approvals?.map(({ nodeId }) => nodeId)).toEqual(["second"]);
  expect(resumed).toEqual([{ [first!.id]: true }, sameCheckpoint ? { [first!.id]: true } : undefined]);
});
