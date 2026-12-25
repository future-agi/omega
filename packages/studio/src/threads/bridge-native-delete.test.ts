// Deterministic transport, real Studio HTTP/SQLite and serve TTL; no providers.
import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { StudioWorkerHost } from "../worker/host.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { AgentWorkflow } from "@omega/core";
import { StudioClient } from "@omega/studio-protocol";
import { BridgeClient, BridgeThreadStore, bridgeDataRoot, bridgeEntryKind, threadFileOf } from "@omega/studio-adapter-bridge";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
// Under omega serve every run start carries the front's preset decision (presets/decision.ts); these runs use no preset.
const PRESET_DECISION = { "x-omega-preset-decision": JSON.stringify([{ id: null, readable: true }]) };
const decidedFetch: typeof fetch = (url, init) => fetch(url, { ...init, headers: { ...Object.fromEntries(new Headers(init?.headers)), ...PRESET_DECISION } });

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); vi.unstubAllEnvs(); });

// How the fake bridge pauses a run: an interrupt question (`true`), or a compiled breakpoint frame, the shape the shipped
// adapter emits for a static pause. Studio refuses Continue at a question (it would send the run's input as the answer)
// and still continues a breakpoint, so the `continue` variants pause at a breakpoint and run a real continuation.
type Pause = boolean | "breakpoint";
const BREAKPOINT = { breakpoint: "before", node: "review" } as const;
/** A resume carries the answer to the question it waits at; Continue carries none, it goes on at a breakpoint. */
const answerFor = (action: "resume" | "continue") => (action === "resume" ? { command: { resume: "yes" } } : {});
const pauseFor = (action: "resume" | "continue"): Pause => (action === "continue" ? "breakpoint" : true);

