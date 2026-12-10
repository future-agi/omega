// A stopped run's record names who stopped it, from the stopper stored on the run's policy when it was cancelled
// (`stoppedBy`). The stores keep the first stopper: a later cancel by another actor does not replace it, on the SQLite
// file and on the Postgres run store. A cancel made by Studio itself (a client that went away from an onDisconnect
// cancel run, a multitask interrupt) names Studio; a run cancelled before stoppedBy was stored reads as before.
// The Postgres cases run only when OMEGA_TEST_POSTGRES_URL names a database; the URL is not printed.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentWorkflow } from "@omega/core";
import { withStudioToken, type RunRecordControl, type RunRecordV1, type StudioRunView } from "@omega/studio-protocol";
import { startW5, type W5Server } from "../../e2e/run-protocol-project.js";
import type { StudioProject } from "../project/types.js";
import { createPostgresStudioRunStore, dropPostgresStudioRunStoreSchema } from "../runs/postgres-run-store.js";
import { openStudioRunStoreUrl } from "../runs/run-store-url.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";

const url = process.env.OMEGA_TEST_POSTGRES_URL;
const cleanups: Array<() => unknown> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const AT = "2026-01-02T03:04:05.000Z";
const TOKEN_STOP: RunRecordControl = { action: "cancel", actor: { kind: "operator", display: "deployment token" }, at: AT };
const USER_STOP: RunRecordControl = { action: "cancel", actor: { kind: "user", display: "dana" }, at: "2026-01-02T03:04:06.000Z" };

async function w5(): Promise<W5Server> {
  const server = await startW5();
  cleanups.push(() => server.close());
  return server;
}

async function waitFor<T>(read: () => Promise<T>, done: (value: T) => boolean, label: string, ms = 15_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}: ${JSON.stringify(value).slice(0, 200)}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const running = (server: W5Server, runId: string) =>
  waitFor(() => server.client.getRun(runId), (run) => run.status === "running" && run.steps.length > 0, "running");

async function recordOf(base: { url: string; token: string }, runId: string): Promise<RunRecordV1> {
  const view = await (await fetch(`${base.url}/studio/v1/runs/${runId}`, withStudioToken(base.token))).json() as StudioRunView & { runRecord?: RunRecordV1 };
  expect(view.status).toBe("cancelled");
  expect(view.runRecord).toBeDefined();
  return view.runRecord!;
}

describe("the SQLite store keeps the first stopper of a run", () => {
  async function open() {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-studio-stopper-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const store = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
    cleanups.push(() => store.close());
    return store;
  }

  it("markStopped stores the stopper of a run without a policy (which still reads as none) and keeps a run's other marks", async () => {
    const store = await open();
    store.policies.markStopped("bare", TOKEN_STOP);
    expect(store.policies.stoppedBy("bare")).toEqual(TOKEN_STOP);
    expect(store.policies.get("bare")).toBeUndefined();
    store.policies.markInterrupted("bare");
    expect(store.policies.get("bare")).toBeUndefined();
    store.policies.inherit("bare", "child", AT);
    expect(store.policies.get("child")).toBeUndefined();
    store.policies.markSuperseded("bare", "next", AT);
    expect(store.policies.get("bare")).toEqual({ runId: "bare", createdAt: AT, cancellationReason: "superseded", supersededBy: "next" });
    expect(store.policies.stoppedBy("bare")).toEqual(TOKEN_STOP);
    store.policies.set({ runId: "kept", createdAt: AT, onDisconnect: "cancel" });
    store.policies.markInterrupted("kept");
    store.policies.markStopped("kept", TOKEN_STOP);
    expect(store.policies.get("kept")).toEqual({ runId: "kept", createdAt: AT, onDisconnect: "cancel", cancellationReason: "interrupted" });
    expect(store.policies.stoppedBy("kept")).toEqual(TOKEN_STOP);
  });

  it("a second stopper does not overwrite the first", async () => {
    const store = await open();
    store.policies.set({ runId: "twice", createdAt: AT });
    store.policies.markStopped("twice", TOKEN_STOP);
    store.policies.markStopped("twice", USER_STOP);
    expect(store.policies.stoppedBy("twice")).toEqual(TOKEN_STOP);
    store.policies.markStopped("bare", USER_STOP);
    store.policies.markStopped("bare", TOKEN_STOP);
    expect(store.policies.stoppedBy("bare")).toEqual(USER_STOP);
  });
});

