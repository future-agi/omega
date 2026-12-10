// Real front, persisted thread metadata and Studio's annotation queue routes: a caller whose runs decision carries a filter
// only ever sees runs inside it, through every queue route, and nothing says another run exists.
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { StudioDevStore } from "@omega/studio";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startAgentServer } from "./agent-server.js";
import { serveActionOf } from "./auth/actions.js";
import { authKeyValid } from "./auth/python-auth.js";
import { startsRun } from "./front-server.js";
import * as proxy from "./proxy.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture/", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega/", import.meta.url));
const TOKEN = "e".repeat(43), at = "2026-01-01T00:00:00.000Z";
const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { vi.restoreAllMocks(); for (const close of cleanups.splice(0).reverse()) await close(); });

// A filter handler, wrapped the way startLangGraphAuth wraps a LangGraph worker's answer: each user is scoped to their own threads' runs.
const FILTER = `
  import { applyLangGraphFilter } from ${JSON.stringify(new URL("./auth/langgraph-auth.js", import.meta.url).href)};
  export const auth = {
    authenticate: ({ headers }) => ({ kind: 'user', id: headers['x-fixture-user'] }),
    auth: { '*': request => request.principal.id === 'admin' ? { allow: true }
      : request.operationId === 'createAnnotationQueue' ? { allow: true, filter: { owner: request.principal.id }, metadata: { owner: request.principal.id } }
      : applyLangGraphFilter(request, { allow: true, filter: { owner: request.principal.id } }) }
  };
`;
// A handler for the new resource: only admins write or delete queues (deleting a queue is the delete action).
const WRITE_GATE = `
  const admins = request => request.principal.id === 'admin' ? { allow: true } : { allow: false, status: 403, reason: 'Admins only' };
  export const auth = {
    authenticate: ({ headers }) => ({ kind: 'user', id: headers['x-fixture-user'] }),
    auth: { 'annotationQueues:write': admins, 'annotationQueues:delete': admins }
  };
`;

