// Queued and delayed runs survive a server restart: a second server on the same store adopts them and starts them.
// Deterministic fixtures: a function model, SQLite files in a temp directory, no provider and no network.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { agent, agentStep, createOmega, defineWorkflow, InMemoryTraceSink, inputStep, outputStep, workflowEdge } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { StudioClient, type StudioRunView } from "@omega/studio-protocol";
import type { StudioProject, StudioProjectEntry } from "../project/types.js";
import { startStudioServer, type StudioServerOptions } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { runtimeKey, type RuntimeIdentity } from "../store/revision-ownership.js";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** One model shared by every server of a test: it records which tagged runs it answered and how many ran at once. */
function recorder() {
  const answered: string[] = [];
  let active = 0, peak = 0;
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const model = functionModel({
    id: "queued-restart-model",
    respond: async (request) => {
      const tag = String(request.metadata?.tag ?? "untagged");
      active += 1; peak = Math.max(peak, active);
      try {
        if (request.metadata?.hold === true) {
          request.signal?.addEventListener("abort", release, { once: true });
          await held;
        } else if (request.metadata?.slow === true) await sleep(120);
        answered.push(tag);
        return JSON.stringify(request.metadata?.threadState ?? null);
      } finally { active -= 1; }
    }
  });
  return { model, answered, release, peak: () => peak };
}

function project(dir: string, rec: ReturnType<typeof recorder>): StudioProject {
  const reader = agent({ id: "restart-reader", name: "Reader", model: rec.model.id, instructions: "Answer.", memory: false });
  const definition = defineWorkflow({
    id: "queued-restart-flow", name: "Queued restart flow",
    steps: [inputStep("input"), agentStep("read", reader), outputStep("final")],
    edges: [workflowEdge("input", "read"), workflowEdge("read", "final")]
  });
  const app = createOmega({ providers: [rec.model], trace: new InMemoryTraceSink() });
  const entry: StudioProjectEntry = {
    id: definition.workflow.id, kind: "workflow", label: "Queued restart flow", source: { module: "./flow.ts", export: "workflow" },
    body: { workflow: definition.workflow, agents: [], tools: [], fixture: { workflow: definition.workflow, app, definition } }
  };
  return { name: "queued-restart-test", root: dir, source: "manifest", secretValues: [], entries: [entry] };
}

function world() {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-studio-queued-restart-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const location = path.join(dir, "studio.sqlite");
  const rec = recorder();
  cleanups.push(rec.release);
  const proj = project(dir, rec);
  // The option is passed through a variable: the RED commit collects against the unmodified option type.
  async function boot(extra: Record<string, unknown> = {}) {
    const devStore = await StudioDevStore.open({ location });
    const server = await startStudioServer({ project: proj, devStore, orphanSweepIntervalMs: 25, ...extra } as StudioServerOptions);
    let closed = false;
    const close = async () => { if (closed) return; closed = true; await server.close(); devStore.close(); };
    cleanups.push(close);
    return { devStore, server, close, client: new StudioClient({ baseUrl: server.url, token: server.token }) };
  }
  return { rec, boot, entryId: proj.entries[0]!.id, proj, location };
}
type Boot = Awaited<ReturnType<ReturnType<typeof world>["boot"]>>;

const enqueue = (server: Boot, threadId: string, body: Record<string, unknown>) =>
  server.client.send<StudioRunView>("POST", `/studio/v1/threads/${threadId}/runs`, { multitaskStrategy: "enqueue", ...body }, { Prefer: "respond-async" });
const settle = (server: Boot, runId: string, status: string) =>
  expect.poll(() => server.devStore.index.get(runId)?.status, { timeout: 8_000, interval: 25 }).toBe(status);

