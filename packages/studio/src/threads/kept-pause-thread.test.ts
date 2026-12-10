// K3b (fi-security K3 + owner addendum K3-A1): a stateless delete-after-run bridge run that ends at interrupt() keeps its pause as the
// child's thread named by the run's own id. Studio gives it a stamped thread row, moves the run onto it, and the existing routes
// answer and cancel it. Scripted omega-bridge/1 transport, real Studio routes + SQLite: fixture class, NOT real LangGraph proof
// (the real-Python row is stateless.live.test.ts in studio-adapter-bridge).
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BridgeClient, BridgeThreadStore, bridgeDataRoot, bridgeEntryKind, type BridgeDescribedEntry, type BridgeRunRequest } from "@omega/studio-adapter-bridge";
import { StudioClient, StudioClientError } from "@omega/studio-protocol";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { threadScopeCovers } from "./thread-stamp.js";
import { linkKeptPauseThread } from "./kept-pause-thread.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); vi.unstubAllEnvs(); });

const ENTRY: BridgeDescribedEntry = { id: "graph", label: "Graph", framework: "langgraph", state: "native", streams: ["update"], interrupts: true, requiredEnv: [], checkpointReplay: "idle-root-sdk-v1" };
const frame = (kind: string, data: unknown) => `event: ${kind}\ndata: ${JSON.stringify(data)}\n\n`;
const sse = (body: string) => new Response(body, { headers: { "content-type": "text/event-stream" } });