describe("a run Studio stopped names Studio; an old run reads as before", { timeout: 40_000 }, () => {
  it("a disconnect cancel gives the system actor \"studio\"", async () => {
    const server = await w5();
    const run = await server.client.run({ entry: "slow", input: "gone", onDisconnect: "cancel" }, { background: true });
    const controller = new AbortController();
    const stream = server.client.streamRun(run.id, { signal: controller.signal, onFrame: () => undefined });
    await running(server, run.id);
    controller.abort();
    await stream.done;
    await waitFor(() => server.client.getRun(run.id), (view) => view.status !== "running", "the run's end");
    const record = await recordOf(server.server, run.id);
    expect(record.control).toMatchObject({ action: "cancel", actor: { kind: "system", display: "studio" } });
    expect(record.statusReason).not.toBe("cancelled_by_user");
  });

  it("a multitask interrupt gives multitask_interrupted, cancelled by the system actor \"studio\"", async () => {
    const server = await w5();
    const thread = await server.client.createThread({ entryId: "slow" });
    const first = await server.client.runOnThread(thread.id, { input: "one" }, { background: true });
    await running(server, first.id);
    const second = await server.client.runOnThread(thread.id, { input: "two", multitaskStrategy: "interrupt" }, { background: true });
    expect(second.id).not.toBe(first.id);
    const record = await recordOf(server.server, first.id);
    expect(record.control).toMatchObject({ action: "cancel", actor: { kind: "system", display: "studio" }, reason: "interrupted" });
    expect(record.statusReason).toBe("multitask_interrupted");
    server.gate.open();
  });

  it("a run cancelled with no stored stopper keeps the user fallback", async () => {
    const server = await w5();
    const run = await server.client.run({ entry: "talk", input: "old", afterSeconds: 3600 }, { background: true });
    expect((await server.client.cancel(run.id)).status).toBe("cancelled");
    expect(server.devStore.policies.stoppedBy(run.id)).toBeDefined();
    // A run cancelled before the stopper was stored: its policy as read, written back whole (a policy read leaves the stopper out).
    const { webhook: _webhook, runEvents: _runEvents, runEventsHeld: _held, ...stored } = server.devStore.policies.get(run.id)!;
    server.devStore.policies.set(stored);
    expect(server.devStore.policies.stoppedBy(run.id)).toBeUndefined();
    const record = await recordOf(server.server, run.id);
    expect(record.control).toMatchObject({ action: "cancel", actor: { kind: "user", display: "user" } });
    expect(record.statusReason).toBe("cancelled_by_user");
  });
});

const echo: AgentWorkflow = {
  id: "echo", name: "Echo", entryNodeIds: ["input"], outputNodeId: "final",
  nodes: [{ id: "input", kind: "input" }, { id: "final", kind: "output" }], edges: [{ id: "e", source: "input", target: "final" }]
};
const TEST_MASKS = { key: Buffer.from("5".repeat(64), "hex"), deployment: "test-deployment" };

describe.skipIf(url === undefined || url === "")("the Postgres run store keeps the first stopper of a run (OMEGA_TEST_POSTGRES_URL)", { timeout: 60_000 }, () => {
  it("markStopped stores the stopper of a run without a policy (which still reads as none), keeps its other marks and does not overwrite the first stopper", async () => {
    const schema = `omega_stopper_${String(process.pid)}`;
    cleanups.push(() => dropPostgresStudioRunStoreSchema(url!, schema));
    const store = await createPostgresStudioRunStore(url!, { schema, max: 4 });
    cleanups.push(() => store.close());
    const policies = store.policies;
    await policies.markStopped("bare", TOKEN_STOP);
    await policies.markStopped("bare", USER_STOP);
    expect(await policies.stoppedBy("bare")).toEqual(TOKEN_STOP);
    expect(await policies.get("bare")).toBeUndefined();
    await policies.markInterrupted("bare");
    expect(await policies.get("bare")).toBeUndefined();
    await policies.markSuperseded("bare", "next", AT);
    expect(await policies.get("bare")).toEqual({ runId: "bare", createdAt: AT, cancellationReason: "superseded", supersededBy: "next" });
    expect(await policies.stoppedBy("bare")).toEqual(TOKEN_STOP);
    await policies.set({ runId: "kept", createdAt: AT, onDisconnect: "cancel" });
    await policies.markInterrupted("kept");
    await policies.markStopped("kept", TOKEN_STOP);
    await policies.markStopped("kept", USER_STOP);
    expect(await policies.get("kept")).toEqual({ runId: "kept", createdAt: AT, onDisconnect: "cancel", cancellationReason: "interrupted" });
    expect(await policies.stoppedBy("kept")).toEqual(TOKEN_STOP);
  });

  it("a serve cancel as the deployment token on a run store URL gives the operator \"deployment token\"; a later cancel keeps it", async () => {
    const schema = `omega_stopper_url_${String(process.pid)}`;
    const dir = await mkdtemp(path.join(tmpdir(), "omega-studio-stopper-url-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    cleanups.push(() => dropPostgresStudioRunStoreSchema(url!, schema));
    const external = await openStudioRunStoreUrl(url!, { schema, masks: TEST_MASKS });
    cleanups.push(() => external.close());
    const devStore = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite"), runs: external.runs, runStore: external.store });
    cleanups.push(() => devStore.close());
    const project: StudioProject = {
      name: "stopper-url", root: dir, source: "manifest", secretValues: [],
      entries: [{ id: "echo", kind: "workflow", label: "Echo", source: { module: "./echo.ts", export: "workflow" },
        body: { workflow: echo, agents: [], tools: [], fixture: { workflow: echo, runnerOptions: {} } } }]
    };
    const server = await startStudioServer({ sharedMasks: external.masks!, project, devStore,
      identity: { mode: "serve" as const, deployment: null, authHandlers: true } });
    cleanups.push(() => server.close());
    const started = await fetch(`${server.url}/studio/v1/runs`, withStudioToken(server.token, {
      method: "POST", body: JSON.stringify({ entry: "echo", input: "later", afterSeconds: 3600 }),
      headers: { "x-omega-preset-decision": JSON.stringify([{ id: null, readable: true }]), "content-type": "application/json", prefer: "respond-async" }
    }));
    const run = await started.json() as StudioRunView;
    expect(run.status).toBe("queued");
    const cancel = (actor: string) => fetch(`${server.url}/studio/v1/runs/${run.id}/cancel`,
      withStudioToken(server.token, { method: "POST", headers: { "x-omega-actor": actor } }));
    expect((await cancel("token")).status).toBe(200);
    await cancel("user:dana");
    const record = await recordOf(server, run.id);
    expect(record.control).toMatchObject({ action: "cancel", actor: { kind: "operator", display: "deployment token" } });
    expect(record.statusReason).toBe("stopped_by_operator");
  });
});
