// K3c over HTTP in serve mode (fi-security K3-A1, K3 caveats 2 and 3). Same scripted bridge as kept-pause-thread.test.ts.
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
import { linkKeptPauseThread } from "./kept-pause-thread.js";
// Under omega serve every run start carries the front's preset decision (presets/decision.ts); these runs use no preset.
const PRESET_DECISION = { "x-omega-preset-decision": JSON.stringify([{ id: null, readable: true }]) };
const decidedFetch: typeof fetch = (url, init) => fetch(url, { ...init, headers: { ...Object.fromEntries(new Headers(init?.headers)), ...PRESET_DECISION } });

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); vi.unstubAllEnvs(); });

const ENTRY: BridgeDescribedEntry = { id: "graph", label: "Graph", framework: "langgraph", state: "native", streams: ["update"], interrupts: true, requiredEnv: [], checkpointReplay: "idle-root-sdk-v1" };
const frame = (kind: string, data: unknown) => `event: ${kind}\ndata: ${JSON.stringify(data)}\n\n`;
const sse = (body: string) => new Response(body, { headers: { "content-type": "text/event-stream" } });


type Script = (request: BridgeRunRequest) => Response | undefined;
async function serveMode(script: Script = () => undefined, authHandlers = false, location?: string) {
  vi.stubEnv("OMEGA_DEPLOY_NAME", "");
  const root = await mkdtemp(path.join(tmpdir(), "studio-kept-http-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const requests: BridgeRunRequest[] = [], forgotten: string[] = [];
  let head = 0;
  const bridge = new BridgeClient({ port: 1, token: "scripted-token" }, async (url, init) => {
    if (init.method === "DELETE") { forgotten.push(decodeURIComponent(new URL(url).pathname.split("/").at(-1)!)); return Response.json({ status: "forgotten" }); }
    if (url.endsWith("/history") || url.endsWith("/replay")) return Response.json({ error: "unsupported" }, { status: 404 });
    const request = JSON.parse(String(init.body)) as BridgeRunRequest;
    requests.push(request);
    const scripted = script(request);
    if (scripted !== undefined) return scripted;
    head += 1;
    const identity = request.checkpointIdentity ? frame("checkpoint", { checkpointId: `sdk-${head}`, next: request.resume === null ? ["ask"] : [] }) : "";
    if (request.resume === null) {
      return sse(frame("update", { node: "ask", data: { event: "graph_update" } }) + identity
        + frame("interrupt", { value: [{ id: "int-a", value: { question: "Approve?" } }], kept: "paused", threadId: request.runId }));
    }
    return sse(frame("update", { node: "ask", data: { event: "graph_update" } }) + identity + frame("final", { output: { answered: request.resume } }));
  });
  const threads = new BridgeThreadStore(bridgeDataRoot(root, process.env), ENTRY.id);
  const body = bridgeEntryKind.load({ omegaBridgeEntry: true, entry: ENTRY, client: bridge, threads, hidden: [], lastLine: () => "" });
  const devStore = await StudioDevStore.open({ location: location ?? path.join(root, "studio.sqlite") });
  const server = await startStudioServer({ devStore, identity: { mode: "serve", deployment: null, authHandlers }, project: { root, name: "Kept", source: "manifest", secretValues: [], entries: [
    { id: ENTRY.id, kind: "bridge", label: ENTRY.label, source: { module: "./omega.studio.json#bridge", export: ENTRY.id }, body }
  ] } });
  let closed = false;
  const shutdown = async () => { if (closed) return; closed = true; await server.close(); devStore.close(); };
  cleanups.push(shutdown);
  // What the authenticated front adds: the decision's stamp on a create, and the principal's read scope on every other call.
  const callWith = (transport: typeof fetch) => (method: string, pathname: string, scope: Record<string, string> | undefined, init: { body?: unknown; stamp?: Record<string, string> } = {}) => transport(server.url + pathname, {
    method,
    headers: {
      authorization: `Bearer ${server.token}`, "content-type": "application/json",
      ...(scope === undefined ? {} : { "x-omega-thread-scope": JSON.stringify(scope) }),
      ...(init.stamp === undefined ? {} : { "x-omega-thread-stamp": JSON.stringify(init.stamp) })
    },
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) })
  });
  return { call: callWith(decidedFetch), plainCall: callWith(fetch), devStore, requests, forgotten, url: server.url, shutdown };
}
const A = { workspace: "ws-a", org: "org-a" }, OTHER_WORKSPACE = { workspace: "ws-b", org: "org-a" }, OTHER_ORG = { workspace: "ws-a", org: "org-b" };

