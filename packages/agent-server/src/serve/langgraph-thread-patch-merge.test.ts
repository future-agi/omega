// PATCH /threads/{id} on the LangGraph wire merges the given metadata into the stored metadata (a shallow merge, a null kept
// as null, as LangGraph does); Studio's own PATCH keeps replacing it. Through the real front, mount, Studio and SQLite store.
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { StudioDevStore } from "@omega/studio";
import { afterEach, describe, expect, it } from "vitest";
import { startAgentServer } from "./agent-server.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture/", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega/", import.meta.url));
const TOKEN = "synthetic-langgraph-patch-merge-token-00000000000";
const STAMPED = "omega:stamped";
const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

// The policy stamps the caller as owner on create and requires that owner wherever a persisted resource context is supplied.
const POLICY = `
  export const auth = {
    authenticate: ({ headers }) => ({ kind: 'user', id: typeof headers['x-fixture-user'] === 'string' ? headers['x-fixture-user'] : 'alice' }),
    auth: { '*': request => {
      const user = request.principal.id;
      if (request.operationId === 'createThread') return { allow: true, metadata: { owner: user } };
      const context = request.resourceContext;
      if (!context || context.kind === 'unsupported') return { allow: true };
      return (context.state === 'found' || context.state === 'linked') && Object.hasOwn(context.metadata, 'owner') && context.metadata.owner === user
        ? { allow: true } : { allow: false, status: 403, reason: 'Ownership required' };
    } }
  };
`;

async function fixture(withPolicy = false) {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "langgraph-patch-merge-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await cp(FIXTURE, dir, { recursive: true });
  if (withPolicy) {
    await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({
      entries: [{ id: "greet", kind: "workflow", module: "./entries/greet.ts", export: "workflow" }], auth: { path: "./auth.mjs:auth" }
    }));
    await writeFile(path.join(dir, "auth.mjs"), POLICY);
  }
  const storePath = path.join(dir, "runs.sqlite");
  const server = await startAgentServer({ projectPath: dir, port: 0, token: TOKEN, storePath, env: { ...process.env, OMEGA_RUN_SOURCE: "check" } });
  cleanups.push(() => server.close());
  const call = async (method: string, route: string, body?: unknown, user?: string) => {
    const response = await fetch(server.url + route, {
      method, headers: { "x-api-key": TOKEN, ...(user === undefined ? {} : { "x-fixture-user": user }), ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(20_000)
    });
    const text = await response.text();
    let json: any;
    try { json = text === "" ? undefined : JSON.parse(text); } catch { json = undefined; }
    return { status: response.status, json };
  };
  const stored = async (id: string) => {
    const store = await StudioDevStore.open({ location: storePath });
    try { return store.threads.get(id); } finally { store.close(); }
  };
  return { call, stored };
}

