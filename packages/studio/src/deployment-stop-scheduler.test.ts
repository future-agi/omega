// Deterministic fixtures, real SQLite and loopback HTTP; no provider or external network.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OmegaRuntime, ProviderRegistry, type AgentWorkflow } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { parseStudioCronSchedule, StudioClient, StudioProtocolError, type StudioReceiptList } from "@omega/studio-protocol";
import { app as reviewApp, workflow as review } from "../fixtures/studio-fixture/entries/review-gate.js";
import { startStudioServer } from "./server.js";
import type { StudioProject } from "./project/types.js";
import { StudioDevStore } from "./store/dev-store.js";
import { StudioCronScheduler, StudioCronStore, studioCronView } from "./runs/crons.js";
import { StudioRunScheduler } from "./runs/schedule.js";
import * as cancellation from "./runs/cancel.js";
import type { StudioWorkflowApp } from "./runs/executor.js";
import { StudioRunRegistry } from "./active-runs.js";

const echo: AgentWorkflow = {
  id: "echo", name: "Echo", entryNodeIds: ["input"], outputNodeId: "final",
  nodes: [{ id: "input", kind: "input" }, { id: "final", kind: "output" }], edges: [{ id: "e", source: "input", target: "final" }]
};
const gated: AgentWorkflow = {
  id: "gated", name: "Gated", entryNodeIds: ["input"], outputNodeId: "final",
  nodes: [{ id: "input", kind: "input" }, { id: "answer", kind: "agent", config: { agentId: "agent" } }, { id: "final", kind: "output" }],
  edges: [{ id: "a", source: "input", target: "answer" }, { id: "b", source: "answer", target: "final" }]
};
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
async function start() {
  const dir = await mkdtemp(path.join(tmpdir(), "studio-stop-scheduler-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const devStore = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  let release!: () => void;
  let entered!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const started = new Promise<void>((resolve) => { entered = resolve; });
  const model = functionModel({ id: "stop-scheduler-gated", respond: async () => { entered(); await gate; return "answered"; } });
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(model) });
  const agents = [{ id: "agent", name: "Agent", model: model.id, instructions: "Answer", tools: [] }];
  let releaseStarting!: () => void;
  let enteredStarting!: () => void;
  const startGate = new Promise<void>((resolve) => { releaseStarting = resolve; });
  const startingEntered = new Promise<void>((resolve) => { enteredStarting = resolve; });
  const startingApp: StudioWorkflowApp = {
    runWorkflow: async (workflow, input, options) => { enteredStarting(); await startGate; return reviewApp.runWorkflow(workflow, input, options); },
    resumeWorkflow: (workflow, input, options) => reviewApp.resumeWorkflow(workflow, input, options)
  };
  const project: StudioProject = {
    name: "stop-scheduler", root: dir, source: "manifest", secretValues: [],
    entries: [
      ...[echo, gated].map((workflow) => ({
        id: workflow.id, kind: "workflow", label: workflow.name, source: { module: "./fixture.ts", export: "workflow" },
        body: { workflow, agents: [], tools: [], fixture: { workflow, runnerOptions: workflow === echo ? {} : { runtime, agents } } }
      })),
      { id: "review-gate", kind: "workflow", label: "Review", source: { module: "./review-gate.ts", export: "workflow" },
        body: { workflow: review.workflow, agents: [], tools: [], fixture: { workflow: review.workflow, app: reviewApp, definition: review } } },
      { id: "starting", kind: "workflow", label: "Starting", source: { module: "./starting.ts", export: "workflow" },
        body: { workflow: review.workflow, agents: [], tools: [], fixture: { workflow: review.workflow, app: startingApp, definition: review } } }
    ]
  };
  const server = await startStudioServer({ project, devStore });
  cleanups.push(async () => { release(); releaseStarting(); await server.close(); devStore.close(); });
  return { server, devStore, started, startingEntered, releaseStarting, client: new StudioClient({ baseUrl: server.url, token: server.token }) };
}
const receipts = (client: StudioClient) => client.send<StudioReceiptList>("GET", "/studio/v1/receipts");
// Exercise the real scheduler's existing pump without wall-clock sleeps or a new public test API.
const tick = (scheduler: StudioRunScheduler) => (scheduler as unknown as { pump(): void }).pump();