describe("queued runs survive a restart", { timeout: 30_000 }, () => {
  it("a run enqueued behind a busy thread starts on the next server, keeping its id, thread link and input", async () => {
    const w = world();
    const a = await w.boot();
    const thread = await a.client.createThread({ entryId: w.entryId });
    const busy = await a.client.runOnThread(thread.id, { input: "busy", metadata: { hold: true, tag: "busy" } }, { background: true });
    await expect.poll(() => a.devStore.index.get(busy.id)?.status, { timeout: 5_000, interval: 25 }).toBe("running");
    const queued = await enqueue(a, thread.id, { input: "after restart", metadata: { tag: "queued-one" } });
    expect(a.devStore.index.get(queued.id)?.status).toBe("queued");
    await a.close();
    const b = await w.boot();
    await settle(b, queued.id, "succeeded");
    expect(w.rec.answered.filter((tag) => tag === "queued-one")).toHaveLength(1);
    expect(b.devStore.threads.linkOf(queued.id)).toMatchObject({ threadId: thread.id, entryId: w.entryId });
    expect(b.devStore.index.get(queued.id)?.input).toMatchObject({ input: "after restart", sessionId: thread.id });
    expect(b.devStore.policies.get(queued.id)?.cancellationReason).toBeUndefined();
  });

  it("an afterSeconds run restarted before its time waits for it; one whose time passed starts at once", async () => {
    const w = world();
    const a = await w.boot();
    const early = await a.client.run({ entry: w.entryId, input: "early", afterSeconds: 2, metadata: { tag: "early" } } as never, { background: true });
    const soon = await a.client.run({ entry: w.entryId, input: "soon", afterSeconds: 1, metadata: { tag: "soon" } } as never, { background: true });
    const startedAt = Date.now();
    await a.close();
    await sleep(1_100); // `soon`'s start time passes while no server runs.
    const b = await w.boot();
    await settle(b, soon.id, "succeeded");
    expect(w.rec.answered).not.toContain("early");
    expect(b.devStore.index.get(early.id)?.status).toBe("queued");
    await settle(b, early.id, "succeeded");
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(1_900);
  });

  it("with --max-concurrent-runs 1, queued runs resume one at a time in the order they were accepted", async () => {
    const w = world();
    const a = await w.boot({ maxConcurrentRuns: 1 });
    await a.client.run({ entry: w.entryId, input: "hold", metadata: { hold: true, tag: "hold" } } as never, { background: true });
    const ids: string[] = [];
    for (const tag of ["first", "second", "third"]) {
      ids.push((await a.client.run({ entry: w.entryId, input: tag, metadata: { slow: true, tag } } as never, { background: true })).id);
      await sleep(5);
    }
    for (const id of ids) expect(a.devStore.index.get(id)?.status).toBe("queued");
    await a.close();
    const b = await w.boot({ maxConcurrentRuns: 1 });
    for (const id of ids) await settle(b, id, "succeeded");
    expect(w.rec.answered.filter((tag) => tag !== "hold")).toEqual(["first", "second", "third"]);
    expect(w.rec.peak()).toBe(1);
  });

  it("two live servers sweeping a dead server's queue run each queued run exactly once", async () => {
    const w = world();
    const a = await w.boot();
    const thread = await a.client.createThread({ entryId: w.entryId });
    await a.client.runOnThread(thread.id, { input: "busy", metadata: { hold: true, tag: "busy" } }, { background: true });
    const ids: string[] = [];
    for (const tag of ["one", "two"]) ids.push((await enqueue(a, thread.id, { input: tag, metadata: { tag } })).id);
    await a.close();
    const [b, c] = await Promise.all([w.boot(), w.boot()]);
    for (const id of ids) await settle(b, id, "succeeded");
    await sleep(200);
    expect(w.rec.answered.filter((tag) => tag === "one")).toHaveLength(1);
    expect(w.rec.answered.filter((tag) => tag === "two")).toHaveLength(1);
    for (const id of ids) expect(c.devStore.index.get(id)?.attempt).toBe(1);
  });

  it("a queued run the user cancelled before the sweep stays cancelled and never starts", async () => {
    const w = world();
    const a = await w.boot();
    const thread = await a.client.createThread({ entryId: w.entryId });
    await a.client.runOnThread(thread.id, { input: "busy", metadata: { hold: true, tag: "busy" } }, { background: true });
    const queued = await enqueue(a, thread.id, { input: "cancelled", metadata: { tag: "cancelled" } });
    const kept = await enqueue(a, thread.id, { input: "kept", metadata: { tag: "kept" } });
    await a.close();
    const peer = await StudioDevStore.open({ location: w.location });
    cleanups.push(() => peer.close());
    expect(peer.index.cancelUnowned(queued.id, ["queued"], new Date().toISOString())).toBe(true);
    const b = await w.boot();
    await settle(b, kept.id, "succeeded");
    expect(b.devStore.index.get(queued.id)?.status).toBe("cancelled");
    expect(w.rec.answered).not.toContain("cancelled");
  });

  it("a busy-thread enqueue with fromThreadState reads its seed at dispatch on the next server", async () => {
    const w = world();
    const a = await w.boot();
    const thread = await a.client.createThread({ entryId: w.entryId });
    const first = await a.client.runOnThread(thread.id, { input: "seed source", metadata: { tag: "source" } });
    await a.client.runOnThread(thread.id, { input: "busy", metadata: { hold: true, tag: "busy" } }, { background: true });
    const queued = await enqueue(a, thread.id, { input: "seeded", fromThreadState: true, metadata: { tag: "seeded" } });
    expect(a.devStore.policies.get(queued.id)?.seedFromThreadState).toBe(true);
    await a.close();
    const b = await w.boot();
    await settle(b, queued.id, "succeeded");
    const seed = (await b.devStore.runs.get(queued.id))?.input.metadata?.threadState;
    expect(seed).toBeDefined();
    expect(seed).not.toBeNull();
    expect(b.devStore.threads.runsOf(thread.id)).toContain(first.id);
  });

  it.each([
    ["an experiment row", { experiment: true, delayed: false }, "studio_restart_queued"],
    ["a delayed experiment row", { experiment: true, delayed: true }, "studio_restart_before_start"],
    ["a run whose entry no longer loads", { entry: "gone-entry", delayed: false }, "studio_restart_queued"],
    ["a delayed run whose entry no longer loads", { entry: "gone-entry", delayed: true }, "studio_restart_before_start"]
  ] as const)("%s is still cancelled with its reason", async (_name, shape, reason) => {
    const w = world();
    const seeder = await StudioDevStore.open({ location: w.location });
    cleanups.push(() => seeder.close());
    const workflow = w.proj.entries[0]!.body!.workflow;
    const at = new Date().toISOString();
    seeder.index.queue({
      id: "seeded-run", workflowId: workflow.id, workflow, createdAt: at,
      input: { input: "x", ...("experiment" in shape ? { metadata: { studioExperiment: { id: "e", dataset: "d", rowId: "r", index: 0 } } } : {}) }
    });
    seeder.threads.link({ runId: "seeded-run", threadId: null, entryId: "entry" in shape ? shape.entry : w.entryId, createdAt: at });
    seeder.policies.set({
      runId: "seeded-run", createdAt: at, queuedBy: { pid: 2_147_483_000, server: "dead-server" },
      ...(shape.delayed ? { startAfter: new Date(Date.now() + 60_000).toISOString() } : {})
    });
    const b = await w.boot();
    expect(b.devStore.index.get("seeded-run")?.status).toBe("cancelled");
    expect(b.devStore.policies.get("seeded-run")?.cancellationReason).toBe(reason);
  });

  it('queuedRunsOnRestart "cancel" keeps the old behaviour: the queued run is cancelled with its reason', async () => {
    const w = world();
    const a = await w.boot();
    const thread = await a.client.createThread({ entryId: w.entryId });
    await a.client.runOnThread(thread.id, { input: "busy", metadata: { hold: true, tag: "busy" } }, { background: true });
    const queued = await enqueue(a, thread.id, { input: "cancel on restart", metadata: { tag: "never" } });
    await a.close();
    const b = await w.boot({ queuedRunsOnRestart: "cancel" });
    expect(b.devStore.index.get(queued.id)?.status).toBe("cancelled");
    expect(b.devStore.policies.get(queued.id)?.cancellationReason).toBe("studio_restart_queued");
    expect(w.rec.answered).not.toContain("never");
  });

  it("a managed revision's queue is adopted only after its lease expires, and then belongs to the new runtime", async () => {
    const w = world();
    const old: RuntimeIdentity = { deploymentId: "restart-deployment", revision: 1, runtimeId: "old", incarnation: "boot-1" };
    const next: RuntimeIdentity = { ...old, revision: 2, runtimeId: "candidate", incarnation: "boot-2" };
    const seeder = await StudioDevStore.open({ location: w.location });
    cleanups.push(() => seeder.close());
    seeder.revisionOwnership.register(old, 300_000);
    expect(seeder.revisionOwnership.activate(old, 0, 1)).toBe(1);
    const workflow = w.proj.entries[0]!.body!.workflow;
    const at = new Date().toISOString();
    seeder.index.queue({ id: "managed-queued", workflowId: workflow.id, workflow, createdAt: at, input: { input: "managed", metadata: { tag: "managed" } } });
    seeder.threads.link({ runId: "managed-queued", threadId: null, entryId: w.entryId, createdAt: at });
    seeder.policies.set({ runId: "managed-queued", createdAt: at, queuedBy: { pid: process.pid, server: "old-server", runtime: old } });
    const peer = await StudioDevStore.open({ location: w.location });
    cleanups.push(() => peer.close());
    peer.revisionOwnership.register(next, 300_000);
    expect(peer.revisionOwnership.activate(next, 1, 1)).toBe(2);
    const server = await startStudioServer({ project: w.proj, devStore: peer, runtime: next, orphanSweepIntervalMs: 25 } as StudioServerOptions);
    cleanups.push(() => server.close());
    await sleep(150);
    expect(peer.index.get("managed-queued")?.status).toBe("queued"); // The old lease still lives.
    seeder.sqlite.prepare("UPDATE studio_runtime_leases SET expires_at = 0 WHERE identity = ?").run(runtimeKey(old));
    await expect.poll(() => peer.index.get("managed-queued")?.status, { timeout: 8_000, interval: 25 }).toBe("succeeded");
    expect(peer.policies.get("managed-queued")?.queuedBy?.runtime).toEqual(next);
    expect(w.rec.answered.filter((tag) => tag === "managed")).toHaveLength(1);
  });

  // A queued run held by a server that went away, ready to be adopted: returns its id and the world.
  async function orphan(tag: string) {
    const w = world();
    const a = await w.boot();
    const thread = await a.client.createThread({ entryId: w.entryId });
    await a.client.runOnThread(thread.id, { input: "busy", metadata: { hold: true, tag: "busy" } }, { background: true });
    const queued = await enqueue(a, thread.id, { input: tag, metadata: { tag } });
    await a.close();
    return { w, id: queued.id };
  }

  it("a claim that fails once leaves the run queued for the next sweep instead of cancelling it in the same call", async () => {
    const { w, id } = await orphan("claim-fails");
    const store = await StudioDevStore.open({ location: w.location });
    let failed = false;
    const get = store.policies.get.bind(store.policies);
    (store.policies as { get: typeof get }).get = (runId: string) => {
      if (runId === id && !failed) { failed = true; throw new Error("SQLITE_BUSY: database is locked"); }
      return get(runId);
    };
    const server = await startStudioServer({ project: w.proj, devStore: store, orphanSweepIntervalMs: 25 } as StudioServerOptions);
    cleanups.push(async () => { await server.close(); store.close(); });
    expect(failed).toBe(true);
    expect(store.index.get(id)?.status).not.toBe("cancelled");
    expect(store.policies.get(id)?.cancellationReason).toBeUndefined();
    await expect.poll(() => store.index.get(id)?.status, { timeout: 8_000, interval: 25 }).toBe("succeeded");
    expect(w.rec.answered.filter((tag) => tag === "claim-fails")).toHaveLength(1);
  });

  it("a server that fails to listen adopts and starts nothing; the next server adopts the run exactly once", async () => {
    const { w, id } = await orphan("listen-fails");
    const store = await StudioDevStore.open({ location: w.location });
    cleanups.push(() => store.close());
    await expect(startStudioServer({ project: w.proj, devStore: store, orphanSweepIntervalMs: 25,
      beforeListen: () => { throw new Error("port taken"); } } as StudioServerOptions)).rejects.toThrow("port taken");
    await sleep(300); // Long enough for a wrongly adopted run to start and answer.
    expect(w.rec.answered).not.toContain("listen-fails");
    expect(store.index.get(id)?.status).toBe("queued");
    const next = await w.boot();
    await settle(next, id, "succeeded");
    await sleep(200);
    expect(w.rec.answered.filter((tag) => tag === "listen-fails")).toHaveLength(1);
    expect(next.devStore.index.get(id)?.attempt).toBe(1);
  });

  it("the periodic sweep of a running server adopts the queue of a peer that stops while it runs", async () => {
    const w = world();
    const b = await w.boot();
    const a = await w.boot();
    const thread = await a.client.createThread({ entryId: w.entryId });
    await a.client.runOnThread(thread.id, { input: "busy", metadata: { hold: true, tag: "busy" } }, { background: true });
    const queued = await enqueue(a, thread.id, { input: "peer", metadata: { tag: "peer" } });
    await sleep(100);
    expect(b.devStore.index.get(queued.id)?.status).toBe("queued"); // The peer is alive: nothing is taken.
    await a.close();
    await settle(b, queued.id, "succeeded");
    expect(w.rec.answered.filter((tag) => tag === "peer")).toHaveLength(1);
  });
});
