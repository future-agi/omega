// Native bridge thread seeding (gwcv2 G14 seam) and update_state on an EMPTY bridge thread, over a scripted
// omega-bridge/1 transport with real Studio routes + SQLite; NOT real LangGraph execution proof (that is
// sdks/python/omega_bridge/test_langgraph_thread_seed.py and test_langgraph_state_edit.py fresh-thread rows).
// Wire replies follow bootstrap.py Handler.seed / Handler.execute and adapters/langgraph.py seed_thread / _edit_state.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BridgeClient, BridgeThreadStore, bridgeDataRoot, bridgeEntryKind, type BridgeDescribedEntry, type BridgeRunRequest } from "@omega/studio-adapter-bridge";
import { StudioClient, StudioProtocolError, type StudioThreadStateUpdate, type StudioThreadStateUpdateResult } from "@omega/studio-protocol";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import type { StudioServerState } from "../routes/route.js";
import { admitOnThread } from "../threads/thread-admission.js";
import { remoteProject } from "../worker/remote-project.js";
import type { StudioRemoteExecute } from "../worker/attempts.js";
import * as seam from "./bridge-thread-state.js";

type SeedUpdate = { values?: Record<string, unknown>; asNode: string; command?: Record<string, unknown> };
type Superstep = { updates: SeedUpdate[] };
type SeedBridgeThread = (state: StudioServerState, threadId: string, supersteps: Superstep[]) => Promise<void>;
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.unstubAllEnvs();
});
const ENTRY: BridgeDescribedEntry & { stateEdit: "native-update-only-v1" } = {
  id: "graph", label: "Graph", framework: "langgraph", state: "native", streams: ["update"], interrupts: true,
  requiredEnv: [], checkpointReplay: "idle-root-sdk-v1", stateEdit: "native-update-only-v1"
};
const SUPERSTEPS: Superstep[] = [
  { updates: [{ values: { total: 5 }, asNode: "first" }] },
  { updates: [{ values: { note: "seeded" }, asNode: "middle" }, { command: { goto: "last" }, asNode: "first" }] }
];
const frame = (kind: string, data: unknown) => `event: ${kind}\ndata: ${JSON.stringify(data)}\n\n`;
const sse = (body: string) => new Response(body, { headers: { "content-type": "text/event-stream" } });

function seedOf(id: string): SeedBridgeThread {
  const operation = (seam as Record<string, unknown>).seedBridgeThread;
  expect(operation, `${id}: bridge-thread-state.ts must export seedBridgeThread`).toBeTypeOf("function");
  return operation as SeedBridgeThread;
}