async function delayed() {
  const fixture = await start();
  let now = Date.now();
  vi.spyOn(Date, "now").mockImplementation(() => now);
  const enqueue = vi.spyOn(StudioRunScheduler.prototype, "enqueue");
  const run = await fixture.client.run({ entry: "echo", input: "later", afterSeconds: 3600 }, { background: true });
  expect(run).toMatchObject({ status: "queued", policy: { afterSeconds: 3600 } });
  const scheduler = enqueue.mock.contexts[0]!;
  return { ...fixture, run, scheduler, due: () => { now += 3_600_000; tick(scheduler); } };
}

describe("deployment stop scheduler effects", () => {
  it.each(["at-once", "within-five-seconds", "past-deadline"] as const)(
    "includes an admitted immediate start before its first event: %s", async (releaseAt) => {
      const { server, client, devStore, startingEntered, releaseStarting } = await start();
      const tracked = vi.spyOn(StudioRunRegistry.prototype, "track");
      const pending = client.run({ entry: "starting", input: { note: "review" } }, { background: true })
        .then((run) => ({ run }), (error: unknown) => ({ error }));
      await startingEntered;
      const registry = tracked.mock.contexts[0] as unknown as StudioRunRegistry;
      const controller = [...registry.controllers][0]!;
      expect(devStore.index.list()).toHaveLength(0);
      expect(registry.runControllers.size).toBe(0);
      const cancel = vi.spyOn(cancellation, "cancelStudioRunWith");
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      let settled = false;
      const stopped = server.deploymentStop.stop({ by: "operator", cancelInFlight: true }).then((state) => { settled = true; return state; });
      try {
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(settled).toBe(false);
        expect(cancel).not.toHaveBeenCalled();
        // Saved before anything is waited for.
        expect(server.deploymentStop.state().stopped).not.toBeNull();
        if (releaseAt !== "at-once") {
          await vi.advanceTimersByTimeAsync(4_000);
          expect(settled).toBe(false);
          expect(controller.signal.aborted).toBe(false);
        }
        if (releaseAt === "past-deadline") {
          await vi.advanceTimersByTimeAsync(1_000);
          expect(controller.signal.aborted).toBe(true);
          expect(settled).toBe(false);
          await vi.advanceTimersByTimeAsync(10_000);
          await vi.waitFor(() => expect(settled).toBe(true));
          expect(controller.signal.aborted).toBe(true);
          expect(controller.signal.reason).toBeInstanceOf(cancellation.StudioRunCancelled);
          expect(cancel).not.toHaveBeenCalled();
        } else {
          releaseStarting();
          const response = await pending;
          expect(response).toHaveProperty("run");
          await vi.waitFor(() => expect(settled).toBe(true));
          if (!("run" in response)) throw new Error("The admitted immediate start did not return its run");
          expect((await client.getRun(response.run.id)).status).toBe("cancelled");
          expect(cancel.mock.calls.map((call) => call[1])).toEqual([response.run.id]);
        }
        await stopped;
        expect(server.deploymentStop.state().stopped).not.toBeNull();
        expect((await receipts(client)).receipts.find((item) => item.action === "deployment.stop")).toMatchObject({
          detail: { cancelled: releaseAt === "past-deadline" ? 0 : 1, incomplete: releaseAt === "past-deadline" ? 1 : 0,
            leasesRevoked: 1, ...(releaseAt === "past-deadline" ? { leasesOutstanding: 1 } : {}) }
        });
        await expect(server.deploymentStop.resume({ by: "operator" })).resolves.toEqual({ stopped: null });
      } finally {
        vi.useRealTimers();
        releaseStarting();
        await pending;
        await stopped;
      }
    }
  );

  it("bounds a stalled queued first event, records incomplete cancellation and processes a later resume", async () => {
    const { server, client, devStore, startingEntered, releaseStarting } = await start();
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const enqueue = vi.spyOn(StudioRunScheduler.prototype, "enqueue");
    const stalled = await client.run({ entry: "starting", input: { note: "review" }, afterSeconds: 3600 }, { background: true });
    const waiting = await client.run({ entry: "echo", input: "later", afterSeconds: 7200 }, { background: true });
    const scheduler = enqueue.mock.contexts[0]!;
    now += 3_600_000;
    tick(scheduler);
    await startingEntered;
    expect(scheduler.isStarting(stalled.id)).toBe(true);
    const cancel = vi.spyOn(cancellation, "cancelStudioRunWith");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let settled = false;
    const stopped = server.deploymentStop.stop({ by: "operator", cancelInFlight: true }).then((state) => { settled = true; return state; });
    try {
      await new Promise<void>((resolve) => setImmediate(resolve));
      await vi.advanceTimersByTimeAsync(4_999);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await vi.waitFor(() => expect(settled).toBe(true));
      await stopped;
      expect(server.deploymentStop.state().stopped).not.toBeNull();
      expect(devStore.events.count(stalled.id)).toBe(0);
      expect(devStore.index.get(stalled.id)?.status).toBe("queued");
      expect(devStore.index.get(waiting.id)?.status).toBe("cancelled");
      expect(cancel.mock.calls.map((call) => call[1]).sort()).toEqual([stalled.id, waiting.id].sort());
      const audited = (await receipts(client)).receipts.find((item) => item.action === "deployment.stop");
      expect(audited).toMatchObject({ detail: { cancelled: 1, incomplete: 1 } });
      await expect(server.deploymentStop.resume({ by: "operator" })).resolves.toEqual({ stopped: null });
      vi.useRealTimers();
      releaseStarting();
      await vi.waitFor(() => expect(devStore.index.get(stalled.id)?.status).toBe("cancelled"));
      expect((await receipts(client)).receipts.find((item) => item.action === "deployment.stop")).toEqual(audited);
    } finally {
      vi.useRealTimers();
      releaseStarting();
      await stopped;
    }
  });

  it("holds a due afterSeconds run without starting or failing it, then starts the same run after resume", async () => {
    const { server, client, devStore, run, scheduler, due } = await delayed();
    const before = devStore.index.get(run.id);
    await server.deploymentStop.stop({ by: "operator" });
    due();
    tick(scheduler);
    expect(devStore.index.get(run.id)).toEqual(before);
    expect(devStore.events.count(run.id)).toBe(0);
    expect((await client.getRun(run.id)).status).toBe("queued");
    await server.deploymentStop.resume({ by: "operator" });
    tick(scheduler);
    expect(await client.join(run.id)).toMatchObject({ id: run.id, status: "succeeded", output: "later" });
    expect(devStore.index.list()).toHaveLength(1);
  });

  it("keeps a queued run when the final dispatch backstop refuses after the pump checked admission", async () => {
    const { server, client, devStore, run, due } = await delayed();
    vi.spyOn(server.deploymentStop, "assertRunning").mockImplementationOnce(() => {
      throw new StudioProtocolError("deployment_stopped", "deployment stopped", 503);
    });
    due();
    expect(devStore.index.get(run.id)?.status).toBe("queued");
    expect(devStore.events.count(run.id)).toBe(0);
    // The refused run backs off one pump interval from Date.now(), which this test froze: move the clock past it.
    due();
    expect((await client.join(run.id)).status).toBe("succeeded");
  }, 15_000); // Well under 5 s alone; the full suite's load can need longer.

  it("records a stopped cron firing as skipped with no run, keeps its schedule, and fires after resume", async () => {
    const { server, client, devStore } = await start();
    let now = Date.parse("2026-11-16T10:00:30.000Z");
    const crons = new StudioCronStore(devStore.sqlite, () => now);
    const cron = crons.create({ threadId: null, entryId: "echo", schedule: parseStudioCronSchedule("* * * * *"),
      request: { entry: "echo", input: "cron" }, createdBy: "operator" });
    const onError = vi.fn();
    const scheduler = new StudioCronScheduler({ store: crons, clock: () => now, onError,
      fire: async () => ({ runId: (await client.run({ entry: "echo", input: "cron" }, { background: true })).id }) });
    cleanups.push(() => scheduler.stop());
    await server.deploymentStop.stop({ by: "operator" });
    now = Date.parse("2026-11-16T10:01:00.000Z");
    scheduler.tick();
    await scheduler.idle();
    expect(devStore.index.list()).toHaveLength(0);
    expect(crons.firings(cron.id)).toMatchObject([{ runId: null, state: "skipped", reason: "deployment_stopped" }]);
    const skipped = { lastSkippedAt: "2026-11-16T10:01:00.000Z", nextRunAt: "2026-11-16T10:02:00.000Z", lastRunId: null, paused: false };
    expect(studioCronView(crons.get(cron.id)!)).toMatchObject(skipped);
    expect(crons.list().map(studioCronView)).toMatchObject([skipped]);
    expect(onError).not.toHaveBeenCalled();
    await server.deploymentStop.resume({ by: "operator" });
    scheduler.tick();
    await scheduler.idle();
    expect(devStore.index.list()).toHaveLength(0);
    now = Date.parse("2026-11-16T10:02:00.000Z");
    scheduler.tick();
    await scheduler.idle();
    const fired = crons.firings(cron.id);
    expect(fired.map((item) => item.state)).toEqual(["skipped", "started"]);
    expect((await client.join(fired[1]!.runId!)).status).toBe("succeeded");
    expect(devStore.index.list()).toHaveLength(1);
  });

  it("cancels running and queued runs through cancelRun's path and audits both with the stop actor", async () => {
    const { server, client, devStore, started } = await start();
    const running = await client.run({ entry: "gated", input: "hold" }, { background: true });
    await started;
    const queued = await client.run({ entry: "echo", input: "later", afterSeconds: 3600 }, { background: true });
    const cancel = vi.spyOn(cancellation, "cancelStudioRunWith");
    const state = await server.deploymentStop.stop({ by: "operator", cancelInFlight: true });
    expect(cancel.mock.calls.map((call) => [call[1], call[2]]).sort()).toEqual([[running.id, "interrupt"], [queued.id, "interrupt"]].sort());
    expect((await client.getRun(running.id)).status).toBe("cancelled");
    expect((await client.getRun(queued.id)).status).toBe("cancelled");
    expect(devStore.events.count(queued.id)).toBe(0);
    const audited = await receipts(client);
    expect(audited.receipts.find((item) => item.action === "deployment.stop")).toMatchObject({ actor: "operator", detail: { cancelled: 2, cancelInFlight: true } });
    expect(audited.receipts.filter((item) => item.action === "run.cancel").map((item) => [item.runId, item.actor]).sort())
      .toEqual([[running.id, "operator"], [queued.id, "operator"]].sort());
    expect(await server.deploymentStop.stop({ by: "other", cancelInFlight: true })).toEqual(state);
    expect(cancel).toHaveBeenCalledTimes(2);
    expect(await receipts(client)).toEqual(audited);
    await server.deploymentStop.resume({ by: "operator" });
    expect((await client.getRun(queued.id)).status).toBe("cancelled");
  });

  it("cancels a scheduler start whose first run event is still pending", async () => {
    const { server, client, startingEntered, releaseStarting } = await start();
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const enqueue = vi.spyOn(StudioRunScheduler.prototype, "enqueue");
    const run = await client.run({ entry: "starting", input: { note: "review" }, afterSeconds: 3600 }, { background: true });
    const scheduler = enqueue.mock.contexts[0]!;
    now += 3_600_000;
    tick(scheduler);
    await startingEntered;
    expect(scheduler.isStarting(run.id)).toBe(true);
    const cancel = vi.spyOn(cancellation, "cancelStudioRunWith");
    const stopped = server.deploymentStop.stop({ by: "operator", cancelInFlight: true });
    // stop's serialized callback reaches the cancel while the start is still held; cancellation now waits for the first
    // event. Since the A7 slice a0 run store seam the callback awaits its run store reads first, so let those settle
    // (a bounded number of turns, the start still held) rather than a single microtask.
    for (let turn = 0; turn < 20 && cancel.mock.calls.length === 0; turn += 1) await new Promise((resolve) => setImmediate(resolve));
    const callsBeforeRelease = cancel.mock.calls.length;
    releaseStarting();
    await stopped;
    expect(callsBeforeRelease).toBe(1);
    expect((await client.getRun(run.id)).status).toBe("cancelled");
    expect((await receipts(client)).receipts.find((item) => item.action === "deployment.stop")).toMatchObject({ detail: { cancelled: 1 } });
  });

  it.each([undefined, false])("does not cancel with cancelInFlight=%s and still allows explicit user cancels", async (cancelInFlight) => {
    const { server, client, started } = await start();
    const running = await client.run({ entry: "gated", input: "hold" }, { background: true });
    await started;
    const queued = await client.run({ entry: "echo", input: "later", afterSeconds: 3600 }, { background: true });
    const cancel = vi.spyOn(cancellation, "cancelStudioRunWith");
    await server.deploymentStop.stop({ by: "operator", ...(cancelInFlight === undefined ? {} : { cancelInFlight }) });
    expect(cancel).not.toHaveBeenCalled();
    expect((await receipts(client)).receipts.find((item) => item.action === "deployment.stop")).toMatchObject({ detail: { cancelled: 0 } });
    expect((await client.getRun(running.id)).status).toBe("running");
    expect((await client.getRun(queued.id)).status).toBe("queued");
    expect((await client.cancel(running.id)).status).toBe("cancelled");
    expect((await client.cancel(queued.id)).status).toBe("cancelled");
    expect(cancel).toHaveBeenCalledTimes(2);
  });

  it("cancels waiting and paused continuations but leaves terminal runs unchanged", async () => {
    const { server, client, devStore } = await start();
    const waiting = await client.run({ entry: "review-gate", input: { note: "review" } });
    const paused = await client.run({ entry: "echo", input: "pause", breakpoints: { before: ["final"] } });
    const terminal = await client.run({ entry: "echo", input: "done" });
    expect([waiting.status, paused.status, terminal.status]).toEqual(["waiting", "paused", "succeeded"]);
    const cancel = vi.spyOn(cancellation, "cancelStudioRunWith");
    await server.deploymentStop.stop({ by: "operator", cancelInFlight: true });
    expect(cancel).toHaveBeenCalledTimes(2);
    for (const id of [waiting.id, paused.id]) {
      expect((await client.getRun(id)).status).toBe("cancelled");
      expect((await devStore.runs.get(id))?.metadata).toHaveProperty("workflowRunClaim");
    }
    expect((await client.getRun(terminal.id)).status).toBe("succeeded");
    expect((await receipts(client)).receipts.find((item) => item.action === "deployment.stop")).toMatchObject({ detail: { cancelled: 2 } });
  });

  it("attempts every cancellation even when one existing cancel path refuses, and stays stopped", async () => {
    const { server, client } = await start();
    const first = await client.run({ entry: "echo", input: 1, afterSeconds: 3600 }, { background: true });
    const second = await client.run({ entry: "echo", input: 2, afterSeconds: 3600 }, { background: true });
    const cancel = vi.spyOn(cancellation, "cancelStudioRunWith").mockRejectedValueOnce(new Error("cancel refused"));
    await expect(server.deploymentStop.stop({ by: "operator", cancelInFlight: true })).rejects.toThrow();
    expect(cancel).toHaveBeenCalledTimes(2);
    expect(server.deploymentStop.state().stopped).not.toBeNull();
    const statuses = await Promise.all([first.id, second.id].map(async (id) => (await client.getRun(id)).status));
    expect(statuses.sort()).toEqual(["cancelled", "queued"]);
  });
});