async function setup() {
  vi.stubEnv("OMEGA_DEPLOY_NAME", "");
  const root = await mkdtemp(path.join(tmpdir(), "bridge-native-delete-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const dataRoot = bridgeDataRoot(root, process.env), threads = new BridgeThreadStore(dataRoot, "native");
  const calls: { url: string; authorization: string | null; body: unknown }[] = [];
  let busy = false, drop = false, interrupt: Pause = false, nativeState = false, nativeRuns = 0, nativeAborts = 0, barrier: Promise<void> | undefined;
  let nextRun: { firstEvent: Promise<void>; finish: Promise<void> } | undefined;
  let afterNativeCommit: (() => void) | undefined;
  const client = new BridgeClient({ port: 1, token: "local-fixture" }, async (url, init) => {
    if (url.endsWith("/cancel")) return Response.json({ status: "cancelled" });
    if (init.method === "DELETE") {
      calls.push({ url, authorization: new Headers(init.headers).get("authorization"), body: init.body === undefined ? undefined : JSON.parse(String(init.body)) });
      if (!busy) { nativeState = false; afterNativeCommit?.(); } // Native commit precedes its acknowledgement.
      await barrier;
      if (drop) throw new Error("native state deleted, acknowledgement lost");
      return Response.json(busy ? { error: "thread_busy" } : { status: "forgotten" }, { status: busy ? 409 : 200 });
    }
    nativeRuns++; nativeState = true;
    const gated = nextRun;
    nextRun = undefined;
    if (gated !== undefined) {
      let closed = false, detach = () => {};
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          const abort = () => {
            if (closed) return;
            closed = true; nativeAborts++; detach(); controller.error(init.signal!.reason);
          };
          detach = () => init.signal?.removeEventListener("abort", abort);
          init.signal?.addEventListener("abort", abort, { once: true });
          if (init.signal?.aborted) { abort(); return; }
          void gated.firstEvent.then(async () => {
            if (closed) return;
            controller.enqueue(new TextEncoder().encode('event: message\ndata: {"text":"working"}\n\n'));
            await gated.finish;
            if (closed) return;
            closed = true; detach();
            controller.enqueue(new TextEncoder().encode('event: final\ndata: {"output":"ok"}\n\n'));
            controller.close();
          });
        },
        cancel() { closed = true; detach(); }
      });
      return new Response(body, { headers: { "content-type": "text/event-stream" } });
    }
    if (interrupt === "breakpoint") return new Response(`event: interrupt\ndata: ${JSON.stringify({ value: BREAKPOINT })}\n\n`, { headers: { "content-type": "text/event-stream" } });
    if (interrupt) return new Response('event: interrupt\ndata: {"value":"approve"}\n\n', { headers: { "content-type": "text/event-stream" } });
    return new Response('event: final\ndata: {"output":"ok"}\n\n', { headers: { "content-type": "text/event-stream" } });
  });
  const workflow: AgentWorkflow = { id: "plain", name: "Plain", entryNodeIds: ["input"], outputNodeId: "output",
    nodes: [{ id: "input", kind: "input" }, { id: "output", kind: "output" }], edges: [{ id: "edge", source: "input", target: "output" }] };
  const devStore = await StudioDevStore.open({ location: path.join(root, "studio.sqlite") });
  cleanups.push(() => devStore.close());
  const server = await startStudioServer({ devStore, identity: { mode: "serve", deployment: null, authHandlers: false },
    project: { name: "Cleanup", root, source: "manifest", secretValues: [], entries: [
      { id: "native", kind: "bridge", label: "Native", source: { module: "./fixture", export: "native" }, body: bridgeEntryKind.load({
        omegaBridgeEntry: true, entry: { id: "native", label: "Native", state: "native", framework: "langgraph", streams: [], interrupts: false, requiredEnv: [] },
        client, threads, hidden: [], lastLine: () => ""
      }) },
      { id: "plain", kind: "workflow", label: "Plain", source: { module: "./fixture", export: "plain" },
        body: { workflow, agents: [], tools: [], fixture: { workflow } } }
    ] } });
  cleanups.push(() => server.close());
  const api = new StudioClient({ baseUrl: server.url, token: server.token, fetch: decidedFetch });
  return { api, calls, threads, devStore, dataRoot, server, setBusy: (value: boolean) => { busy = value; },
    setDrop: (value: boolean) => { drop = value; }, setInterrupt: (value: Pause = true) => { interrupt = value; }, nativeRuns: () => nativeRuns, nativeState: () => nativeState,
    nativeAborts: () => nativeAborts, holdNextRun: (firstEvent: Promise<void>, finish: Promise<void>) => { nextRun = { firstEvent, finish }; },
    hold: (value: Promise<void>) => { barrier = value; }, afterNativeCommit: (hook: () => void) => { afterNativeCommit = hook; } };
}

it("R30-DELETE calls authenticated native cleanup before publishing Studio deletion", async () => {
  const s = await setup(), thread = await s.api.createThread({ entryId: "native" });
  await s.api.runOnThread(thread.id, { input: "one" });
  let release!: () => void;
  s.hold(new Promise<void>(resolve => { release = resolve; }));
  const deleting = s.api.deleteThread(thread.id);
  try {
    await expect.poll(() => s.calls.length).toBe(1);
    expect(s.devStore.threads.get(thread.id)).toBeDefined();
    expect(JSON.parse(readFileSync(threadFileOf(s.dataRoot, "native", thread.id), "utf8")).revision).toBe(1);
    expect(() => new BridgeThreadStore(s.dataRoot, "native").assertActive(thread.id)).toThrow(/delet/);
    expect(s.calls[0]).toEqual({ url: `http://127.0.0.1:1/omega-bridge/v1/threads/${thread.id}`, authorization: "Bearer local-fixture", body: { entryId: "native" } });
    let patched = false;
    const patch = s.api.updateThread(thread.id, { name: "new activity" }).then(() => 200, error => error.status).finally(() => { patched = true; });
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(patched, "PATCH must not refresh activity during native cleanup").toBe(false);
    release();
    expect(await patch).toBe(404);
  } finally { release(); await deleting; }
  expect(s.devStore.threads.get(thread.id)).toBeUndefined();
  expect(existsSync(`${threadFileOf(s.dataRoot, "native", thread.id)}.deleted`)).toBe(true);
  expect(() => s.threads.write(thread.id, 0, { state: "native", previous: null, history: [] })).toThrow(/deleted/);
});