async function serve(options: { seedReply?: () => Response; forgetReply?: () => Response; stateEdit?: boolean; remote?: boolean } = {}) {
  vi.stubEnv("OMEGA_DEPLOY_NAME", "");
  const root = await mkdtemp(path.join(tmpdir(), "studio-bridge-seed-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const seeds: Array<{ route: string; body: unknown }> = [];
  const forgets: string[] = [];
  const runs: BridgeRunRequest[] = [];
  const nativeHistory: Array<{ checkpoint_id: string; parent_checkpoint_id: string | null; checkpoint_ns: string; next: string[]; values: unknown }> = [];
  const bridge = new BridgeClient({ port: 1, token: "scripted-token" }, async (url, init) => {
    const route = new URL(url).pathname;
    if (init.method === "DELETE") {
      forgets.push(route);
      return options.forgetReply?.() ?? Response.json({ status: "forgotten" });
    }
    if (route.endsWith("/seed")) {
      seeds.push({ route, body: JSON.parse(String(init.body)) as unknown });
      if (options.seedReply === undefined) nativeHistory.unshift({ checkpoint_id: "sdk-2", parent_checkpoint_id: "sdk-1", checkpoint_ns: "", next: ["last"], values: { total: 5 } });
      return options.seedReply?.() ?? Response.json({ status: "seeded", entryId: "graph",
        threadId: decodeURIComponent(route.split("/").at(-2)!), checkpointId: "sdk-2", next: ["last"], values: { total: 5, note: "seeded" } });
    }
    if (route.endsWith("/history")) {
      const request = JSON.parse(String(init.body)) as { entryId: string };
      return Response.json({ entryId: request.entryId, threadId: decodeURIComponent(route.split("/").at(-2)!), checkpoints: nativeHistory.slice(0, 1) });
    }
    const request = JSON.parse(String(init.body)) as BridgeRunRequest;
    runs.push(request);
    const fields = request.resume !== null && typeof request.resume === "object" && !Array.isArray(request.resume)
      ? request.resume.__omega_command__ as Record<string, unknown> : undefined;
    if (fields !== undefined) {
      if (fields.as_node === "missing") return sse(frame("error", { message: "Invalid LangGraph state update, node or checkpoint", code: "invalid_state_update" }));
      // adapters/langgraph.py _edit_state on an empty thread: identity, then the native values.
      const id = nativeHistory.length === 0 ? "sdk-fresh" : `sdk-edit-${String(nativeHistory.length)}`;
      const values = { ...(fields.update as Record<string, unknown>), steps: [] };
      nativeHistory.unshift({ checkpoint_id: id, parent_checkpoint_id: nativeHistory[0]?.checkpoint_id ?? null, checkpoint_ns: "", next: ["middle"], values });
      return sse(frame("checkpoint", { checkpointId: id, next: ["middle"] }) + frame("final", { output: values }));
    }
    return sse(frame("checkpoint", { checkpointId: "sdk-run", next: [] }) + frame("final", { output: { total: 113 } }));
  });
  const { stateEdit: _edit, ...replayOnly } = ENTRY;
  const entry = options.stateEdit === false ? replayOnly : ENTRY;
  const threads = new BridgeThreadStore(bridgeDataRoot(root, process.env), entry.id);
  const body = bridgeEntryKind.load({ omegaBridgeEntry: true, entry, client: bridge, threads, hidden: [], lastLine: () => "" });
  const devStore = await StudioDevStore.open({ location: path.join(root, "studio.sqlite") });
  const described = { id: entry.id, kind: "bridge", label: entry.label, source: { module: "./omega.studio.json#bridge", export: entry.id } };
  const execute: StudioRemoteExecute = async (_generation, attempt) => attempt.from === undefined
    ? body.fixture.app.runWorkflow(body.workflow, attempt.input, attempt.options)
    : body.fixture.app.resumeWorkflow(body.workflow, attempt.input, { ...attempt.options, ...attempt.from });
  const app = body.fixture.app as unknown as Record<string, (...args: never[]) => unknown>;
  // The shipped remote-app seam: the 10th callback (after the Store read) forwards the worker's seed call (scripted dispatcher, not IPC proof).
  const project = options.remote ? (remoteProject as unknown as (...args: unknown[]) => ReturnType<typeof remoteProject>)(
    { root, name: "Bridge seeds", source: "manifest", secretValues: [], tracing: "off",
      entries: [{ ...described, body: { workflow: body.workflow, agents: [], tools: [], runnable: true } }] }, 1, execute,
    undefined, undefined, undefined, (_generation: number, request: { threadId: string }) => bridge.forgetOutcome(request.threadId, entry.id),
    (_generation: number, request: { threadId: string; limit: number }) => bridge.history(entry.id, request.threadId, request.limit),
    undefined, // the Store-read callback sits between history and seed in remoteProject
    (_generation: number, request: { threadId: string; supersteps: unknown }) =>
      (app.seedBridgeThread as unknown as (threadId: string, supersteps: unknown) => Promise<unknown>)(request.threadId, request.supersteps))
    : { root, name: "Bridge seeds", source: "manifest" as const, secretValues: [], entries: [{ ...described, body }] };
  const server = await startStudioServer({ devStore, project });
  cleanups.push(async () => { await server.close(); devStore.close(); });
  const client = new StudioClient({ baseUrl: server.url, token: server.token });
  const thread = await client.createThread({ entryId: entry.id });
  const projected = project.entries[0]!;
  const fixture = (projected.body as { fixture: unknown }).fixture;
  // Only the fields the seam reads; gwcv2's route passes the server's own state.
  const state = { devStore, project, entries: new Map([[entry.id, projected]]), executions: new Map([[entry.id, { fixture }]]),
    controls: { deploymentStop: { assertRunning: () => undefined } } } as unknown as StudioServerState;
  return { client, thread, state, devStore, seeds, forgets, runs, nativeHistory };
}
const write = (client: StudioClient, threadId: string, request: StudioThreadStateUpdate) =>
  client.send<StudioThreadStateUpdateResult>("POST", `/studio/v1/threads/${encodeURIComponent(threadId)}/state`, request);
async function refusal(promise: Promise<unknown>): Promise<[number, string]> {
  try { await promise; } catch (error) {
    if (error instanceof StudioProtocolError) return [error.status, error.code];
    const value = error as { status?: number; code?: string };
    return [value.status ?? -1, value.code ?? String(error)];
  }
  return [0, "resolved"];
}

describe("native bridge thread seeding (scripted transport)", () => {
  it("SEED-STUDIO-APPLIES sends every superstep once in native wire form and creates no Omega run", async () => {
    const { thread, state, devStore, seeds, runs } = await serve();
    const seedBridgeThread = seedOf("SEED-STUDIO-APPLIES");
    // gwcv2's route holds thread admission across the call: the seam must not take it again (no deadlock).
    const release = await admitOnThread(devStore, thread.id);
    try { await expect(seedBridgeThread(state, thread.id, SUPERSTEPS)).resolves.toBeUndefined(); } finally { release(); }
    expect(seeds).toEqual([{ route: `/omega-bridge/v1/threads/${encodeURIComponent(thread.id)}/seed`, body: { entryId: "graph", supersteps: [
      { updates: [{ values: { total: 5 }, as_node: "first" }] },
      { updates: [{ values: { note: "seeded" }, as_node: "middle" }, { command: { goto: "last" }, as_node: "first" }] }
    ] } }]);
    expect(runs).toEqual([]);
    expect([...devStore.threads.runsOf(thread.id)]).toEqual([]);
  });

  it("SEED-STUDIO-BOUNDS re-checks bounds and update shape before any bridge request", async () => {
    const { thread, state, seeds } = await serve();
    const seedBridgeThread = seedOf("SEED-STUDIO-BOUNDS");
    const one: SeedUpdate = { values: { total: 1 }, asNode: "first" };
    for (const supersteps of [[], [{ updates: [] }], Array.from({ length: 257 }, () => ({ updates: [one] })),
      [{ updates: Array.from({ length: 129 }, () => one) }], [{ updates: [{ values: { total: 1 }, asNode: "" }] }],
      [{ updates: [{ asNode: "first" }] }], [{ updates: [{ values: { total: 1 }, command: { goto: "last" }, asNode: "first" }] }],
      [{ updates: [{ values: [1], asNode: "first" }] }]] as Superstep[][]) {
      expect(await refusal(seedBridgeThread(state, thread.id, supersteps))).toEqual([422, "invalid_request"]);
    }
    expect(seeds).toEqual([]);
    await expect(seedBridgeThread(state, thread.id, Array.from({ length: 256 }, () => ({ updates: Array.from({ length: 128 }, () => one) }))))
      .resolves.toBeUndefined();
    expect(seeds).toHaveLength(1);
  });

  it("SEED-STUDIO-ATOMIC deletes the bridge thread's checkpoints on an uncertain failure and throws", async () => {
    const failed = await serve({ seedReply: () => Response.json({ error: "thread_seed_failed" }, { status: 500 }) });
    expect(await refusal(seedOf("SEED-STUDIO-ATOMIC")(failed.state, failed.thread.id, SUPERSTEPS))).toEqual([502, "run_failed"]);
    expect(failed.forgets).toEqual([`/omega-bridge/v1/threads/${encodeURIComponent(failed.thread.id)}`]);
    // A validation refusal is rolled back by the child itself (adapters/langgraph.py seed_thread): no extra delete.
    const invalid = await serve({ seedReply: () => Response.json({ error: "invalid_thread_seed" }, { status: 422 }) });
    expect(await refusal(seedOf("SEED-STUDIO-ATOMIC")(invalid.state, invalid.thread.id, SUPERSTEPS))).toEqual([422, "invalid_request"]);
    expect(invalid.forgets).toEqual([]);
    // Nothing of ours was written: never delete another writer's native state.
    for (const [error, expected] of [["thread_busy", [409, "thread_busy"]], ["thread_not_empty", [409, "invalid_run"]]] as const) {
      const refused = await serve({ seedReply: () => Response.json({ error }, { status: 409 }) });
      expect(await refusal(seedOf("SEED-STUDIO-ATOMIC")(refused.state, refused.thread.id, SUPERSTEPS))).toEqual(expected);
      expect(refused.forgets).toEqual([]);
    }
  });

  it("SEED-STUDIO-LOST-REPLY keeps a seed reported as failed from ever being continued while its child is still seeding", async () => {
    // Lens P1-1: the client gives up (unknown outcome) while the child is still seeding, so the bridge answers forget
    // with 409 thread_busy; the child then commits. Neither a deletion attempt that is refused while busy nor anything
    // else may let a later run continue from that seed: the thread stays fenced until a forget is confirmed.
    let busy = true;
    const lost = await serve({ seedReply: () => Response.json({ error: "thread_seed_failed" }, { status: 500 }),
      forgetReply: () => busy ? Response.json({ error: "thread_busy" }, { status: 409 }) : Response.json({ status: "forgotten" }) });
    const seedBridgeThread = seedOf("SEED-STUDIO-LOST-REPLY");
    const failure = await seedBridgeThread(lost.state, lost.thread.id, SUPERSTEPS).then(() => undefined, (error: unknown) => error);
    expect(failure).toBeInstanceOf(StudioProtocolError);
    expect([(failure as StudioProtocolError).status, (failure as StudioProtocolError).code]).toEqual([502, "run_failed"]);
    expect(lost.forgets).toHaveLength(1);
    // The still-running child commits the seed after the caller was told it failed.
    lost.nativeHistory.unshift({ checkpoint_id: "sdk-late", parent_checkpoint_id: null, checkpoint_ns: "", next: ["last"], values: { total: 5 } });
    // gwcv2's deletion of the Omega thread meets the same busy bridge and is refused.
    expect(await refusal(lost.client.deleteThread(lost.thread.id))).toEqual([409, "thread_busy"]);
    // No later run continues from the seed: refused before any bridge run request.
    expect(await refusal(lost.client.runOnThread(lost.thread.id, { input: { total: 2 } }))).toEqual([409, "thread_busy"]);
    expect(await refusal(write(lost.client, lost.thread.id, { values: { total: 1 }, asNode: "first" }))).toEqual([409, "thread_busy"]);
    expect(lost.runs).toEqual([]);
    // Once the bridge confirms forget, deleting the thread completes.
    busy = false;
    await expect(lost.client.deleteThread(lost.thread.id)).resolves.toMatchObject({ threadId: lost.thread.id });
  });

  it("SEED-STUDIO-FENCE-DEFINITE leaves no deletion fence after a definite outcome or a confirmed forget", async () => {
    const replies: Array<(() => Response) | undefined> = [undefined, () => Response.json({ error: "invalid_thread_seed" }, { status: 422 }),
      () => Response.json({ error: "thread_busy" }, { status: 409 }), () => Response.json({ error: "thread_seed_failed" }, { status: 500 })];
    for (const seedReply of replies) {
      const served = await serve(seedReply === undefined ? {} : { seedReply });
      await seedOf("SEED-STUDIO-FENCE-DEFINITE")(served.state, served.thread.id, SUPERSTEPS).catch(() => undefined);
      await expect(served.client.runOnThread(served.thread.id, { input: { total: 2 } })).resolves.toMatchObject({ status: "succeeded" });
      expect(served.runs).toHaveLength(1);
    }
  });

  it("SEED-STUDIO-GATE refuses a non-capable entry or a thread that already has runs, without a bridge request", async () => {
    const plain = await serve({ stateEdit: false });
    expect(await refusal(seedOf("SEED-STUDIO-GATE")(plain.state, plain.thread.id, SUPERSTEPS))).toEqual([409, "checkpoint_not_forkable"]);
    expect(plain.seeds).toEqual([]);
    const used = await serve();
    await used.client.runOnThread(used.thread.id, { input: { total: 2 } });
    expect(await refusal(seedOf("SEED-STUDIO-GATE")(used.state, used.thread.id, SUPERSTEPS))).toEqual([409, "invalid_run"]);
    expect(used.seeds).toEqual([]);
  });

  it("SEED-STUDIO-REMOTE forwards through the worker app seam", async () => {
    const { thread, state, seeds } = await serve({ remote: true });
    await expect(seedOf("SEED-STUDIO-REMOTE")(state, thread.id, SUPERSTEPS)).resolves.toBeUndefined();
    expect(seeds).toHaveLength(1);
  });
});

describe("update_state on an empty native bridge thread (scripted transport)", () => {
  it("EMPTY-UPDATE-AS-NODE writes the first native checkpoint with asNode as a recorded state update", async () => {
    const { client, thread, runs } = await serve();
    const written = await write(client, thread.id, { values: { total: 5, note: "first write" }, asNode: "first" });
    expect(written.run.status).toBe("succeeded");
    // Studio's run state carries the native values under the checkpoint state (as for every bridge state edit).
    expect((written.state.values as { values?: unknown }).values).toEqual({ total: 5, note: "first write", steps: [] });
    expect(written.state.next).toEqual(["middle"]);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ threadId: thread.id, input: {}, checkpointIdentity: true,
      resume: { __omega_command__: { update: { total: 5, note: "first write" }, as_node: "first" } } });
    expect(Object.keys((runs[0]!.resume as { __omega_command__: object }).__omega_command__).sort()).toEqual(["as_node", "update"]);
    const read = await client.send<{ state: { values: { values?: unknown } } | null }>("GET", `/studio/v1/threads/${encodeURIComponent(thread.id)}/state`);
    expect(read.state?.values.values).toEqual({ total: 5, note: "first write", steps: [] });
    // The update is now the thread's mapped native head: a second edit selects it.
    const again = await write(client, thread.id, { values: { note: "second write" }, asNode: "first" });
    expect(again.run.status).toBe("succeeded");
    expect((runs[1]!.resume as { __omega_command__: { checkpoint_id?: string } }).__omega_command__.checkpoint_id).toBe("sdk-fresh");
  });

  it("EMPTY-UPDATE-NO-AS-NODE answers 422 (not 409 thread_has_no_state) and dispatches nothing", async () => {
    const { client, thread, runs, devStore } = await serve();
    expect(await refusal(write(client, thread.id, { values: { total: 5 } }))).toEqual([422, "as_node_required"]);
    expect(await refusal(write(client, thread.id, { values: { total: 5 }, asNode: "first", checkpointId: "nope" }))).toEqual([422, "checkpoint_not_found"]);
    expect(runs).toEqual([]);
    expect([...devStore.threads.runsOf(thread.id)]).toEqual([]);
  });

  it("EMPTY-UPDATE-NOT-CAPABLE keeps 409 thread_has_no_state for a bridge entry without native state edits", async () => {
    const { client, thread, runs } = await serve({ stateEdit: false });
    expect(await refusal(write(client, thread.id, { values: { total: 5 }, asNode: "first" }))).toEqual([409, "thread_has_no_state"]);
    expect(runs).toEqual([]);
  });
});

