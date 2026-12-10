import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createOmegaAgent } from "@omega/agent-harness/agents";
import { workflowRunClaimId, type JsonObject } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { omegaAgentEntry, omegaAgentEntryKind } from "@omega/studio-adapter-omega-agents";
import type { StudioRunView } from "@omega/studio-protocol";
import { StudioClient, listInterrupts, resolveInterrupt } from "@omega/studio-protocol/client";
import { afterEach, expect, it } from "vitest";
import { dropPostgresStudioRunStoreSchema } from "./runs/postgres-run-store.js";
import { openStudioRunStoreUrl } from "./runs/run-store-url.js";
import { startStudioServer } from "./server.js";
import { StudioDevStore } from "./store/dev-store.js";
import { StudioWorkerExited } from "./worker/dev-control.js";
import { remoteProject, type StudioRemoteExecute } from "./worker/remote-project.js";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const url = process.env.OMEGA_TEST_POSTGRES_URL;
const stores = ["SQLite", ...(url ? ["Postgres"] : [])];

async function openStore(root: string, store: string) {
  const location = path.join(root, ".omega", "studio.sqlite");
  if (store === "SQLite") return { devStore: await StudioDevStore.open({ location }), masks: undefined };
  const schema = `omega_reask_842r6_${process.pid}_${Math.random().toString(36).slice(2, 8)}`;
  const external = await openStudioRunStoreUrl(url!, { schema, masks: { key: Buffer.alloc(32, 7), deployment: "reask-test" } });
  cleanups.push(async () => { await external.close(); await dropPostgresStudioRunStoreSchema(url!, schema); });
  const devStore = await StudioDevStore.open({ location, runs: external.runs, runStore: {
    index: external.store.index, events: external.store.events, threads: external.store.threads, idempotency: external.store.idempotency,
    writeKeys: external.store.writeKeys, notices: external.store.notices, chatStarts: external.store.chatStarts, runProjects: external.store.runProjects,
    interrupts: external.store.interrupts, deletion: external.store.deletion, close: () => external.close()
  } });
  return { devStore, masks: external.masks };
}