it("a bridge thread updated while its native thread is being forgotten is not reported as changed after forgetting", async () => {
  const s = await setup(), thread = await s.api.createThread({ entryId: "native" });
  await s.api.runOnThread(thread.id, { input: "one" });
  const cutoff = new Date(Date.parse(s.devStore.threads.get(thread.id)!.updatedAt) + 60_000).toISOString();
  let release!: () => void;
  s.hold(new Promise<void>(resolve => { release = resolve; }));
  const pruning = decidedFetch(`${s.server.url}/studio/v1/threads/prune`, { method: "POST",
    headers: { authorization: `Bearer ${s.server.token}`, "content-type": "application/json" },
    body: JSON.stringify({ threadIds: [thread.id], updatedBefore: cutoff }) });
  try {
    await expect.poll(() => s.calls.length).toBe(1);
    // A writer outside thread admission (the guard covers PATCH and run start) refreshes activity past the cutoff.
    s.devStore.threads.update(thread.id, { name: "late activity" }, new Date(Date.parse(cutoff) + 60_000).toISOString());
  } finally { release(); }
  const result = await (await pruning).json();
  // The native thread is already forgotten, so this is the bridge cleanup failure path, never "changed, kept".
  expect(result).toEqual({ deleted: [], skipped: [{ threadId: thread.id, code: "thread_busy" }], prunedCount: 0 });
  expect(s.devStore.threads.get(thread.id)).toBeDefined();
});

it("retrying the same prune after a post-forget busy finishes the delete", async () => {
  const s = await setup(), thread = await s.api.createThread({ entryId: "native" });
  await s.api.runOnThread(thread.id, { input: "one" });
  const cutoff = new Date(Date.parse(s.devStore.threads.get(thread.id)!.updatedAt) + 60_000).toISOString();
  const prune = async () => (await decidedFetch(`${s.server.url}/studio/v1/threads/prune`, { method: "POST",
    headers: { authorization: `Bearer ${s.server.token}`, "content-type": "application/json" },
    body: JSON.stringify({ threadIds: [thread.id], updatedBefore: cutoff }) })).json();
  let release!: () => void;
  s.hold(new Promise<void>(resolve => { release = resolve; }));
  const pruning = prune();
  try {
    await expect.poll(() => s.calls.length).toBe(1);
    // The activity bump has no admitted-writer path here (admission refuses a deleting thread), so it goes through the dev store as in the test above.
    s.devStore.threads.update(thread.id, { name: "late activity" }, new Date(Date.parse(cutoff) + 60_000).toISOString());
  } finally { release(); }
  expect(await pruning).toEqual({ deleted: [], skipped: [{ threadId: thread.id, code: "thread_busy" }], prunedCount: 0 });
  // The native thread is forgotten and the deletion fence stays: the same cutoff must now finish the delete, not report thread_changed.
  const retry = await prune();
  expect(retry).toMatchObject({ skipped: [], prunedCount: 1 });
  expect(s.devStore.threads.get(thread.id)).toBeUndefined();
});

it("R30-BUSY refuses without deleting Studio records or the mirror and permits retry", async () => {
  const s = await setup(), thread = await s.api.createThread({ entryId: "native" });
  await s.api.runOnThread(thread.id, { input: "one" });
  s.setBusy(true);
  const before = s.threads.read(thread.id);
  await expect(s.api.deleteThread(thread.id)).rejects.toMatchObject({ status: 409, code: "thread_busy" });
  expect(s.threads.read(thread.id)).toEqual(before);
  expect(s.threads.forgotten()).toEqual([]);
  expect(s.devStore.threads.runsOf(thread.id)).toHaveLength(1);
  s.setBusy(false);
  await s.api.deleteThread(thread.id);
  expect(s.calls).toHaveLength(2);
});

