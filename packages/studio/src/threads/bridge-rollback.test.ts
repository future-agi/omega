// LangGraph rollback for a Python LangGraph bridge entry through /studio/v1 (rsi bridge-rollback), as LangGraph
// Platform does it: cancel with action=rollback, and the multitask strategy `rollback` on a busy thread, cancel the run
// AND remove what it wrote. The agent process restores the thread's checkpoints to before the run (omega-bridge/1
// POST threads/{t}/runs/{r}/cancel?action=rollback&wait=true); Studio then deletes the run's record, events and
// thread link and leaves its tombstone. A run that already ended, a run not executing its first attempt (waiting at
// an interrupt, or resumed), and a run whose process does not confirm the rollback are refused with 409, and kept.
// The entry runs in this process against a scripted omega-bridge/1 answer.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StudioClient, type StudioRunView } from "@omega/studio-protocol";
import {
  BridgeClient, BridgeThreadStore, bridgeDataRoot, bridgeEntryKind, bridgeReplayCheckpointId, parseDescription, type BridgeDescribedEntry, type BridgeRunRequest
} from "@omega/studio-adapter-bridge";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const GRAPH = parseDescription({ protocol: "omega-bridge/1", agent: { language: "python", version: "3.12.3" },
  entries: [{ id: "graph", label: "Graph", framework: "langgraph", state: "native" }] }).entries[0]!;
/** The same entry, replay-capable: its runs report a native checkpoint id per root checkpoint they persist. */
const GRAPH_REPLAY = parseDescription({ protocol: "omega-bridge/1", agent: { language: "python", version: "3.12.3" },
  entries: [{ id: "graph", label: "Graph", framework: "langgraph", state: "native", checkpointReplay: "idle-root-sdk-v1" }] }).entries[0]!;

interface Scripted {
  readonly client: BridgeClient;
  readonly calls: string[];
  /** Resolves once the process has received the run with this input. */
  readonly received: (input: string) => Promise<void>;
}

/**
 * omega-bridge/1 as a LangGraph process answers: input "hold" keeps its stream open until a cancel arrives, "pause"
 * stops at an interrupt, anything else ends at once. A scoped rollback cancel answers `scoped` and, when it is
 * accepted, ends the held stream with `cancelled` (the process's checkpoints are restored before that frame).
 */
function scripted(scoped: { status: number; body: unknown } = { status: 202, body: { status: "requested" } }): Scripted {
  const calls: string[] = [];
  const held = new Map<string, () => void>();
  const waiters = new Map<string, () => void>();
  const seen = new Set<string>();
  const client = new BridgeClient({ port: 1, token: "scripted-token" }, async (url, init) => {
    calls.push(url);
    if (url.endsWith("/omega-bridge/v1/runs") && init.method === "POST") {
      const request = JSON.parse(String(init.body)) as BridgeRunRequest;
      const input = String(request.input);
      seen.add(input); waiters.get(input)?.();
      const encoder = new TextEncoder();
      if (input === "pause") {
        return new Response('event: interrupt\ndata: {"value":"approve?"}\n\n', { headers: { "content-type": "text/event-stream" } });
      }
      if (input !== "hold") {
        return new Response(`event: final\ndata: ${JSON.stringify({ output: `done ${input}` })}\n\n`, { headers: { "content-type": "text/event-stream" } });
      }
      let open = true;
      let stream!: ReadableStreamDefaultController<Uint8Array>;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          stream = controller;
          controller.enqueue(encoder.encode('event: update\ndata: {"node":"step","data":{}}\n\n'));
          // Mapped only when the run asked for checkpoint identity (a replay-capable entry on a thread).
          if (request.checkpointIdentity === true) controller.enqueue(encoder.encode('event: checkpoint\ndata: {"checkpointId":"native-ckpt-1","next":["step"]}\n\n'));
        },
        cancel() { open = false; }
      });
      held.set(request.runId, () => { if (open) { open = false; stream.enqueue(encoder.encode("event: cancelled\ndata: {}\n\n")); stream.close(); } });
      init.signal?.addEventListener("abort", () => { if (open) { open = false; stream.error(init.signal!.reason); } }, { once: true });
      return new Response(body, { headers: { "content-type": "text/event-stream" } });
    }
    const scopedCancel = /\/omega-bridge\/v1\/threads\/[^/]+\/runs\/([^/]+)\/cancel\?/.exec(url);
    if (scopedCancel !== null) {
      if (scoped.status === 202) held.get(decodeURIComponent(scopedCancel[1]!))?.();
      return Response.json(scoped.body, { status: scoped.status });
    }
    return Response.json(init.method === "DELETE" ? { status: "forgotten" } : {});
  });
  const received = (input: string) => seen.has(input) ? Promise.resolve() : new Promise<void>(resolve => { waiters.set(input, resolve); });
  return { client, calls, received };
}