async function fixture(source: string) {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "annotation-queue-scope-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await cp(FIXTURE, dir, { recursive: true });
  await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({
    entries: [{ id: "greet", kind: "workflow", module: "./entries/greet.ts", export: "workflow" }], auth: { path: "./auth.mjs:auth" }
  }));
  await writeFile(path.join(dir, "auth.mjs"), source);
  const storePath = path.join(dir, "runs.sqlite");
  const seed = await StudioDevStore.open({ location: storePath });
  const workflow = { id: "flow", name: "Flow", nodes: [{ id: "input", kind: "input" as const }], edges: [] };
  for (const [thread, owner, run] of [["thread-a", "alice", "run-a"], ["thread-b", "bob", "run-b"]] as const) {
    seed.threads.create({ id: thread, entryId: "greet", name: thread, metadata: { owner, "omega:stamped": ["owner"] }, createdAt: at, updatedAt: at });
    seed.threads.link({ runId: run, threadId: thread, entryId: "greet", createdAt: at });
    seed.index.start({
      id: run, workflowId: "flow", traceId: "4bf92f3577b34da6a3ce929d0e0e4736", executionId: run, createdAt: at, startedAt: at,
      workflow, input: { input: "hi" }, steps: [], checkpoints: []
    }, { pid: process.pid, server: "seed", attempt: `${run}-1` });
  }
  seed.close();
  const server = await startAgentServer({ projectPath: dir, port: 0, token: TOKEN, storePath, env: { ...process.env, OMEGA_RUN_SOURCE: "check" } });
  cleanups.push(() => server.close());
  const call = (user: string, method: string, suffix: string, body?: unknown) => fetch(`${server.url}/studio/v1/annotation-queues${suffix}`, {
    method, headers: { "content-type": "application/json", "x-fixture-user": user }, ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  const ok = async (user: string, method: string, suffix: string, body?: unknown, status = 200): Promise<any> => {
    const response = await call(user, method, suffix, body);
    const text = await response.text();
    expect(response.status, `${user} ${method} ${suffix} ${text}`).toBe(status);
    return text === "" ? {} : JSON.parse(text);
  };
  const queue = async (user = "admin") => (await ok(user, "POST", "", { name: `Review ${user}` }, 201)).queue.id as string;
  const items = async (queueId: string) => (await ok("admin", "GET", `/${queueId}/items`)).items as Array<{ id: string }>;
  return { call, ok, queue, items };
}

describe("a LangGraph filter scopes every annotation queue route to the caller's runs", () => {
  it("adds only in-scope runs, reporting the rest as not found, and lists only in-scope items with null counts", async () => {
    const f = await fixture(FILTER);
    const queues = { alice: await f.queue("alice"), bob: await f.queue("bob") };
    expect(await f.ok("alice", "POST", `/${queues.alice}/items`, { runIds: ["run-a", "run-b"] }))
      .toEqual({ protocol: "studio-annotation-queue/1", added: 1, skipped: [{ runId: "run-b", reason: "not_found" }] });
    expect(await f.ok("bob", "POST", `/${queues.bob}/items`, { runIds: ["run-a", "run-b"] }))
      .toEqual({ protocol: "studio-annotation-queue/1", added: 1, skipped: [{ runId: "run-a", reason: "not_found" }] });
    for (const [user, own, other] of [["alice", "run-a", "run-b"], ["bob", "run-b", "run-a"]] as const) {
      const queue = queues[user];
      const listed = JSON.stringify(await f.ok(user, "GET", `/${queue}/items`));
      expect(listed).toContain(own);
      expect(listed).not.toContain(other);
      expect((await f.ok(user, "GET", `/${queue}`)).queue.counts).toBeNull();
      expect((await f.ok(user, "GET", "")).items[0].counts).toBeNull();
    }
    expect((await f.ok("admin", "GET", `/${queues.alice}`)).queue.counts).toEqual({ pending: 1, done: 0 });
  }, 60_000);

  it("claims only an in-scope item, and answers 204 when only another user's runs are pending", async () => {
    const f = await fixture(FILTER);
    const queue = await f.queue("alice");
    await f.ok("admin", "POST", `/${queue}/items`, { runIds: ["run-b"] });
    const none = await f.call("alice", "POST", `/${queue}/next`);
    expect(none.status).toBe(204);
    expect(await none.text()).toBe("");
    await f.ok("admin", "POST", `/${queue}/items`, { runIds: ["run-a"] });
    const claimed = await f.ok("alice", "POST", `/${queue}/next`);
    expect(claimed).toMatchObject({ item: { runId: "run-a" }, run: { id: "run-a" } });
    expect(JSON.stringify(claimed)).not.toContain("run-b");
  }, 60_000);

  it("answers 404 item_not_found for a review or removal of an out-of-scope item, and the item stays pending with no feedback", async () => {
    const f = await fixture(FILTER);
    const queue = await f.queue("alice");
    await f.ok("admin", "POST", `/${queue}/items`, { runIds: ["run-b"] });
    const [item] = await f.items(queue);
    for (const [method, suffix, body] of [["POST", `/${queue}/items/${item!.id}/review`, { feedback: [{ key: "thumbs", value: true }] }], ["DELETE", `/${queue}/items/${item!.id}`, undefined]] as const) {
      const denied = await f.call("alice", method, suffix, body);
      expect(denied.status).toBe(404);
      const text = await denied.text();
      expect(JSON.parse(text)).toMatchObject({ error: { code: "item_not_found" } });
      expect(text).not.toContain("run-b");
    }
    expect((await f.ok("admin", "GET", `/${queue}/items?status=pending`)).items.map((entry: { id: string }) => entry.id)).toEqual([item!.id]);
    const feedback = await fetch(`${(await f.call("admin", "GET", "")).url.split("/studio")[0]}/studio/v1/runs/run-b/feedback`, { headers: { "x-fixture-user": "bob" } });
    expect((await feedback.json() as { feedback: unknown[] }).feedback).toEqual([]);
    const reviewed = await f.ok("admin", "POST", `/${queue}/items/${item!.id}/review`, { feedback: [{ key: "thumbs", value: true }] });
    expect(reviewed.item).toMatchObject({ status: "done", runId: "run-b" });
  }, 60_000);
});

describe("annotation queue authorization", () => {
  it("classifies every queue operation under annotationQueues read or write, and deleting a queue as delete", () => {
    for (const operationId of ["listAnnotationQueues", "getAnnotationQueue", "listAnnotationQueueItems"]) expect(serveActionOf(operationId)).toEqual({ resource: "annotationQueues", action: "read" });
    expect(serveActionOf("deleteAnnotationQueue")).toEqual({ resource: "annotationQueues", action: "delete" });
    for (const operationId of ["createAnnotationQueue", "addAnnotationQueueItems", "claimAnnotationQueueItem", "reviewAnnotationQueueItem", "removeAnnotationQueueItem"]) {
      expect(serveActionOf(operationId)).toEqual({ resource: "annotationQueues", action: "write" });
    }
    expect(startsRun("POST", "/studio/v1/annotation-queues/q/next")).toBe(false);
  });

  it("accepts annotationQueues handler keys for read, write and delete only, and no other resource takes write", () => {
    for (const key of ["annotationQueues", "annotationQueues:read", "annotationQueues:write", "annotationQueues:delete"]) expect(authKeyValid(key), key).toBe(true);
    for (const key of ["annotationQueues:create", "annotationQueues:update", "runs:write", "datasets:write", "threads:write", "annotationQueues:read:x"]) expect(authKeyValid(key), key).toBe(false);
    for (const key of ["runs:update", "runs", "*"]) expect(authKeyValid(key), key).toBe(true);
  });

  it("asks the annotationQueues:write handler before forwarding a write, and reads pass without it", async () => {
    const f = await fixture(WRITE_GATE);
    const forward = vi.spyOn(proxy, "forwardRequest");
    const denied = await f.call("alice", "POST", "", { name: "Nope" });
    expect(denied.status).toBe(403);
    await denied.text();
    expect(forward).not.toHaveBeenCalled();
    const queue = await f.queue("admin");
    expect((await f.ok("alice", "GET", `/${queue}`)).queue.id).toBe(queue);
    expect((await f.call("alice", "POST", `/${queue}/next`)).status).toBe(403);
    expect((await f.call("alice", "DELETE", `/${queue}?force=true`)).status).toBe(403);
    expect((await f.ok("admin", "GET", "")).items).toHaveLength(1);
  }, 60_000);
});