import { request as httpRequest, type ClientRequest } from "node:http";

describe("deployment stop deadline repairs", () => {
  it("revokes a lease whose request body arrives after the drain deadline, before any run starts", async () => {
    const { server, client, devStore } = await start();
    let entered!: () => void;
    const admitted = new Promise<void>((resolve) => { entered = resolve; });
    const admit = server.deploymentStop.admit.bind(server.deploymentStop);
    vi.spyOn(server.deploymentStop, "admit").mockImplementation(() => { const release = admit(); entered(); return release; });
    const tracked = vi.spyOn(StudioRunRegistry.prototype, "track");
    const body = JSON.stringify({ entry: "echo", input: "late body" });
    let outgoing!: ClientRequest;
    const response = new Promise<{ status: number | undefined; body: string }>((resolve, reject) => {
      outgoing = httpRequest(`${server.url}/studio/v1/runs`, { method: "POST", headers: {
        authorization: `Bearer ${server.token}`, "content-type": "application/json", "content-length": Buffer.byteLength(body)
      } }, (incoming) => {
        let text = "";
        incoming.setEncoding("utf8");
        incoming.on("data", (chunk: string) => { text += chunk; });
        incoming.on("end", () => resolve({ status: incoming.statusCode, body: text }));
        incoming.on("error", reject);
      });
      outgoing.on("error", reject);
      outgoing.write(body.slice(0, 1));
    });
    const pending = response.then((reply) => ({ reply }), (error: unknown) => ({ error }));
    await admitted;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let settled = false;
    const stopped = server.deploymentStop.stop({ by: "operator", cancelInFlight: true }).then((state) => { settled = true; return state; });
    try {
      await vi.advanceTimersByTimeAsync(9_999);
      expect(settled).toBe(false);
      expect(devStore.index.list()).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(1);
      await stopped;
      expect(server.deploymentStop.state().stopped).not.toBeNull();
      outgoing.end(body.slice(1));
      const result = await pending;
      expect(result).toHaveProperty("reply");
      if (!("reply" in result)) throw new Error("The held request did not return an HTTP response");
      expect(result.reply.status).toBe(503);
      expect(JSON.parse(result.reply.body)).toMatchObject({ error: { code: "deployment_stopped" } });
      expect(tracked).not.toHaveBeenCalled();
      expect(devStore.index.list()).toHaveLength(0);
      expect((await receipts(client)).receipts.find((item) => item.action === "deployment.stop")).toMatchObject({
        detail: { leasesOutstanding: 1, leasesRevoked: 1, cancelled: 0, incomplete: 0 }
      });
    } finally {
      vi.useRealTimers();
      outgoing.destroy();
      await pending;
      await stopped;
    }
  });

  it("cancels a known-id Continue once after first-event identification within the same five-second bound", async () => {
    const { server, client, devStore } = await start();
    const paused = await client.run({ entry: "review-gate", input: { note: "review" }, breakpoints: { before: ["review"] } });
    expect(paused.status).toBe("paused");
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const entering = new Promise<void>((resolve) => { entered = resolve; });
    const resume = reviewApp.resumeWorkflow.bind(reviewApp);
    vi.spyOn(reviewApp, "resumeWorkflow").mockImplementation(async (workflow, input, options) => {
      entered(); await gate; return resume(workflow, input, options);
    });
    const tracked = vi.spyOn(StudioRunRegistry.prototype, "track");
    const priorEvents = devStore.events.count(paused.id);
    const pending = fetch(`${server.url}/studio/v1/runs/${paused.id}/continue`, {
      method: "POST", headers: { authorization: `Bearer ${server.token}`, "content-type": "application/json", prefer: "respond-async" },
      body: "{}"
    }).then(async (response) => ({ status: response.status, body: await response.json() }), (error: unknown) => ({ error }));
    await entering;
    const registry = tracked.mock.contexts[0] as unknown as StudioRunRegistry;
    expect(devStore.index.get(paused.id)?.status).toBe("running");
    expect(registry.runControllers.has(paused.id)).toBe(false);
    expect(registry.controllers.size).toBe(1);
    const cancel = vi.spyOn(cancellation, "cancelStudioRunWith");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let settled = false;
    const stopped = server.deploymentStop.stop({ by: "operator", cancelInFlight: true })
      .then((state) => { settled = true; return { state }; }, (error: unknown) => { settled = true; return { error }; });
    try {
      await vi.waitFor(() => expect(server.deploymentStop.state().stopped).not.toBeNull());
      expect(settled).toBe(false);
      expect(cancel).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(4_000);
      expect(settled).toBe(false);
      expect(cancel).not.toHaveBeenCalled();
      expect(devStore.events.count(paused.id)).toBe(priorEvents);
      release();
      expect(await pending).toMatchObject({ status: 202, body: { id: paused.id } });
      expect(await stopped).toHaveProperty("state");
      expect(cancel.mock.calls.map((call) => call[1])).toEqual([paused.id]);
      expect((await client.getRun(paused.id)).status).toBe("cancelled");
      const audited = await receipts(client);
      expect(audited.receipts.filter((item) => item.action === "run.cancel").map((item) => item.runId)).toEqual([paused.id]);
      expect(audited.receipts.find((item) => item.action === "deployment.stop")).toMatchObject({
        detail: { cancelled: 1, incomplete: 0, leasesRevoked: 1 }
      });
    } finally {
      vi.useRealTimers();
      release();
      await pending;
      await stopped;
    }
  });
});