describe("K3c: a kept stateless pause over serve HTTP", () => {
  it("K3C-SERVE-HTTP-SCOPE: the create's stamp is on the thread row; another workspace or org does not see it in a scoped list, the owner does", async () => {
    const f = await serveMode();
    const created = await f.call("POST", "/studio/v1/runs", undefined, { body: { input: { value: "pause" } }, stamp: A });
    expect(created.status).toBeLessThan(300);
    const run = await created.json() as { id: string; status: string };
    expect(run.status).toBe("waiting");
    // The row the front's authorization handlers read (resourceContext metadata) carries exactly the decision's stamp.
    expect(f.devStore.threads.get(run.id)!.metadata).toEqual({ ...A, "omega:stamped": ["org", "workspace"] });
    expect(f.devStore.threads.linkOf(run.id)).toMatchObject({ runId: run.id, threadId: run.id });
    const listed = async (scope: Record<string, string>) => {
      const response = await f.call("GET", "/studio/v1/threads", scope);
      expect(response.status).toBe(200);
      const body = await response.json() as { threads?: Array<{ id: string }> } | Array<{ id: string }>;
      return (Array.isArray(body) ? body : body.threads ?? []).map((thread) => thread.id);
    };
    expect(await listed(OTHER_WORKSPACE)).not.toContain(run.id);
    expect(await listed(OTHER_ORG)).not.toContain(run.id);
    expect(await listed(A)).toContain(run.id);
  });

  it("lists, reads and resumes a scoped kept pause without a preset decision on those requests", async () => {
    const f = await serveMode(undefined, true);
    const created = await f.call("POST", "/studio/v1/runs", undefined, { body: { input: { value: "pause" } }, stamp: A });
    const run = await created.json() as { id: string; status: string };
    expect(run.status).toBe("waiting");

    const listed = async (scope: Record<string, string>) => {
      const response = await f.plainCall("GET", "/studio/v1/threads", scope);
      expect(response.status).toBe(200);
      const { threads } = await response.json() as { threads: Array<{ id: string }> };
      return threads.map((thread) => thread.id);
    };
    expect(await listed(A)).toEqual([run.id]);
    expect(await listed(OTHER_WORKSPACE)).toEqual([]);
    expect(await listed(OTHER_ORG)).toEqual([]);
    const thread = await f.plainCall("GET", `/studio/v1/threads/${run.id}`, A);
    expect(thread.status).toBe(200);
    expect(await thread.json()).toMatchObject({ id: run.id });

    const view = await f.plainCall("GET", `/studio/v1/runs/${run.id}`, A);
    expect(view.status).toBe(200);
    const { lastCheckpointId: checkpointId } = await view.json() as { lastCheckpointId: string };
    const resume = { "int-a": "yes" };
    const answered = await f.plainCall("POST", `/studio/v1/runs/${run.id}/resume`, A, { body: { checkpointId, command: { resume } } });
    expect(answered.status).toBe(200);
    expect(await answered.json()).toMatchObject({ id: run.id, status: "succeeded", output: { answered: resume } });
  });

  it("K3C-HTTP-410-PAUSE-EXPIRED: answering after the TTL is the fixed pause_expired status over HTTP; the kept pause is gone", async () => {
    const f = await serveMode((request) => request.resume === null ? undefined : Response.json({ error: "pause_expired", message: "child text that must not be shown" }, { status: 410 }));
    const created = await f.call("POST", "/studio/v1/runs", undefined, { body: { input: { value: "pause" } }, stamp: A });
    const run = await created.json() as { id: string };
    const checkpointId = (await (await f.call("GET", `/studio/v1/runs/${run.id}`, A)).json() as { lastCheckpointId: string }).lastCheckpointId;
    const answered = await f.call("POST", `/studio/v1/runs/${run.id}/resume`, A, { body: { checkpointId, command: { resume: { "int-a": "yes" } } } });
    const body = await answered.json() as { status: string; output?: { error?: string } };
    expect(answered.status).toBe(200);
    expect(body.status).toBe("failed");
    expect(body.output?.error).toBe("deleted: pause_expired");
    expect(JSON.stringify(body)).not.toContain("child text that must not be shown");
    const after = await (await f.call("GET", `/studio/v1/runs/${run.id}`, A)).json() as { status: string; output?: { error?: string } };
    expect(after.output?.error).toBe("deleted: pause_expired");
  });

  it("K3C-HTTP-CAP: past the cap the new pausing delete-run shows the fixed cap status and an earlier kept pause is untouched", async () => {
    let capped = false;
    const f = await serveMode((request) => capped && request.resume === null
      ? sse(frame("error", { message: "child text that must not be shown", code: "stateless_pause_cap" })) : undefined);
    const first = await (await f.call("POST", "/studio/v1/runs", undefined, { body: { input: { value: "pause" } }, stamp: A })).json() as { id: string };
    capped = true;
    const refused = await f.call("POST", "/studio/v1/runs", undefined, { body: { input: { value: "pause" } }, stamp: A });
    const body = await refused.json() as { id: string; status: string; output?: { error?: string } };
    expect(body.status).toBe("failed");
    expect(body.output?.error).toBe("refused: stateless_pause_cap");
    expect(JSON.stringify(body)).not.toContain("child text that must not be shown");
    expect(f.devStore.threads.get(body.id), "the refused run kept nothing").toBeUndefined();
    expect(f.devStore.threads.get(first.id), "a kept pause is never evicted").toBeDefined();
    expect(f.forgotten).toEqual([]);
  });
});