it("eraseTranscript on a non-Omega-Agents (incl. a LangGraph bridge) thread is refused with 400 BEFORE anything is forgotten or deleted", async () => {
  const s = await setup(), thread = await s.api.createThread({ entryId: "native" });
  await s.api.runOnThread(thread.id, { input: "one" });
  const before = s.threads.read(thread.id);
  const response = await decidedFetch(`${s.server.url}/studio/v1/threads/${thread.id}?eraseTranscript=true`, {
    method: "DELETE", headers: { authorization: `Bearer ${s.server.token}` }
  });
  expect(response.status).toBe(400);
  expect(s.calls, "no native forget call before the refusal").toHaveLength(0);
  expect(existsSync(`${threadFileOf(s.dataRoot, "native", thread.id)}.deleted`)).toBe(false);
  expect(() => new BridgeThreadStore(s.dataRoot, "native").assertActive(thread.id)).not.toThrow();
  expect(s.threads.read(thread.id)).toEqual(before);
  expect(s.devStore.threads.get(thread.id)).toBeDefined();
});

// R30-TTL (serve TTL sweeper) lives in packages/agent-server/src/serve/thread-ttl-bridge.test.ts: Studio must not import agent-server source.

it("R30-WORKER dispatches native deletion over real IPC and refuses stale generation apps", async () => {
  vi.stubEnv("OMEGA_DEPLOY_NAME", "");
  const root = realpathSync(await mkdtemp(path.join(tmpdir(), "bridge-delete-worker-")));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  copyFileSync(fileURLToPath(new URL("../../../studio-adapter-bridge/test/fake-bridge.mjs", import.meta.url)), path.join(root, "agent.mjs"));
  writeFileSync(path.join(root, "omega.studio.json"), JSON.stringify({ entries: [], bridge: {
    command: [process.execPath, "agent.mjs", "--entries", JSON.stringify([{ id: "native", label: "Native", state: "native", streams: ["message"] }])]
  } }));
  const host = await StudioWorkerHost.start({ target: { kind: "project", path: root }, root, startupMode: "serve",
    workerEntry: fileURLToPath(new URL("../../dist/worker/worker-main.js", import.meta.url)), typescript: { loader: "none", execArgv: [] },
    env: { PATH: path.dirname(process.execPath), HOME: root, TMPDIR: root, LANG: "C", LC_ALL: "C" } });
  cleanups.push(() => host.close());
  expect(host.project.entries[0]?.loadError).toBeUndefined();
  const app = host.project.entries[0]!.body!.fixture!.app as unknown as { forgetBridgeThread?: (id: string) => Promise<boolean | "ambiguous"> };
  const devStore = await StudioDevStore.open({ location: path.join(root, "studio.sqlite") });
  cleanups.push(() => devStore.close());
  const server = await startStudioServer({ dev: host, devStore });
  cleanups.push(() => server.close());
  const api = new StudioClient({ baseUrl: server.url, token: server.token, fetch: decidedFetch });
  const thread = await api.createThread({ entryId: "native" });
  expect((await api.runOnThread(thread.id, { input: "one" })).status).toBe("succeeded");
  await api.deleteThread(thread.id);
  const log = path.join(bridgeDataRoot(root, {}), "process", "forgotten.json");
  expect(existsSync(log), "the running worker must receive DELETE, not wait for restart").toBe(true);
  expect(readFileSync(log, "utf8").trim()).toBe(JSON.stringify(thread.id));
  const ipc = host["current"]!.ipc, call = ipc.call.bind(ipc);
  let release!: () => void, committed!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const nativeCommitted = new Promise<void>(resolve => { committed = resolve; });
  const spy = vi.spyOn(ipc, "call").mockImplementation(async (method, request) => {
    const result = await call(method, request);
    if (method === "forgetBridgeThread") { committed(); await held; }
    return result;
  });
  const inFlight = app.forgetBridgeThread!("generation-changed-after-commit");
  try { await nativeCommitted; await host.reload(["agent.mjs"]); }
  finally { release(); spy.mockRestore(); }
  expect(await inFlight).toBe("ambiguous");
  const before = readFileSync(log, "utf8");
  expect(await app.forgetBridgeThread!("never-dispatched")).toBe(false);
  expect(readFileSync(log, "utf8")).toBe(before);
}, 90_000);