describe("deployment stop late-registration chokepoint", () => {
  it("cancels an admitted Resume registering after the drain deadline even when its waiting row was already cancelled", async () => {
    const { server, client, devStore } = await start();
    const waiting = await client.run({ entry: "review-gate", input: { note: "review" } });
    expect(waiting.status).toBe("waiting");
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const entering = new Promise<void>((resolve) => { entered = resolve; });
    const resume = reviewApp.resumeWorkflow.bind(reviewApp);
    vi.spyOn(reviewApp, "resumeWorkflow").mockImplementation(async (workflow, input, options) => {
      entered(); await gate; return resume(workflow, input, options);
    });
    const tracked = vi.spyOn(StudioRunRegistry.prototype, "track");
    const priorEvents = devStore.events.count(waiting.id);
    const pending = fetch(`${server.url}/studio/v1/runs/${waiting.id}/resume`, {
      method: "POST", headers: { authorization: `Bearer ${server.token}`, "content-type": "application/json", prefer: "respond-async" },
      body: JSON.stringify({ checkpointId: waiting.checkpoints.at(-1)!.id, approval: { nodeId: "review", approved: true } })
    }).then(async (response) => ({ status: response.status, body: await response.json() }), (error: unknown) => ({ error }));
    await entering;
    const registry = tracked.mock.contexts[0] as unknown as StudioRunRegistry;
    const controller = [...registry.controllers][0]!;
    expect(registry.runControllers.has(waiting.id)).toBe(false);
    expect(devStore.index.get(waiting.id)?.status).toBe("waiting");
    const cancel = vi.spyOn(cancellation, "cancelStudioRunWith");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let settled = false;
    const stopped = server.deploymentStop.stop({ by: "resume-operator", cancelInFlight: true })
      .then((state) => { settled = true; return { state }; }, (error: unknown) => { settled = true; return { error }; });
    try {
      await vi.waitFor(() => expect(server.deploymentStop.state().stopped).not.toBeNull());
      expect(settled).toBe(false);
      await vi.waitFor(() => expect(devStore.index.get(waiting.id)?.status).toBe("cancelled"));
      expect(controller.signal.aborted).toBe(false);
      expect(devStore.events.count(waiting.id)).toBe(priorEvents);
      await vi.advanceTimersByTimeAsync(4_000);
      release();
      expect(await pending).toMatchObject({ status: 202, body: { id: waiting.id } });
      expect(await stopped).toHaveProperty("state");
      expect(controller.signal.aborted).toBe(true);
      expect(controller.signal.reason).toBeInstanceOf(cancellation.StudioRunCancelled);
      expect((await client.getRun(waiting.id)).status).toBe("cancelled");
      expect(cancel.mock.calls.map((call) => call[1])).toEqual([waiting.id, waiting.id]);
      const audited = await receipts(client);
      expect(audited.receipts.find((item) => item.action === "deployment.stop" && item.detail.cancelled !== undefined))
        .toMatchObject({ actor: "resume-operator", detail: { cancelled: 1, incomplete: 0 } });
      expect(audited.receipts.filter((item) => item.action === "deployment.stop" && item.detail.cancelledLate === 1))
        .toMatchObject([{ actor: "resume-operator", runId: waiting.id, detail: { cancelInFlight: true, cancelledLate: 1,
          stopAt: server.deploymentStop.state().stopped!.at } }]);
      expect((await client.send<{ ok: boolean }>("POST", "/studio/v1/receipts/verify")).ok).toBe(true);
    } finally {
      vi.useRealTimers();
      release();
      await pending;
      await stopped;
    }
  }, 30_000);

  it("audits first registration of a deadline-aborted controller while the deployment stays stopped", async () => {
    const { server, client, devStore, startingEntered, releaseStarting } = await start();
    const tracked = vi.spyOn(StudioRunRegistry.prototype, "track");
    const pending = client.run({ entry: "starting", input: { note: "review" } }, { background: true })
      .then((run) => ({ run }), (error: unknown) => ({ error }));
    await startingEntered;
    const registry = tracked.mock.contexts[0] as unknown as StudioRunRegistry;
    const controller = [...registry.controllers][0]!;
    expect(registry.runControllers.size).toBe(0);
    expect(devStore.index.list()).toHaveLength(0);
    const cancel = vi.spyOn(cancellation, "cancelStudioRunWith");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let settled = false;
    const stopped = server.deploymentStop.stop({ by: "deadline-operator", cancelInFlight: true })
      .then((state) => { settled = true; return state; });
    try {
      await vi.advanceTimersByTimeAsync(10_000);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(5_000);
      const state = await stopped;
      expect(controller.signal.aborted).toBe(true);
      expect(controller.signal.reason).toBeInstanceOf(cancellation.StudioRunCancelled);
      expect(cancel).not.toHaveBeenCalled();
      const original = (await receipts(client)).receipts.find((item) => item.action === "deployment.stop")!;
      expect(original).toMatchObject({ actor: "deadline-operator", detail: { cancelled: 0, incomplete: 1 } });
      // Keep the deployment stopped: the first registration must audit even though the deadline aborted it.
      releaseStarting();
      const response = await pending;
      expect(response).toHaveProperty("run");
      if (!("run" in response)) throw new Error("The deadline-aborted start did not return its run");
      await Promise.all([...registry.completions]);
      expect(server.deploymentStop.state()).toEqual(state);
      expect((await client.getRun(response.run.id)).status).toBe("cancelled");
      expect(cancel.mock.calls.map((call) => [call[1], call[2]])).toEqual([[response.run.id, "interrupt"]]);
      const audited = await receipts(client);
      expect(audited.receipts.find((item) => item.id === original.id)).toEqual(original);
      expect(audited.receipts.filter((item) => item.action === "run.cancel"))
        .toMatchObject([{ actor: "deadline-operator", runId: response.run.id, detail: { status: "cancelled" } }]);
      expect(audited.receipts.filter((item) => item.action === "deployment.stop" && item.detail.cancelledLate === 1))
        .toMatchObject([{ actor: "deadline-operator", runId: response.run.id,
          detail: { cancelInFlight: true, cancelledLate: 1, stopAt: state.stopped!.at } }]);
      expect((await client.send<{ ok: boolean }>("POST", "/studio/v1/receipts/verify")).ok).toBe(true);
    } finally {
      vi.useRealTimers();
      releaseStarting();
      await pending;
      await stopped;
    }
  }, 30_000);

  it.each([true, false])("handles a controller registering after the stop receipt with cancelInFlight=%s", async (cancelInFlight) => {
    const { server, client } = await start();
    const tracked = vi.spyOn(StudioRunRegistry.prototype, "track");
    const finished = await client.run({ entry: "echo", input: "registration fixture" });
    const registry = tracked.mock.contexts[0] as unknown as StudioRunRegistry;
    await server.deploymentStop.stop({ by: "late-operator", cancelInFlight });
    const original = (await receipts(client)).receipts.find((item) => item.action === "deployment.stop")!;
    const cancel = vi.spyOn(cancellation, "cancelStudioRunWith").mockResolvedValue({ ...finished, status: "cancelled" });
    const controller = new AbortController();
    // Deterministic registration fixture: exercise the exact set-then-touch notification used by execution.
    registry.controllers.add(controller);
    registry.runControllers.set(finished.id, controller);
    try {
      registry.touch(finished.id);
      expect(controller.signal.aborted).toBe(cancelInFlight);
      if (cancelInFlight) {
        expect(controller.signal.reason).toBeInstanceOf(cancellation.StudioRunCancelled);
        await Promise.all([...registry.completions]);
        expect(cancel.mock.calls.map((call) => [call[1], call[2]])).toEqual([[finished.id, "interrupt"]]);
      } else expect(cancel).not.toHaveBeenCalled();
      registry.touch(finished.id);
      const audited = await receipts(client);
      expect(audited.receipts.find((item) => item.id === original.id)).toEqual(original);
      const late = audited.receipts.filter((item) => item.action === "deployment.stop" && item.detail.cancelledLate === 1);
      expect(late).toHaveLength(cancelInFlight ? 1 : 0);
      if (cancelInFlight) expect(late[0]).toMatchObject({ actor: "late-operator", runId: finished.id,
        detail: { cancelledLate: 1, cancelInFlight: true, stopAt: server.deploymentStop.state().stopped!.at } });
      expect(cancel).toHaveBeenCalledTimes(cancelInFlight ? 1 : 0);
    } finally {
      registry.runControllers.delete(finished.id);
      registry.controllers.delete(controller);
    }
  });
});