// K3d (fi-security pre-compose): a kept pause never becomes an UNSTAMPED thread where authorization handlers decide access.
describe("K3d: no unstamped kept-pause thread", () => {
  it("K3D-NO-UNSTAMPED-ROW: with authorization handlers, a stateless run accepted without the front's stamp keeps no thread row", async () => {
    const f = await serveMode(undefined, true);
    const created = await f.call("POST", "/studio/v1/runs", undefined, { body: { input: { value: "pause" } } });
    expect(created.status).toBeLessThan(300);
    const run = await created.json() as { id: string };
    expect(f.devStore.threads.get(run.id), "no unstamped row").toBeUndefined();
    expect(f.devStore.threads.linkOf(run.id)).toMatchObject({ runId: run.id, threadId: null });
  });

  it("K3D-NO-AUTH-UNCHANGED: with no authorization handlers the kept pause is a thread as before (nothing to stamp for)", async () => {
    const f = await serveMode(undefined, false);
    const run = await (await f.call("POST", "/studio/v1/runs", undefined, { body: { input: { value: "pause" } } })).json() as { id: string };
    expect(f.devStore.threads.get(run.id)).toMatchObject({ id: run.id });
  });

  it("K3D-STAMPED-STILL-LINKS: with authorization handlers and the front's stamp the pause is a stamped thread", async () => {
    const f = await serveMode(undefined, true);
    const run = await (await f.call("POST", "/studio/v1/runs", undefined, { body: { input: { value: "pause" } }, stamp: A })).json() as { id: string };
    expect(f.devStore.threads.get(run.id)!.metadata).toMatchObject({ ...A, "omega:stamped": ["org", "workspace"] });
  });

  it("K3D-DIRECT-STUDIO-READ (e): Studio itself does not enforce a per-thread read scope; only the serve front does (recorded behaviour)", async () => {
    const f = await serveMode(undefined, true);
    const run = await (await f.call("POST", "/studio/v1/runs", undefined, { body: { input: { value: "pause" } }, stamp: A })).json() as { id: string };
    // A direct call to Studio's listener carrying ANOTHER workspace's scope still reads the thread: scope is applied to lists, not to GET /threads/{id}.
    expect((await f.call("GET", `/studio/v1/threads/${run.id}`, OTHER_WORKSPACE)).status).toBe(200);
    // The listener is token-gated: without the bearer token Studio refuses (agent-server binds it to 127.0.0.1 with its own token).
    expect((await decidedFetch(`${f.url}/studio/v1/threads/${run.id}`, { headers: { "x-omega-thread-scope": JSON.stringify(A) } })).status).toBe(401);
  });

  it("rejects a thread read with only the scope header with 401", async () => {
    const f = await serveMode(undefined, true);
    const run = await (await f.call("POST", "/studio/v1/runs", undefined, { body: { input: { value: "pause" } }, stamp: A })).json() as { id: string };
    expect(f.devStore.threads.get(run.id)).toMatchObject({ id: run.id });
    expect((await fetch(`${f.url}/studio/v1/threads/${run.id}`, { headers: { "x-omega-thread-scope": JSON.stringify(A) } })).status).toBe(401);
  });

  it("K3D-STAMP-SURVIVES-RESTART (b): a queued run's kept stamp is stored with its policy and is still there after the store is reopened", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "studio-kept-restart-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const location = path.join(root, "studio.sqlite");
    const first = await StudioDevStore.open({ location });
    first.policies.set({ runId: "run-queued", createdAt: "2026-01-01T00:00:00.000Z", keptStamp: A });
    first.close();
    const second = await StudioDevStore.open({ location });
    cleanups.push(async () => second.close());
    expect(second.policies.get("run-queued")?.keptStamp).toEqual(A);
  });

});