it.each(["resume", "continue"] as const)("R30-AMBIGUOUS fences retained records before retry, including %s of the run", async (action) => {
  const s = await setup(), thread = await s.api.createThread({ entryId: "native" });
  s.setInterrupt(pauseFor(action));
  const run = await s.api.runOnThread(thread.id, { input: "one" });
  s.setDrop(true);
  await expect(s.api.deleteThread(thread.id)).rejects.toMatchObject({ status: 409 });
  expect(s.devStore.threads.get(thread.id)).toBeDefined();
  expect(s.nativeState()).toBe(false);
  expect(s.threads.forgotten()).toEqual([thread.id]);
  s.threads.forgot(thread.id); // Restart acknowledgement must not remove quarantine.
  await expect(s.api.runOnThread(thread.id, { input: "two" })).rejects.toMatchObject({ status: 409, code: "thread_busy" });
  if (action === "continue") s.devStore.sqlite.prepare("UPDATE studio_runs SET status = 'interrupted' WHERE id = ?").run(run.id);
  const coreBefore = await s.devStore.runs.get(run.id), indexBefore = s.devStore.index.get(run.id);
  const response = await decidedFetch(`${s.server.url}/studio/v1/runs/${run.id}/${action}`, { method: "POST", headers: {
    authorization: `Bearer ${s.server.token}`, "content-type": "application/json"
  }, body: JSON.stringify({ checkpointId: indexBefore!.lastCheckpointId }) });
  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({ error: { code: "thread_busy" } });
  expect(await s.devStore.runs.get(run.id), "quarantine must refuse before taking a core claim").toEqual(coreBefore);
  expect(s.devStore.index.get(run.id), "quarantine must not claim or change the index").toEqual(indexBefore);
  expect(s.nativeRuns()).toBe(1);
  s.setDrop(false);
  await s.api.deleteThread(thread.id);
  expect(s.devStore.threads.get(thread.id)).toBeUndefined();
});

it("R30-CONTINUE-WAITING refuses Continue on an interrupted run that waits on an interrupt question, dispatching nothing", async () => {
  const s = await setup(), thread = await s.api.createThread({ entryId: "native" });
  s.setInterrupt();
  const run = await s.api.runOnThread(thread.id, { input: "one" });
  s.devStore.sqlite.prepare("UPDATE studio_runs SET status = 'interrupted' WHERE id = ?").run(run.id);
  const coreBefore = await s.devStore.runs.get(run.id), indexBefore = s.devStore.index.get(run.id);
  const response = await decidedFetch(`${s.server.url}/studio/v1/runs/${run.id}/continue`, { method: "POST", headers: {
    authorization: `Bearer ${s.server.token}`, "content-type": "application/json", prefer: "respond-async"
  }, body: JSON.stringify({ checkpointId: indexBefore!.lastCheckpointId }) });
  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({ error: { code: "invalid_run", details: { refusal: "interrupt_pending" } } });
  expect(s.nativeRuns(), "Continue must not dispatch the run's input as the answer").toBe(1);
  expect(await s.devStore.runs.get(run.id)).toEqual(coreBefore);
  expect(s.devStore.index.get(run.id)).toEqual(indexBefore);
  expect(s.devStore.threads.runsOf(thread.id)).toEqual([run.id]);
  expect(s.calls).toEqual([]);
});