async function fixture(store: string, stop: "before-harness" | "after-harness" | "after-harness-checkpoint", stopDuringReask = false) {
  const fixtures = fileURLToPath(new URL("../../../.omega/studio-omega-agents-reask", import.meta.url));
  await mkdir(fixtures, { recursive: true });
  const root = await mkdtemp(path.join(fixtures, "fixture-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const file = path.join(root, "release.txt");
  await writeFile(file, "before");
  const calls: string[] = [];
  const entry = omegaAgentEntry({ id: "guarded", name: "Guarded", create: async () => {
    const handle = await createOmegaAgent({ workspaceRoot: root, durableApprovals: true,
      provider: functionModel({ id: "guarded-reask", stream: true, respond(request) {
        return request.messages.some(message => message.role === "tool") ? "done" : { toolCalls: [
          { id: "edit", name: "workspace_edit", arguments: { path: "release.txt", oldText: "before", newText: "after" } }
        ] };
      } }) });
    return { ...handle, stream: (input) => {
      calls.push(typeof input !== "string" && input.resume !== undefined ? "decision" : "task");
      return handle.stream(input);
    } };
  } });
  const { fixture: { app, workflow } } = omegaAgentEntryKind.load(entry);
  let crash = true;
  const sent: (JsonObject | undefined)[] = [];
  const execute: StudioRemoteExecute = async (_generation, { from, input, options }) => {
    if (from === undefined) return app.runWorkflow(workflow, input, options);
    sent.push(options.metadata?.workflowApprovals as JsonObject | undefined);
    return app.resumeWorkflow(workflow, input, { ...options, ...from, onEvent: async event => {
      if (crash && stop === "after-harness" && event.kind === "workflow.step.finished") {
        crash = false;
        throw new StudioWorkerExited(12345, null, "SIGKILL", "exit");
      }
      await options.onEvent?.(event);
      if (crash && ((stop === "before-harness" && event.kind === "workflow.step.started") ||
          (stop === "after-harness-checkpoint" && event.kind === "workflow.checkpointed"))) {
        crash = false;
        throw new StudioWorkerExited(12345, null, "SIGKILL", "exit");
      }
      if (stopDuringReask && event.kind === "workflow.checkpointed" && options.metadata?.workflowApprovals === undefined) {
        stopDuringReask = false;
        throw new StudioWorkerExited(12345, null, "SIGKILL", "exit");
      }
    } });
  };
  const project = remoteProject({ root, name: "Guarded", source: "manifest", secretValues: [], tracing: "off", entries: [
    { id: entry.id, kind: "omega-agent", label: entry.name, source: { module: "guarded.ts", export: "guarded" },
      body: { workflow, agents: [], tools: [], runnable: true } }
  ] }, 1, execute);
  await mkdir(path.join(root, ".omega"), { recursive: true });
  const { devStore, masks } = await openStore(root, store);
  const server = await startStudioServer({ devStore, project, ...(masks === undefined ? {} : { sharedMasks: masks }) });
  cleanups.push(async () => { await server.close(); devStore.close(); });
  const client = new StudioClient({ baseUrl: server.url, token: server.token });
  const thread = await client.createThread({ entryId: entry.id });
  const waiting = await client.sendChatMessage(thread.id, { message: "Edit the file." });
  expect(waiting.status).toBe("waiting");
  const firstInterrupt = (await listInterrupts(client, { runId: waiting.id })).interrupts[0]!;
  const decide = (run: StudioRunView) => client.resume(run.id, { checkpointId: run.lastCheckpointId!, approval: { nodeId: "agent", approved: true } });
  await expect(decide(waiting)).rejects.toMatchObject({ status: 503 });
  const gate = waiting.approvals![0]!;
  const index = await devStore.runStore.index.get(waiting.id);
  expect(index).toMatchObject({ status: "interrupted", input: { studioApprovalRecovery: { consumedGateIds: [gate.id] } } });
  const continueRun = () => client.send<StudioRunView>("POST", `/studio/v1/runs/${waiting.id}/continue`, {});
  return { calls, client, continueRun, decide, devStore, file, firstInterrupt, gate, sent, waiting };
}

it.each(stores)("%s: Continue re-asks the exact pending harness calls without dispatching the consumed decision", async store => {
  const f = await fixture(store, "before-harness");
  expect(await readFile(f.file, "utf8")).toBe("before");
  expect(f.calls).toEqual(["task"]);
  const reasked = await f.continueRun();
  expect(reasked).toMatchObject({ id: f.waiting.id, status: "waiting", approvals: [{ input: f.gate.input }] });
  expect(reasked.lastCheckpointId).not.toBe(f.waiting.lastCheckpointId);
  expect(reasked.approvals![0]!.id).not.toBe(f.gate.id);
  expect(workflowRunClaimId(await f.devStore.runs.get(f.waiting.id))).toBeUndefined();
  expect(f.sent.at(-1)).toBeUndefined();
  expect(f.calls).toEqual(["task"]);
  expect(await readFile(f.file, "utf8")).toBe("before");
  await expect(f.decide(f.waiting)).rejects.toMatchObject({ status: 409 });
  const { interrupts } = await listInterrupts(f.client, { runId: reasked.id, status: "pending" });
  expect(interrupts).toMatchObject([{ kind: "approval", checkpointId: reasked.lastCheckpointId, input: f.gate.input }]);
  expect(interrupts[0]!.id).not.toBe(f.firstInterrupt.id);
  await resolveInterrupt(f.client, interrupts[0]!.id, { decision: "approve", reason: "Reviewed the re-asked calls" });
  expect((await f.client.join(reasked.id)).status).toBe("succeeded");
  expect(Object.keys(f.sent.at(-1) ?? {})).toEqual([reasked.approvals![0]!.id]);
  expect(f.calls).toEqual(["task", "decision"]);
  expect(await readFile(f.file, "utf8")).toBe("after");
}, 30_000);

it.each(stores)("%s: Continue recovers when a re-asked checkpoint was recorded before the worker stopped", async store => {
  const f = await fixture(store, "before-harness", true);
  await expect(f.continueRun()).rejects.toMatchObject({ status: 503 });
  const row = await f.devStore.runStore.index.get(f.waiting.id);
  expect(row?.status).toBe("interrupted");
  expect(row?.lastCheckpointId).not.toBe(f.waiting.lastCheckpointId);
  expect((await f.devStore.runs.get(f.waiting.id))?.run.checkpoints.at(-1)?.id).toBe(f.waiting.lastCheckpointId);
  const reasked = await f.continueRun();
  expect(reasked).toMatchObject({ status: "waiting", approvals: [{ input: f.gate.input }] });
  expect(reasked.checkpoints.at(-1)?.superstep).toBe(row!.checkpoints.at(-1)!.superstep + 1);
  expect(f.sent.slice(1)).toEqual([undefined, undefined]);
  expect(f.calls).toEqual(["task"]);
  expect((await f.decide(reasked)).status).toBe("succeeded");
  expect(f.calls).toEqual(["task", "decision"]);
}, 30_000);

it.each(stores.flatMap(store => [
  [store, "after-harness"], [store, "after-harness-checkpoint"]
] as const))("%s: Continue reports advanced harness approval after stopping at %s", async (store, stop) => {
  const f = await fixture(store, stop);
  expect(await readFile(f.file, "utf8")).toBe("after");
  const before = workflowRunClaimId(await f.devStore.runs.get(f.waiting.id));
  await expect(f.continueRun()).rejects.toMatchObject({ status: 409, details: { outcome: "harness_advanced" } });
  expect(f.sent.slice(1).every(decision => decision === undefined)).toBe(true);
  expect(workflowRunClaimId(await f.devStore.runs.get(f.waiting.id))).toBe(before);
  expect((await f.devStore.runStore.index.get(f.waiting.id))?.coreClaimId).toBe(before);
  expect(f.calls).toEqual(["task", "decision"]);
  expect(await readFile(f.file, "utf8")).toBe("after");
}, 30_000);
