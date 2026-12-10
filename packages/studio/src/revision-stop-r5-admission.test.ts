// The real loopback HTTP admission path, SQLite queue and scheduler, with a scripted model and no external provider.
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { OmegaRuntime, ProviderRegistry, type AgentWorkflow } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { StudioClient } from "@omega/studio-protocol";
import { afterEach, expect, it, vi } from "vitest";
import { StudioRunRegistry } from "./active-runs.js";
import { StudioRunScheduler } from "./runs/schedule.js";
import { startStudioServer } from "./server.js";
import { StudioDevStore } from "./store/dev-store.js";
import type { RuntimeIdentity } from "./store/revision-ownership.js";

const runtime: RuntimeIdentity = { deploymentId: "round-five-admission", runtimeId: "server", revision: 2, incarnation: "boot-1" };
const peer: RuntimeIdentity = { ...runtime, runtimeId: "peer", revision: 1 };
const workflow: AgentWorkflow = {
  id: "gated", name: "Gated", entryNodeIds: ["input"], outputNodeId: "final",
  nodes: [{ id: "input", kind: "input" }, { id: "answer", kind: "agent", config: { agentId: "agent" } }, { id: "final", kind: "output" }],
  edges: [{ id: "a", source: "input", target: "answer" }, { id: "b", source: "answer", target: "final" }]
};
const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.unstubAllEnvs();
});

async function fixture() {
  vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", "1");
  const root = fileURLToPath(new URL("../../../.omega/", import.meta.url));
  await mkdir(root, { recursive: true });
  const dir = await mkdtemp(path.join(root, "stop-r5-admission-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const store = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite"), runEvents: { environment: "preview", revision: 2 } });
  cleanups.push(() => store.close());
  const ledger = store.revisionLedger;
  await ledger.ownership.register(peer, 60_000);
  expect(await ledger.ownership.activate(peer, 0, 1)).toBe(1);
  await ledger.ownership.register(runtime, 60_000);
  expect(await ledger.ownership.activate(runtime, 1, 1)).toBe(2);
  const respond = vi.fn(async () => "answered");
  const model = functionModel({ id: "stop-r5-admission-model", respond });
  const runnerOptions = { runtime: new OmegaRuntime({ providers: new ProviderRegistry().register(model) }),
    agents: [{ id: "agent", name: "Agent", model: model.id, instructions: "Answer", tools: [] }] };
  // Keep the production sweep cadence, not a short test sweep that could cancel runs before the scheduler tick.
  const server = await startStudioServer({ fixture: { workflow, runnerOptions }, devStore: store, runtime, revisionDigest: "sha256:code" });
  cleanups.push(() => server.close());
  return { server, store, ledger, respond, client: new StudioClient({ baseUrl: server.url, token: server.token }) };
}

it.each(["peer emergency stop", "local plain-stop drain"] as const)("ADM-1: unrelated queued work does not start during a %s", async (mode) => {
  const { server, store, ledger, respond, client } = await fixture();
  const stop = server.deploymentStop;
  let now = Date.now();
  // Keep the actual timer resources so Node propagates AsyncLocalStorage; a fake-timer tick would run in the test's context.
  vi.spyOn(Date, "now").mockImplementation(() => now);
  const x = await client.run({ entry: workflow.id, input: "unrelated X", afterSeconds: 10 }, { background: true });
  expect(x.status).toBe("queued");

  // The real synchronous HTTP request enqueues Y and stays in withAdmission while joining it. That enqueue re-arms the pump
  // timer while Y's lease is live, which is where a pump that inherits the request's context would carry the lease to X.
  // Keep Y's due time in the future while the HTTP wait is held.
  const enqueue = StudioRunScheduler.prototype.enqueue;
  let enqueued!: (runId: string) => void;
  const queued = new Promise<string>((resolve) => { enqueued = resolve; });
  vi.spyOn(StudioRunScheduler.prototype, "enqueue").mockImplementation(function (this: StudioRunScheduler, run, record) {
    const result = enqueue.call(this, run, record);
    enqueued(run.runId);
    return result;
  });
  const abort = new AbortController();
  const pending = fetch(`${server.url}/studio/v1/runs`, {
    method: "POST", headers: { authorization: `Bearer ${server.token}`, "content-type": "application/json" },
    body: JSON.stringify({ entry: workflow.id, input: "sync lease holder Y", afterSeconds: 3600 }), signal: abort.signal
  }).then((response) => response.status, (error: unknown) => error);
  let stopping: Promise<unknown> | undefined;
  let stopSettled = false;
  try {
    const y = await Promise.race([queued, pending.then((result) => { throw new Error(`Sync request ended before enqueue: ${String(result)}`); })]);
    expect(y).not.toBe(x.id);
    expect(store.index.get(y)?.status).toBe("queued");
    if (mode === "peer emergency stop") {
      expect(await ledger.writeDeploymentControl({ deploymentId: peer.deploymentId, runtime: peer,
        expectedVersion: 0, mode: "emergency", actor: "peer" })).toEqual({ written: true, version: 1 });
    } else {
      stopping = stop.stop({ by: "operator" }).finally(() => { stopSettled = true; });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(stopSettled).toBe(false); // Y still holds the lease and the stop is unpublished.
      expect(await ledger.readDeploymentControl(runtime.deploymentId)).toBeUndefined();
    }
    await expect(stop.withAdmission(() => "admitted")).rejects.toMatchObject({ status: 503, code: "deployment_stopped" });

    const tracked = vi.spyOn(StudioRunRegistry.prototype, "track");
    // Observe the real next timer-driven pump; this test does not invoke a pump from its own unleased context.
    const pump = vi.spyOn(StudioRunScheduler.prototype as unknown as { pump(): void }, "pump");
    now += 10_000; // X is due; the 100 ms tick runs before the stop drain timeout or shared sweep.
    await vi.waitFor(() => expect(pump).toHaveBeenCalled(), { interval: 20, timeout: 1500 });
    await Promise.allSettled(tracked.mock.calls.map(([work]) => work));
    expect({ modelCalls: respond.mock.calls.length, executionEvents: store.events.count(x.id),
      stillQueuedOrCancelled: ["queued", "cancelled"].includes(store.index.get(x.id)?.status ?? "") },
      "unrelated X must not execute under Y's admission lease").toEqual({ modelCalls: 0, executionEvents: 0, stillQueuedOrCancelled: true });
    if (mode === "local plain-stop drain") expect(stopSettled).toBe(false);
  } finally {
    abort.abort();
    await pending;
    await stopping;
  }
});