it.each(["resume", "continue"] as const)("R30-ADMISSION %s waits for cleanup then refuses deleted records", async (action) => {
  const s = await setup(), thread = await s.api.createThread({ entryId: "native" });
  s.setInterrupt(pauseFor(action));
  const run = await s.api.runOnThread(thread.id, { input: "one" });
  if (action === "continue") s.devStore.sqlite.prepare("UPDATE studio_runs SET status = 'interrupted' WHERE id = ?").run(run.id);
  let release!: () => void;
  s.hold(new Promise<void>(resolve => { release = resolve; }));
  const deleting = s.api.deleteThread(thread.id);
  try {
    await expect.poll(() => s.calls.length).toBe(1);
    let settled = false;
    const response = decidedFetch(`${s.server.url}/studio/v1/runs/${run.id}/${action}`, { method: "POST", headers: {
      authorization: `Bearer ${s.server.token}`, "content-type": "application/json", prefer: "respond-async"
    }, body: JSON.stringify({ checkpointId: s.devStore.index.get(run.id)!.lastCheckpointId, ...answerFor(action) }) }).finally(() => { settled = true; });
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(settled).toBe(false);
    release();
    const refused = await response;
    expect(refused.status).toBeGreaterThanOrEqual(400);
    // Continue at a breakpoint is a continuation Studio admits: it is refused because the thread is gone.
    if (action === "continue") expect(await refused.json()).toMatchObject({ error: { code: "thread_not_found" } });
  } finally { release(); await deleting; }
  expect(s.nativeRuns()).toBe(1);
  expect(s.devStore.index.get(run.id)).toBeUndefined();
});

it.each(["resume", "continue"] as const)("R30-ACTION-SETTLEMENT async %s refuses deletion through its final save", async (action) => {
  const s = await setup(), thread = await s.api.createThread({ entryId: "native" });
  s.setInterrupt(pauseFor(action));
  const run = await s.api.runOnThread(thread.id, { input: "one" });
  if (action === "continue") s.devStore.sqlite.prepare("UPDATE studio_runs SET status = 'interrupted' WHERE id = ?").run(run.id);
  let releaseSave!: () => void, saves = 0;
  const held = new Promise<void>(resolve => { releaseSave = resolve; });
  const saveIf = s.devStore.runs.saveIf!.bind(s.devStore.runs);
  const save = vi.spyOn(s.devStore.runs, "saveIf").mockImplementation(async (id, build) => {
    // The first write claims the waiting record; the second persists the continuation's result.
    if (++saves === 2) await held;
    return saveIf(id, build);
  });
  let deleting: Promise<unknown> | undefined;
  try {
    const response = await decidedFetch(`${s.server.url}/studio/v1/runs/${run.id}/${action}`, { method: "POST", headers: {
      authorization: `Bearer ${s.server.token}`, "content-type": "application/json", prefer: "respond-async"
    }, body: JSON.stringify({ checkpointId: run.lastCheckpointId, ...answerFor(action) }) });
    expect(response.status).toBe(202);
    await response.json();
    await expect.poll(() => saves).toBe(2);
    expect(s.nativeRuns()).toBe(2);
    // Inject an at-rest index projection to isolate registry-active protection from status-only guards.
    // The execution has emitted its waiting checkpoint but still owes its final durable save.
    s.devStore.sqlite.prepare("UPDATE studio_runs SET status = 'waiting' WHERE id = ?").run(run.id);
    const coreBefore = await s.devStore.runs.get(run.id), mirrorBefore = s.threads.read(thread.id);
    let settled = false;
    deleting = s.api.deleteThread(thread.id).then(() => ({ status: 200 }), error => ({ status: error.status, code: error.code }))
      .finally(() => { settled = true; });
    await expect.poll(() => settled).toBe(true);
    expect(await deleting).toEqual({ status: 409, code: "thread_busy" });
    expect(s.calls, "native cleanup must not dispatch while the final save is held").toEqual([]);
    expect(s.devStore.threads.get(thread.id)).toBeDefined();
    expect(s.devStore.threads.runsOf(thread.id)).toEqual([run.id]);
    expect(await s.devStore.runs.get(run.id)).toEqual(coreBefore);
    expect(s.threads.read(thread.id)).toEqual(mirrorBefore);
    expect(s.nativeState()).toBe(true);
    releaseSave();
    expect((await s.api.join(run.id)).status).toBe("waiting");
    await s.api.deleteThread(thread.id);
    expect(s.calls).toHaveLength(1);
    expect(s.devStore.threads.get(thread.id)).toBeUndefined();
    expect(await s.devStore.runs.get(run.id)).toBeUndefined();
  } finally { releaseSave(); await deleting; await s.api.join(run.id).catch(() => undefined); save.mockRestore(); }
});