// K3e (rsi lead decision): a pause Studio refuses to link is forgotten in the child and its run ends refused; the immediate-run stamp is persisted.
describe("K3e: a refused kept pause is forgotten and its run ends refused", () => {
  it("K3E-REFUSED-FORGETS: no stamp under authorization handlers: no thread row, the child forgets the pause once, the run is failed refused: kept_pause_unscoped", async () => {
    const f = await serveMode(undefined, true);
    const created = await f.call("POST", "/studio/v1/runs", undefined, { body: { input: { value: "pause" } } });
    const run = await created.json() as { id: string };
    // Let the completion's follow-up (forget, then the run's end) settle.
    for (let index = 0; index < 50 && f.forgotten.length === 0; index += 1) await new Promise((resolve) => setTimeout(resolve, 20));
    expect(f.devStore.threads.get(run.id), "no thread row").toBeUndefined();
    expect(f.forgotten, "forgotten once, by the kept thread's id").toEqual([run.id]);
    let view = await (await f.call("GET", `/studio/v1/runs/${run.id}`, undefined)).json() as { status: string; output?: { error?: string } };
    for (let index = 0; index < 50 && view.status === "waiting"; index += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      view = await (await f.call("GET", `/studio/v1/runs/${run.id}`, undefined)).json() as { status: string; output?: { error?: string } };
    }
    expect(view.status).toBe("failed");
    expect(view.output?.error).toBe("refused: kept_pause_unscoped");
    // The run's own output is the fixed line alone (the steps it already recorded while it waited are unchanged history).
    expect(view.output).toEqual({ error: "refused: kept_pause_unscoped" });
  });

  it("K3E-CONTROLS: a stamped run is not forgotten and stays waiting on its thread; with no handlers the pause is kept as before", async () => {
    const stamped = await serveMode(undefined, true);
    const a = await (await stamped.call("POST", "/studio/v1/runs", undefined, { body: { input: { value: "pause" } }, stamp: A })).json() as { id: string };
    expect(stamped.forgotten).toEqual([]);
    expect(stamped.devStore.threads.get(a.id)).toBeDefined();
    const open = await serveMode(undefined, false);
    const b = await (await open.call("POST", "/studio/v1/runs", undefined, { body: { input: { value: "pause" } } })).json() as { id: string; status: string };
    expect(open.forgotten).toEqual([]);
    expect(b.status).toBe("waiting");
  });

  it("K3E-IMMEDIATE-STAMP-SURVIVES-RESTART: an immediate stamped run stores its stamp at accept; after the store is reopened, linking reads it back and the thread is stamped", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "studio-kept-immediate-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const location = path.join(root, "studio.sqlite");
    const first = await serveMode(undefined, true, location);
    const run = await (await first.call("POST", "/studio/v1/runs", undefined, { body: { input: { value: "pause" } }, stamp: A })).json() as { id: string };
    expect(first.devStore.policies.get(run.id)?.keptStamp, "stored at accept").toEqual(A);
    first.devStore.threads.delete(run.id);
    first.devStore.sqlite.prepare("UPDATE studio_run_links SET thread_id = NULL WHERE run_id = ?").run(run.id);
    await first.shutdown();
    const second = await StudioDevStore.open({ location });
    cleanups.push(async () => second.close());
    expect(second.policies.get(run.id)?.keptStamp).toEqual(A);
    // Completion after a restart passes no stamp of its own: the stored one is used.
    expect(linkKeptPauseThread({ devStore: second, identity: { mode: "serve", deployment: null, authHandlers: true } } as never, run.id, undefined)).toBe(true);
    expect(second.threads.get(run.id)!.metadata).toMatchObject({ ...A, "omega:stamped": ["org", "workspace"] });
  });
});