describe("PATCH /threads/{id} on the LangGraph wire", () => {
  it("merges the given metadata into the thread's metadata", async () => {
    const f = await fixture();
    await f.call("POST", "/threads", { thread_id: "merge-1", metadata: { a: 1 } });
    const patched = await f.call("PATCH", "/threads/merge-1", { metadata: { b: 2 } });
    expect(patched).toMatchObject({ status: 200, json: { thread_id: "merge-1", metadata: { a: 1, b: 2 } } });
    expect((await f.call("GET", "/threads/merge-1")).json.metadata).toEqual({ a: 1, b: 2 });
    expect((await f.stored("merge-1"))?.metadata).toEqual({ a: 1, b: 2 });
    // A key patched again takes the new value; the merge is shallow, as LangGraph's is.
    await f.call("PATCH", "/threads/merge-1", { metadata: { a: { x: 1 } } });
    expect((await f.call("PATCH", "/threads/merge-1", { metadata: { a: { y: 2 } } })).json.metadata).toEqual({ a: { y: 2 }, b: 2 });
  }, 60_000);

  it("keeps a key set to null as null, as LangGraph does, and leaves the metadata alone when none is given", async () => {
    const f = await fixture();
    await f.call("POST", "/threads", { thread_id: "merge-null", metadata: { a: 1, b: 2 } });
    expect((await f.call("PATCH", "/threads/merge-null", { metadata: { a: null } })).json.metadata).toEqual({ a: null, b: 2 });
    expect((await f.stored("merge-null"))?.metadata).toEqual({ a: null, b: 2 });
    expect((await f.call("PATCH", "/threads/merge-null", { metadata: {} })).json.metadata).toEqual({ a: null, b: 2 });
    expect((await f.call("PATCH", "/threads/merge-null", { ttl: { strategy: "delete", ttl: 5 } })).json.metadata).toEqual({ a: null, b: 2 });
  }, 60_000);

  it("keeps both keys when two PATCHes of different keys run at once", async () => {
    const f = await fixture();
    await f.call("POST", "/threads", { thread_id: "merge-race", metadata: { base: true } });
    const keys = Array.from({ length: 12 }, (_, index) => `k${index}`);
    const answers = await Promise.all(keys.map(key => f.call("PATCH", "/threads/merge-race", { metadata: { [key]: key } })));
    expect(answers.map(answer => answer.status)).toEqual(keys.map(() => 200));
    expect((await f.stored("merge-race"))?.metadata).toEqual({ base: true, ...Object.fromEntries(keys.map(key => [key, key])) });
  }, 60_000);

  it("leaves the server-stamped keys unchanged through a merge", async () => {
    const f = await fixture(true);
    await f.call("POST", "/threads", { thread_id: "merge-owned", metadata: { note: "a" } }, "alice");
    const patched = await f.call("PATCH", "/threads/merge-owned", { metadata: { owner: "mallory", b: 2, [STAMPED]: [] } }, "alice");
    expect(patched.status).toBe(200);
    expect(patched.json.metadata).toEqual({ owner: "alice", note: "a", b: 2, [STAMPED]: ["owner"] });
    const removed = await f.call("PATCH", "/threads/merge-owned", { metadata: { owner: null, note: null } }, "alice");
    expect(removed.json.metadata).toEqual({ owner: "alice", note: null, b: 2, [STAMPED]: ["owner"] });
    expect((await f.stored("merge-owned"))?.metadata).toEqual({ owner: "alice", note: null, b: 2, [STAMPED]: ["owner"] });
  }, 60_000);

  it("refuses a caller who may not update the thread, and changes nothing", async () => {
    const f = await fixture(true);
    await f.call("POST", "/threads", { thread_id: "merge-denied", metadata: { note: "a" } }, "alice");
    const before = await f.stored("merge-denied");
    expect((await f.call("PATCH", "/threads/merge-denied", { metadata: { b: 2 } }, "mallory")).status).toBe(403);
    expect((await f.call("PATCH", "/threads/no-such-thread", { metadata: { b: 2 } }, "alice")).status).toBe(403);
    expect(await f.stored("merge-denied")).toEqual(before);
  }, 60_000);
});

it("answers 404 for a missing thread when no policy is set", async () => {
  const f = await fixture();
  expect((await f.call("PATCH", "/threads/no-such-thread", { metadata: { b: 2 } })).status).toBe(404);
}, 60_000);

describe("PATCH /studio/v1/threads/{id}", () => {
  it("keeps replacing the metadata, stamped keys aside", async () => {
    const f = await fixture(true);
    const created = await f.call("POST", "/studio/v1/threads", { metadata: { a: 1, b: 2 } }, "alice");
    const id = created.json.id;
    const replaced = await f.call("PATCH", `/studio/v1/threads/${id}`, { metadata: { c: 3 } }, "alice");
    expect(replaced.json.metadata).toEqual({ owner: "alice", c: 3, [STAMPED]: ["owner"] });
    expect((await f.stored(id))?.metadata).toEqual({ owner: "alice", c: 3, [STAMPED]: ["owner"] });
  }, 60_000);

  it("merges only when the request asks for it", async () => {
    const f = await fixture(true);
    const id = (await f.call("POST", "/studio/v1/threads", { metadata: { a: 1 } }, "alice")).json.id;
    const merged = await f.call("PATCH", `/studio/v1/threads/${id}`, { metadata: { b: 2 }, merge: true }, "alice");
    expect(merged.json.metadata).toEqual({ owner: "alice", a: 1, b: 2, [STAMPED]: ["owner"] });
    expect((await f.call("PATCH", `/studio/v1/threads/${id}`, { metadata: { c: 3 }, merge: false }, "alice")).json.metadata)
      .toEqual({ owner: "alice", c: 3, [STAMPED]: ["owner"] });
    expect((await f.call("PATCH", `/studio/v1/threads/${id}`, { name: "x", merge: true }, "alice")).status).toBe(400);
  }, 60_000);
});