for (const action of ["resume", "continue"] as const) {
  it.each(["reject", "enqueue", "interrupt"] as const)(`R30-ACTION-MULTITASK ${action} lets %s act after publication, before completion`, async (strategy) => {
    const s = await setup(), thread = await s.api.createThread({ entryId: "native" });
    s.setInterrupt(pauseFor(action));
    const run = await s.api.runOnThread(thread.id, { input: "one" });
    if (action === "continue") s.devStore.sqlite.prepare("UPDATE studio_runs SET status = 'interrupted' WHERE id = ?").run(run.id);
    s.setInterrupt(false);
    let publish!: () => void, finish!: () => void;
    s.holdNextRun(new Promise<void>(resolve => { publish = resolve; }), new Promise<void>(resolve => { finish = resolve; }));
    let actionSettled = false, nextSettled = false;
    let nextRun: Awaited<ReturnType<typeof s.api.runOnThread>> | undefined, nextError: unknown;
    let next: Promise<void> | undefined;
    const continuing = decidedFetch(`${s.server.url}/studio/v1/runs/${run.id}/${action}`, { method: "POST", headers: {
      authorization: `Bearer ${s.server.token}`, "content-type": "application/json", prefer: "respond-async"
    }, body: JSON.stringify({ checkpointId: run.lastCheckpointId, ...answerFor(action) }) }).finally(() => { actionSettled = true; });
    try {
      await expect.poll(() => s.nativeRuns()).toBe(2);
      next = s.api.runOnThread(thread.id, { input: "two", multitaskStrategy: strategy }, { background: true })
        .then(value => { nextRun = value; }, error => { nextError = error; }).finally(() => { nextSettled = true; });
      // Child dispatch alone is not publication: keep admission until Studio exposes the active run.
      await new Promise(resolve => setTimeout(resolve, 30));
      expect(actionSettled).toBe(false);
      expect(nextSettled).toBe(false);
      expect(s.nativeRuns()).toBe(2);
      publish();
      const response = await continuing;
      expect(response.status).toBe(202);
      await response.json();
      // Never open the finish gate to make these assertions pass: the policy must act on running work.
      await expect.poll(() => nextSettled).toBe(true);
      await next;
      if (strategy === "reject") {
        expect(nextError).toMatchObject({ status: 409, code: "thread_busy", details: { runIds: [run.id], multitaskStrategy: "reject" } });
        expect(nextRun).toBeUndefined();
        expect(s.devStore.threads.runsOf(thread.id)).toEqual([run.id]);
      } else {
        expect(nextError).toBeUndefined();
        expect(nextRun).toBeDefined();
        expect(nextRun!.id).not.toBe(run.id);
        if (strategy === "enqueue") expect(nextRun!.status).toBe("queued");
        else {
          expect((await s.api.getRun(run.id)).status).toBe("cancelled");
          expect(s.nativeAborts(), "interrupt must abort the held continuation, not wait for it to finish").toBe(1);
          expect((await s.api.join(nextRun!.id)).status).toBe("succeeded");
          expect(s.nativeRuns()).toBe(3);
        }
      }
      if (strategy !== "interrupt") {
        expect((await s.api.getRun(run.id)).status).toBe("running");
        expect(s.nativeAborts()).toBe(0);
        expect(s.nativeRuns(), "reject/enqueue must not dispatch a second native execution yet").toBe(2);
        finish();
        expect((await s.api.join(run.id)).status).toBe("succeeded");
        if (nextRun !== undefined) {
          expect((await s.api.join(nextRun.id)).status).toBe("succeeded");
          expect(s.nativeRuns()).toBe(3);
        }
      }
      expect(s.calls).toEqual([]);
    } finally {
      publish(); finish();
      await continuing;
      await next;
      await s.api.join(run.id);
      if (nextRun !== undefined) await s.api.join(nextRun.id);
    }
  });
}