// Review-fix regressions (added after FIX 19d4c1d2; they fail there and pass at the CONTINUE head).
describe("bridge seed review repairs (scripted transport)", () => {
  it("REVIEW-REFUSED-FIRST-UPDATE: a refused first update_state does not lock the empty thread", async () => {
    const { client, thread, runs } = await serve();
    expect(await refusal(write(client, thread.id, { values: { total: 5 }, asNode: "missing" }))).toEqual([422, "invalid_request"]);
    const written = await write(client, thread.id, { values: { total: 5 }, asNode: "first" });
    expect(written.run.status).toBe("succeeded");
    expect(runs).toHaveLength(2);
  });

  it("REVIEW-SEED-NATIVE-STATE: a thread whose native state exists (an earlier seed) is refused before any seed request", async () => {
    const { thread, state, seeds, forgets } = await serve();
    const seedBridgeThread = seedOf("REVIEW-SEED-NATIVE-STATE");
    await seedBridgeThread(state, thread.id, SUPERSTEPS);
    expect(await refusal(seedBridgeThread(state, thread.id, SUPERSTEPS))).toEqual([409, "invalid_run"]);
    expect(seeds).toHaveLength(1);
    expect(forgets).toEqual([]);
  });

  it("REVIEW-FRESH-EDIT-METADATA: a public run carrying the fresh-edit marker cannot update_state over native state", async () => {
    const { client, thread, runs, nativeHistory } = await serve();
    nativeHistory.push({ checkpoint_id: "sdk-native", parent_checkpoint_id: null, checkpoint_ns: "", next: [], values: { total: 113 } });
    const started = await refusal(client.runOnThread(thread.id, { input: { __omega_command__: { update: { total: 1 }, as_node: "first" } },
      metadata: { studioBridgeStateEdit: { checkpointId: null } } }));
    expect(started[0]).toBe(409);
    expect(runs.filter(run => run.resume !== null)).toEqual([]);
  });
});