async function serve() {
  vi.stubEnv("OMEGA_DEPLOY_NAME", "");
  const root = await mkdtemp(path.join(tmpdir(), "studio-kept-pause-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const requests: BridgeRunRequest[] = [], forgotten: string[] = [];
  let head = 0;
  const bridge = new BridgeClient({ port: 1, token: "scripted-token" }, async (url, init) => {
    if (init.method === "DELETE") { forgotten.push(decodeURIComponent(new URL(url).pathname.split("/").at(-1)!)); return Response.json({ status: "forgotten" }); }
    if (url.endsWith("/history") || url.endsWith("/replay")) return Response.json({ error: "unsupported" }, { status: 404 });
    const request = JSON.parse(String(init.body)) as BridgeRunRequest;
    requests.push(request);
    head += 1;
    const identity = request.checkpointIdentity ? frame("checkpoint", { checkpointId: `sdk-${head}`, next: request.resume === null ? ["ask"] : [] }) : "";
    if (request.resume === null) {
      // The child keeps the stateless pause as the thread named by the run's own id and says so on the terminal frame.
      return sse(frame("update", { node: "ask", data: { event: "graph_update" } }) + identity
        + frame("interrupt", { value: [{ id: "int-a", value: { question: "Approve?" } }], kept: "paused", threadId: request.runId }));
    }
    return sse(frame("update", { node: "ask", data: { event: "graph_update" } }) + identity + frame("final", { output: { answered: request.resume } }));
  });
  const threads = new BridgeThreadStore(bridgeDataRoot(root, process.env), ENTRY.id);
  const body = bridgeEntryKind.load({ omegaBridgeEntry: true, entry: ENTRY, client: bridge, threads, hidden: [], lastLine: () => "" });
  const devStore = await StudioDevStore.open({ location: path.join(root, "studio.sqlite") });
  const server = await startStudioServer({ devStore, project: { root, name: "Kept", source: "manifest", secretValues: [], entries: [
    { id: ENTRY.id, kind: "bridge", label: ENTRY.label, source: { module: "./omega.studio.json#bridge", export: ENTRY.id }, body }
  ] } });
  cleanups.push(async () => { await server.close(); devStore.close(); });
  const client = new StudioClient({ baseUrl: server.url, token: server.token });
  return { client, devStore, requests, forgotten };
}
const stateless = (client: StudioClient) => client.send<{ id: string; status: string }>("POST", "/studio/v1/runs", { input: { value: "pause" } });
async function refusal(promise: Promise<unknown>): Promise<StudioClientError> {
  const error = await promise.then(() => undefined, (caught: unknown) => caught);
  if (!(error instanceof StudioClientError)) throw new Error(`expected a Studio refusal, got ${String(error)}`);
  return error;
}

describe("K3b: a kept stateless pause is a thread", () => {
  it("K3B-LINK: the run waits, Studio creates the thread named by the run id and moves the run onto it", async () => {
    const { client, devStore } = await serve();
    const run = await stateless(client);
    expect(run.status).toBe("waiting");
    expect(devStore.threads.get(run.id)).toMatchObject({ id: run.id, entryId: "graph" });
    expect(devStore.threads.linkOf(run.id)).toMatchObject({ runId: run.id, threadId: run.id });
    expect((await client.getThread(run.id)).id).toBe(run.id);
  });

  it("K3B-ANSWER-BY-RUN: the existing resume route answers it on the kept thread and the run finishes", async () => {
    const { client, requests } = await serve();
    const run = await stateless(client);
    const answered = await client.send<{ status: string }>("POST", `/studio/v1/runs/${encodeURIComponent(run.id)}/resume`, { checkpointId: (await client.getRun(run.id)).lastCheckpointId, command: { resume: { "int-a": "yes" } } });
    expect(answered.status).toBe("succeeded");
    expect(requests).toHaveLength(2);
    expect(requests[1]!.threadId).toBe(run.id);
    expect(JSON.stringify(requests[1]!.resume)).toContain("yes");
  });

  it("K3B-CANCEL: deleting the thread forgets the kept pause promptly", async () => {
    const { client, devStore, forgotten } = await serve();
    const run = await stateless(client);
    await client.deleteThread(run.id);
    expect(forgotten).toContain(run.id);
    expect(devStore.threads.get(run.id)).toBeUndefined();
  });

  it("K3B-UNKNOWN-THREAD-404: nothing but the run's own kept pause gets a thread row", async () => {
    const { client, devStore } = await serve();
    const run = await stateless(client);
    expect(linkKeptPauseThread({ devStore } as never, run.id, undefined), "already linked: a second call changes nothing").toBe(false);
    expect((await refusal(client.getThread("not-a-run"))).status).toBe(404);
  });

  it("K3B-SCOPE (K3-A1): the thread carries the run's authorization stamp; another workspace or org does not cover it", async () => {
    const { client, devStore } = await serve();
    const run = await stateless(client);
    // Move the row back to "unlinked, no thread", then link it under a stamp, as a serve-mode request with a front stamp would.
    devStore.threads.delete(run.id);
    devStore.sqlite.prepare("UPDATE studio_run_links SET thread_id = NULL WHERE run_id = ?").run(run.id);
    expect(linkKeptPauseThread({ devStore } as never, run.id, { workspace: "ws-a", org: "org-a" })).toBe(true);
    const metadata = devStore.threads.get(run.id)!.metadata;
    expect(threadScopeCovers(metadata, { workspace: "ws-a", org: "org-a" })).toBe(true);
    expect(threadScopeCovers(metadata, { workspace: "ws-b", org: "org-a" })).toBe(false);
    expect(threadScopeCovers(metadata, { workspace: "ws-a", org: "org-b" })).toBe(false);
    expect(threadScopeCovers(undefined, { workspace: "ws-a" })).toBe(false);
  });
});

// K3c (fi-security K3 + K3-A1): the scheduler path links a kept pause too, and a thread already living under another stamp is never taken over.
describe("K3c: a queued stateless run's kept pause is linked", () => {
  const settle = async (check: () => boolean) => { for (let turn = 0; turn < 100 && !check(); turn += 1) await new Promise((resolve) => setTimeout(resolve, 50)); };

  it("K3C-QUEUED-LINK: a delayed stateless delete-run that ends at interrupt() gets the kept thread, like a direct one", async () => {
    const { client, devStore } = await serve();
    const queued = await client.send<{ id: string; status: string }>("POST", "/studio/v1/runs", { input: { value: "pause" }, afterSeconds: 1 }, { headers: { prefer: "respond-async" } });
    await settle(() => devStore.index.get(queued.id)?.status === "waiting");
    expect(devStore.index.get(queued.id)?.status).toBe("waiting");
    await settle(() => devStore.threads.linkOf(queued.id)?.threadId != null);
    const threadId = devStore.threads.linkOf(queued.id)?.threadId;
    expect(threadId, "never left kept and unreachable: the run is moved onto its kept thread").toEqual(expect.any(String));
    expect(devStore.threads.get(threadId!)).toMatchObject({ id: threadId, entryId: "graph" });
    expect((await client.getThread(threadId!)).id).toBe(threadId);
  }, 15_000);

  it("K3C-NO-RELINK-OTHER-STAMP: a thread with the run's id that lives under another stamp is left alone and never relinked", async () => {
    const { client, devStore } = await serve();
    const run = await stateless(client);
    const before = devStore.threads.get(run.id)!;
    devStore.sqlite.prepare("UPDATE studio_run_links SET thread_id = NULL WHERE run_id = ?").run(run.id);
    devStore.threads.delete(run.id);
    const at = new Date().toISOString();
    devStore.threads.create({ id: run.id, entryId: "graph", name: "squatter", metadata: { "omega:stamped": { workspace: "ws-other", org: "org-other" } } as never, model: null, createdAt: at, updatedAt: at });
    expect(linkKeptPauseThread({ devStore } as never, run.id, { workspace: "ws-a", org: "org-a" })).toBe(false);
    expect(devStore.threads.get(run.id)).toMatchObject({ name: "squatter" });
    expect(devStore.threads.linkOf(run.id)?.threadId).toBeNull();
    expect(before.id).toBe(run.id);
  });
});

// K3c item 4 (fi-security): the kept thread's id is the run's server-generated id, never a client's choice.
// Generators: the bridge execution id is node:crypto randomUUID() (studio-adapter-bridge/src/events.ts:205, 122 random bits);
// Studio's own run ids are core createId() = crypto.randomUUID() (core/src/id.ts:20-22).
describe("K3c: a client cannot choose the id a kept pause is named by", () => {
  it("K3C-CLIENT-CHOSEN-ID: a run request naming an id (or a thread/kept id) is refused, and the run's id is a fresh uuid", async () => {
    const { client, requests } = await serve();
    for (const field of ["id", "runId", "keptThreadId", "threadId"]) {
      const error = await refusal(client.send("POST", "/studio/v1/runs", { input: { value: "pause" }, [field]: "client-chosen-id" }));
      expect(error.status, field).toBe(400);
    }
    expect(requests, "nothing reached the bridge").toHaveLength(0);
    const run = await stateless(client);
    expect(run.id).toMatch(/^[0-9a-f-]{36}$|^workflow_run_[0-9a-f-]{36}$/);
    expect(requests[0]!.runId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(requests[0]!.runId).not.toBe("client-chosen-id");
  });
});