it("R30-INTENT persists quarantine before native commit and survives fence publication failure", async () => {
  const s = await setup(), thread = await s.api.createThread({ entryId: "native" });
  await s.api.runOnThread(thread.id, { input: "one" });
  const file = threadFileOf(s.dataRoot, "native", thread.id), intent = `${file}.pending-delete.json`;
  s.afterNativeCommit(() => {
    expect(JSON.parse(readFileSync(intent, "utf8"))).toEqual({ threadId: thread.id });
    writeFileSync(`${file}.deleted`, "injected permanent-fence publication failure");
  });
  await expect(s.api.deleteThread(thread.id)).rejects.toMatchObject({ status: 500 });
  expect(s.nativeState()).toBe(false);
  expect(s.devStore.threads.get(thread.id)).toBeDefined();
  expect(existsSync(file)).toBe(true);
  const reopened = new BridgeThreadStore(s.dataRoot, "native");
  expect(reopened.forgotten()).toEqual([thread.id]);
  expect(() => reopened.assertActive(thread.id)).toThrow(/delet/);
  await expect(s.api.runOnThread(thread.id, { input: "two" })).rejects.toMatchObject({ status: 409, code: "thread_busy" });
  renameSync(`${file}.deleted`, `${file}.injected-failure`);
  reopened.forgot(thread.id); // A restart reconciliation may acknowledge native cleanup, not the Studio deletion.
  expect(existsSync(intent)).toBe(true);
  expect(reopened.forgotten()).toEqual([thread.id]);
  s.setBusy(true);
  await expect(s.api.deleteThread(thread.id)).rejects.toMatchObject({ status: 409, code: "thread_busy" });
  expect(existsSync(intent), "a later busy refusal cannot undo an earlier ambiguous deletion").toBe(true);
  s.setBusy(false);
  s.afterNativeCommit(() => undefined);
  await s.api.deleteThread(thread.id);
  expect(existsSync(intent)).toBe(false);
  expect(s.devStore.threads.get(thread.id)).toBeUndefined();
});

it("R30-INTENT-WRITE-FAILURE never dispatches cleanup without a persisted intent", async () => {
  const s = await setup(), thread = await s.api.createThread({ entryId: "native" });
  await s.api.runOnThread(thread.id, { input: "one" });
  mkdirSync(`${threadFileOf(s.dataRoot, "native", thread.id)}.pending-delete.json`);
  await expect(s.api.deleteThread(thread.id)).rejects.toMatchObject({ status: 500 });
  expect(s.calls).toEqual([]);
  expect(s.nativeState()).toBe(true);
  expect(s.devStore.threads.get(thread.id)).toBeDefined();
});

it("R30-STUDIO-DELETE-FAILURE keeps the intent until Studio deletion succeeds", async () => {
  const s = await setup(), thread = await s.api.createThread({ entryId: "native" });
  await s.api.runOnThread(thread.id, { input: "one" });
  const intent = `${threadFileOf(s.dataRoot, "native", thread.id)}.pending-delete.json`;
  const failure = vi.spyOn(s.devStore.threads, "delete").mockImplementationOnce(() => { throw new Error("injected Studio delete failure"); });
  try { await expect(s.api.deleteThread(thread.id)).rejects.toMatchObject({ status: 500 }); }
  finally { failure.mockRestore(); }
  expect(existsSync(intent)).toBe(true);
  expect(s.devStore.threads.get(thread.id)).toBeDefined();
  s.threads.forgot(thread.id);
  expect(existsSync(intent)).toBe(true);
  await s.api.deleteThread(thread.id);
  expect(existsSync(intent)).toBe(false);
});

it("R30-OMEGA manual deletion leaves the bridge route untouched", async () => {
  const s = await setup(), thread = await s.api.createThread({ entryId: "plain" });
  await s.api.deleteThread(thread.id);
  expect(s.calls).toEqual([]);
  expect(s.devStore.threads.get(thread.id)).toBeUndefined();
});
