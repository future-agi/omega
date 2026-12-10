// POST /studio/v1/threads/{threadId}/seed: the route over seedBridgeThread (scripted omega-bridge/1 transport; NOT real LangGraph proof, that is the conformance row).
import { mkdtemp, rm } from "node:fs/promises";
import { request as httpRequest } from "node:http";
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

async function serve(options: { seedReply?: () => Response; forgetReply?: () => Response; stateEdit?: boolean; remote?: boolean;
  serve?: boolean; maxRequestBodyBytes?: number } = {}) {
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
  // `serve`: Studio as omega serve runs it, behind the front (the front's trusted headers are read).
  const server = await startStudioServer({ devStore, project, ...(options.serve ? { identity: { mode: "serve" as const } } : {}),
    ...(options.maxRequestBodyBytes === undefined ? {} : { maxRequestBodyBytes: options.maxRequestBodyBytes }) });
  cleanups.push(async () => { await server.close(); devStore.close(); });
  const client = new StudioClient({ baseUrl: server.url, token: server.token });
  const thread = await client.createThread({ entryId: entry.id });
  const projected = project.entries[0]!;
  const fixture = (projected.body as { fixture: unknown }).fixture;
  // Only the fields the seam reads; gwcv2's route passes the server's own state.
  const state = { devStore, project, entries: new Map([[entry.id, projected]]), executions: new Map([[entry.id, { fixture }]]),
    controls: { deploymentStop: { assertRunning: () => undefined } } } as unknown as StudioServerState;
  return { client, thread, state, devStore, seeds, forgets, runs, nativeHistory, server };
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

const seedPath = (threadId: string) => `/studio/v1/threads/${encodeURIComponent(threadId)}/seed`;
const BODY = { supersteps: [
  { updates: [{ values: { total: 5 }, asNode: "first" }] },
  { updates: [{ values: { note: "seeded" }, asNode: "middle" }, { command: { goto: "last" }, asNode: "first" }] }
] };

describe("the thread seed route (scripted transport)", () => {
  it("STUDIO-THREAD-SEED-ROUTE seeds natively through POST .../seed: one native request, the thread, and no run", async () => {
    const { client, thread, seeds, runs, devStore } = await serve();
    const answered = await client.send<{ id: string; entryId: string }>("POST", seedPath(thread.id), BODY).catch((error: unknown) => ({ failed: String(error) }));
    expect(answered).toMatchObject({ id: thread.id, entryId: "graph" });
    expect(seeds).toEqual([{ route: `/omega-bridge/v1/threads/${encodeURIComponent(thread.id)}/seed`, body: { entryId: "graph", supersteps: [
      { updates: [{ values: { total: 5 }, as_node: "first" }] },
      { updates: [{ values: { note: "seeded" }, as_node: "middle" }, { command: { goto: "last" }, as_node: "first" }] }
    ] } }]);
    expect(runs).toEqual([]);
    expect([...devStore.threads.runsOf(thread.id)]).toEqual([]);
    // The thread's run list stays empty after the seed.
    expect((await client.send<{ runs: unknown[] }>("GET", `/studio/v1/threads/${encodeURIComponent(thread.id)}/runs`)).runs).toEqual([]);
  });

  it("C35 refuses valid seed JSON over maxRequestBodyBytes before seeding", async () => {
    const { client, thread, seeds, runs, nativeHistory } = await serve({ maxRequestBodyBytes: 128 });
    const statePath = `/studio/v1/threads/${encodeURIComponent(thread.id)}/state`;
    const before = await client.send("GET", statePath);
    expect(before).toMatchObject({ state: null });
    expect(await refusal(client.send("POST", seedPath(thread.id), BODY))).toEqual([413, "body_too_large"]);
    expect(seeds).toEqual([]);
    expect(runs).toEqual([]);
    expect(nativeHistory).toEqual([]);
    expect(await client.send("GET", statePath)).toEqual(before);
  });

  it("STUDIO-THREAD-SEED-ROUTE refuses a bad shape with 4xx and sends nothing to the bridge", async () => {
    const { client, thread, seeds } = await serve();
    for (const body of [{}, { supersteps: "x" }, { supersteps: [] }, { supersteps: [{}] }, { supersteps: [{ updates: [] }] },
      { supersteps: [{ updates: [{ values: { a: 1 } }] }] }, { supersteps: [{ updates: [{ asNode: "first" }] }] },
      { supersteps: [{ updates: [{ values: { a: 1 }, asNode: "first", extra: 1 }] }] }, { supersteps: [{ updates: [{ values: [1], asNode: "first" }] }], x: 1 }]) {
      const [status, code] = await refusal(client.send("POST", seedPath(thread.id), body));
      expect([status, code], JSON.stringify(body)).toEqual([422, "invalid_request"]);
    }
    expect(seeds).toEqual([]);
  });

  it("STUDIO-THREAD-SEED-ROUTE maps the seam's refusals: an unknown thread 404, a non-capable entry 409, a thread with a run 409", async () => {
    const plain = await serve({ stateEdit: false });
    expect(await refusal(plain.client.send("POST", seedPath(plain.thread.id), BODY))).toEqual([409, "checkpoint_not_forkable"]);
    expect((await refusal(plain.client.send("POST", seedPath("00000000-0000-4000-8000-000000000000"), BODY)))[0]).toBe(404);
    const used = await serve();
    await used.client.runOnThread(used.thread.id, { input: { total: 2 } });
    expect(await refusal(used.client.send("POST", seedPath(used.thread.id), BODY))).toEqual([409, "invalid_run"]);
    expect(used.seeds).toEqual([]);
  });

  it("STUDIO-THREAD-SEED-ROUTE writes a receipt", async () => {
    const { client, thread } = await serve();
    await client.send("POST", seedPath(thread.id), BODY).catch(() => undefined);
    const receipts = await client.send<{ receipts: Array<{ operationId: string; threadId: string | null }> }>("GET", "/studio/v1/receipts");
    expect(receipts.receipts.some(receipt => receipt.operationId === "seedThread" && receipt.threadId === thread.id)).toBe(true);
  });
});

/**
 * A write whose body is held open: the headers go out at once, no body byte is sent until `release`. The caller is the front, so the
 * request carries the front's trusted headers (here the decision's owner filter, `x-omega-thread-scope`).
 */
function held(url: string, token: string, pathname: string, headers: Record<string, string>) {
  let release!: (body: unknown) => void;
  const answer = new Promise<{ status: number; json: unknown }>((resolve, reject) => {
    const req = httpRequest(`${url}${pathname}`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...headers } }, res => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => { text += chunk; });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, json: text === "" ? undefined : JSON.parse(text) as unknown }));
    });
    req.on("error", reject);
    req.flushHeaders();
    release = body => { req.end(JSON.stringify(body)); };
  });
  return { answer, release: (body: unknown) => release(body) };
}