async function serve(bridge = scripted(), options: { readonly defaultMultitaskStrategy?: "rollback" } = {}, entry: BridgeDescribedEntry = GRAPH) {
  vi.stubEnv("OMEGA_DEPLOY_NAME", "");
  const root = await mkdtemp(path.join(tmpdir(), "studio-bridge-rollback-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const dataRoot = bridgeDataRoot(root, process.env);
  const value = { omegaBridgeEntry: true as const, entry, client: bridge.client, threads: new BridgeThreadStore(dataRoot, "graph"), hidden: [], lastLine: () => "" };
  const devStore = await StudioDevStore.open({ location: path.join(root, "studio.sqlite") });
  const server = await startStudioServer({ devStore, ...options, project: { root, name: "Bridged", source: "manifest", secretValues: [], entries: [
    { id: "graph", kind: "bridge", label: "Graph", source: { module: "./omega.studio.json#bridge", export: "graph" }, body: bridgeEntryKind.load(value) }
  ] } });
  cleanups.push(async () => { await server.close(); devStore.close(); });
  const client = new StudioClient({ baseUrl: server.url, token: server.token });
  const thread = await client.createThread({ entryId: "graph" });
  const first = await client.runOnThread(thread.id, { input: "one" });
  expect(first.status).toBe("succeeded");
  return { client, devStore, bridge, thread, first };
}

/** Starts a run that holds its stream open, and returns once the process has it. */
async function holding(client: StudioClient, bridge: Scripted, threadId: string): Promise<StudioRunView> {
  const run = await client.runOnThread(threadId, { input: "hold" }, { background: true });
  await bridge.received("hold");
  return run;
}

const rollbackCall = (calls: readonly string[], runId?: string) => calls.find(url => url.includes("action=rollback")
  && (runId === undefined || url.includes(`/runs/${encodeURIComponent(runId)}/cancel`)));

describe("rollback of a native LangGraph bridge run", () => {
  it("BR-STUDIO-CANCEL-ROLLBACK: cancel action=rollback restores the process's thread and deletes the run", async () => {
    const { client, devStore, bridge, thread, first } = await serve();
    const held = await holding(client, bridge, thread.id);
    const cancelled = await client.cancel(held.id, "rollback");
    expect(cancelled.status).toBe("cancelled");
    // The process was asked to roll the run back on its thread, and Studio waited for it.
    expect(rollbackCall(bridge.calls)).toMatch(/\/omega-bridge\/v1\/threads\/[^/]+\/runs\/[^/]+\/cancel\?action=rollback&wait=true$/);
    // The run is gone whole: record, events, thread link; a tombstone stays.
    await expect(client.getRun(held.id)).rejects.toMatchObject({ status: 404 });
    expect(devStore.events.list(held.id)).toEqual([]);
    expect((await client.threadRuns(thread.id)).runs.map(run => run.id)).toEqual([first.id]);
    expect(devStore.policies.tombstoneOf(held.id)).toMatchObject({ runId: held.id, threadId: thread.id });
    // The thread is usable again, and the run before the rolled-back one is kept.
    expect((await client.getRun(first.id)).status).toBe("succeeded");
    expect((await client.runOnThread(thread.id, { input: "two" })).status).toBe("succeeded");
  });

  it("BR-STUDIO-MULTITASK-ROLLBACK: a new run with multitaskStrategy rollback rolls the busy run back, then runs", async () => {
    const { client, bridge, thread, first } = await serve();
    const held = await holding(client, bridge, thread.id);
    const next = await client.runOnThread(thread.id, { input: "two", multitaskStrategy: "rollback" });
    expect(next.status).toBe("succeeded");
    expect(rollbackCall(bridge.calls, held.id)).toBeDefined();
    await expect(client.getRun(held.id)).rejects.toMatchObject({ status: 404 });
    expect((await client.threadRuns(thread.id)).runs.map(run => run.id).sort()).toEqual([first.id, next.id].sort());
  });

  it("BR-STUDIO-ROLLBACK-ENDED: a run that already finished is refused, as LangGraph does, and kept", async () => {
    const { client, bridge, first } = await serve();
    await expect(client.cancel(first.id, "rollback")).rejects.toMatchObject({
      status: 409, code: "run_not_cancellable", details: expect.objectContaining({ status: "succeeded" })
    });
    expect(rollbackCall(bridge.calls)).toBeUndefined();
    expect((await client.getRun(first.id)).status).toBe("succeeded");
  });

  it("BR-STUDIO-ROLLBACK-WAITING: a run waiting at an interrupt is refused and keeps its pending interrupt", async () => {
    const { client, bridge, thread } = await serve();
    const paused = await client.runOnThread(thread.id, { input: "pause" });
    expect(paused.status).toBe("waiting");
    await expect(client.cancel(paused.id, "rollback")).rejects.toMatchObject({
      status: 409, code: "run_not_cancellable", details: expect.objectContaining({ refusal: "bridge_rollback_not_executing" })
    });
    expect(rollbackCall(bridge.calls)).toBeUndefined();
    expect((await client.getRun(paused.id)).status).toBe("waiting");
  });

  it("BR-STUDIO-ROLLBACK-UNCONFIRMED: when the process does not roll back, the run stays cancelled and kept (409 rolledBack false)", async () => {
    const bridge = scripted({ status: 409, body: { error: "rollback_unsupported" } });
    const { client, thread } = await serve(bridge);
    const held = await holding(client, bridge, thread.id);
    await expect(client.cancel(held.id, "rollback")).rejects.toMatchObject({
      status: 409, code: "run_not_cancellable", details: expect.objectContaining({ rolledBack: false, status: "cancelled" })
    });
    expect(rollbackCall(bridge.calls, held.id)).toBeDefined();
    expect((await client.getRun(held.id)).status).toBe("cancelled");
  });

  it("BR-STUDIO-ROLLBACK-UNKNOWN: thread_busy (the run did not settle in the process's 30 s) is rolledBack unknown, never false", async () => {
    // The process set the rollback flag before its wait: it restores the thread once the run stops, after this answer.
    const bridge = scripted({ status: 409, body: { error: "thread_busy" } });
    const { client, thread } = await serve(bridge, {}, GRAPH_REPLAY);
    const held = await holding(client, bridge, thread.id);
    const refusal = await client.cancel(held.id, "rollback").then(() => undefined, (error: unknown) => error);
    expect(refusal).toMatchObject({ status: 409, code: "run_not_cancellable", details: expect.objectContaining({ rolledBack: "unknown", status: "cancelled" }) });
    expect(String((refusal as Error).message)).toMatch(/may still restore/);
    expect(rollbackCall(bridge.calls, held.id)).toBeDefined();
    // The run is kept as cancelled, and its record says the thread MAY have been restored.
    const kept = await client.getRun(held.id);
    expect(kept.status).toBe("cancelled");
    expect(kept.steps.at(-1)?.output).toMatchObject({ error: "The run was cancelled.", rolledBack: "unknown" });
    // Its native checkpoint ids may be gone: no checkpoint of the kept run offers one for a fork or a replay.
    expect(kept.checkpoints.map(checkpoint => bridgeReplayCheckpointId(checkpoint, "graph", thread.id)).filter(id => id !== undefined)).toEqual([]);
  });

  it("BR-STUDIO-DEFAULT-STRATEGY-ROLLBACK: a server whose default multitask strategy is rollback rolls the busy run back", async () => {
    // With no strategy on the request, the server default applies to native LangGraph bridge entries too
    // (threads/run-start.ts): the busy run is rolled back and deleted, where other bridges get reject.
    const bridge = scripted();
    const { client, thread, first } = await serve(bridge, { defaultMultitaskStrategy: "rollback" });
    const held = await holding(client, bridge, thread.id);
    const next = await client.runOnThread(thread.id, { input: "two" });
    expect(next.status).toBe("succeeded");
    expect(rollbackCall(bridge.calls, held.id)).toBeDefined();
    await expect(client.getRun(held.id)).rejects.toMatchObject({ status: 404 });
    expect((await client.threadRuns(thread.id)).runs.map(run => run.id).sort()).toEqual([first.id, next.id].sort());
  });
});