// K3f (fi-security ACK on fa219cfc): a stateless create's stamp reaches ONLY the kept-pause thread named by that run's own id.
describe("K3f: the createRun stamp reaches only the kept-pause thread of that run", () => {
  it("K3F-STAMP-ONLY-KEPT-PAUSE: a stamped stateless run adds exactly one thread (its own id) and leaves every other thread row as it was; a request cannot name a thread", async () => {
    const f = await serveMode(undefined, true);
    const other = await (await f.call("POST", "/studio/v1/threads", undefined, { body: { metadata: {} }, stamp: OTHER_WORKSPACE })).json() as { id: string };
    const before = JSON.stringify(f.devStore.threads.get(other.id));
    const ids = () => f.devStore.threads.list().map((thread) => thread.id).sort();
    const idsBefore = ids();
    // A stateless run request has no thread field: naming one is refused before anything is written, the stamp included.
    for (const field of ["threadId", "thread_id"]) {
      const named = await f.call("POST", "/studio/v1/runs", undefined, { body: { input: { value: "pause" }, [field]: other.id }, stamp: A });
      expect(named.status, field).toBe(400);
    }
    expect(ids()).toEqual(idsBefore);
    const run = await (await f.call("POST", "/studio/v1/runs", undefined, { body: { input: { value: "pause" } }, stamp: A })).json() as { id: string };
    expect(ids()).toEqual([...idsBefore, run.id].sort());
    expect(f.devStore.threads.get(run.id)!.metadata).toMatchObject({ ...A, "omega:stamped": ["org", "workspace"] });
    expect(JSON.stringify(f.devStore.threads.get(other.id)), "the existing thread is untouched").toBe(before);
    expect(f.devStore.threads.runsOf(other.id)).toEqual([]);
  });

  it("K3F-THREAD-RUN-STAMP-IGNORED: a stamp reaching a run on an existing thread (createThreadRun, plain and stream) never changes that thread's stored stamp", async () => {
    const f = await serveMode(undefined, true);
    const own = await (await f.call("POST", "/studio/v1/threads", undefined, { body: { metadata: {} }, stamp: OTHER_WORKSPACE })).json() as { id: string };
    const stamped = { ...OTHER_WORKSPACE, "omega:stamped": ["org", "workspace"] };
    expect(f.devStore.threads.get(own.id)!.metadata).toEqual(stamped);
    for (const route of ["runs", "runs/stream"]) {
      const response = await f.call("POST", `/studio/v1/threads/${own.id}/${route}`, OTHER_WORKSPACE, { body: { input: { value: "pause" } }, stamp: A });
      expect(response.status, route).toBeLessThan(500);
      await response.text();
      expect(f.devStore.threads.get(own.id)!.metadata, `${route}: stored stamp unchanged`).toEqual(stamped);
    }
    expect(f.devStore.threads.runsOf(own.id).length, "the thread runs did start").toBeGreaterThan(0);
  });
});