// SEED-1 (fi-security): the front decided B's write on a missing id, so its owner filter matched nothing. Studio checks the thread
// against that filter again once the body is in: a thread another tenant created meanwhile answers as a hidden thread does at the front
// (404 not_found "Not found"), and nothing is written to it.
// Both routes look the thread up only once the body is in (the seed under an Idempotency-Key, the state update always), so B's
// headers going out first and the body only after A's create is the interleaving, whenever Studio starts the route.
describe("the owner filter after the body read (SEED-1)", () => {
  const HIDDEN = { status: 404, json: { error: { code: "not_found", message: "Not found" } } };
  const id = "11111111-1111-4111-8111-111111111111";

  it("STUDIO-THREAD-SEED-OWNER-AFTER-BODY: a seed whose thread appears, another tenant's, while its body is read is refused and seeds nothing", async () => {
    const f = await serve({ serve: true });
    const b = held(f.server.url, f.server.token, seedPath(id), { "x-omega-thread-scope": JSON.stringify({ owner: "bob" }), "idempotency-key": "seed-owner-after-body" });
    await f.client.createThread({ entryId: "graph", threadId: id, metadata: { owner: "alice" } });
    b.release(BODY);
    expect(await b.answer).toEqual(HIDDEN);
    expect(f.seeds).toEqual([]);
    expect(f.nativeHistory).toEqual([]);
    expect([...f.devStore.threads.runsOf(id)]).toEqual([]);
    // The owner's filter covers it: the same seed is applied.
    const owner = held(f.server.url, f.server.token, seedPath(id), { "x-omega-thread-scope": JSON.stringify({ owner: "alice" }) });
    owner.release(BODY);
    expect(await owner.answer).toMatchObject({ status: 200, json: { id, entryId: "graph" } });
    expect(f.seeds).toHaveLength(1);
  });

  it("STUDIO-THREAD-STATE-OWNER-AFTER-BODY: a state update whose thread appears, another tenant's, while its body is read is refused and writes nothing", async () => {
    const f = await serve({ serve: true });
    const statePath = `/studio/v1/threads/${encodeURIComponent(id)}/state`;
    const b = held(f.server.url, f.server.token, statePath, { "x-omega-thread-scope": JSON.stringify({ owner: "bob" }) });
    await f.client.createThread({ entryId: "graph", threadId: id, metadata: { owner: "alice" } });
    b.release({ values: { total: 9 }, asNode: "first" });
    expect(await b.answer).toEqual(HIDDEN);
    expect(f.runs).toEqual([]);
    expect(f.nativeHistory).toEqual([]);
    expect([...f.devStore.threads.runsOf(id)]).toEqual([]);
    // The owner's filter covers it: the same update is applied.
    const owner = held(f.server.url, f.server.token, statePath, { "x-omega-thread-scope": JSON.stringify({ owner: "alice" }) });
    owner.release({ values: { total: 9 }, asNode: "first" });
    expect((await owner.answer).status).toBe(201);
    expect(f.runs).toHaveLength(1);
  });
});
