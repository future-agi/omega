// Authorization-scoped thread lists through the real front, proxy, Studio and SQLite store; no replacement implementation.
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { StudioDevStore } from "@omega/studio";
import { afterEach, expect, it } from "vitest";
import { startAgentServer } from "./agent-server.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture/", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega/", import.meta.url));
const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });
const TOKEN = "synthetic-thread-scope-deployment-token-0000000000000";
const at = "2026-01-01T00:00:00.000Z";

// Header identities are deterministic test credentials. The policy stamps the caller as owner on create and scopes
// every thread list to the caller's own threads.
const POLICY = `
  export const auth = {
    authenticate: ({ headers }) => ({ kind: 'user', id: typeof headers['x-fixture-user'] === 'string' ? headers['x-fixture-user'] : 'alice' }),
    auth: { '*': request => {
      const user = request.principal.id;
      if (request.operationId === 'createThread') return { allow: true, metadata: { owner: user } };
      if (request.operationId === 'listThreads') {
        if (user === 'plain') return { allow: true };
        if (user === 'bad') return { allow: true, filter: { owner: 5 } };
        if (user === 'huge') return { allow: true, filter: Object.fromEntries(Array.from({ length: 9 }, (_, i) => ['k' + i, 'v'])) };
        return { allow: true, filter: { owner: user } };
      }
      return { allow: true };
    } }
  };
`;

async function fixture(withPolicy = true) {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "thread-scope-http-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await cp(FIXTURE, dir, { recursive: true });
  await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({
    entries: [{ id: "greet", kind: "workflow", module: "./entries/greet.ts", export: "workflow" }],
    ...(withPolicy ? { auth: { path: "./auth.mjs:auth" } } : {})
  }));
  if (withPolicy) await writeFile(path.join(dir, "auth.mjs"), POLICY);
  const storePath = path.join(dir, "runs.sqlite");
  const seed = await StudioDevStore.open({ location: storePath });
  // A thread with no owner, written by a server-internal caller.
  seed.threads.create({ id: "internal", entryId: null, name: "internal", metadata: {}, createdAt: at, updatedAt: at });
  // A caller-set, unstamped owner value: it must never place this thread in that owner's scoped list.
  seed.threads.create({ id: "planted", entryId: null, name: "planted", metadata: { owner: "alice" }, createdAt: at, updatedAt: at });
  seed.close();
  const server = await startAgentServer({ projectPath: dir, port: 0, token: TOKEN, storePath, env: { ...process.env, OMEGA_RUN_SOURCE: "check" } });
  cleanups.push(() => server.close());
  const call = (method: string, pathname: string, user: string | undefined, body?: unknown, extra: Record<string, string> = {}) => fetch(server.url + pathname, {
    method, headers: { authorization: `Bearer ${TOKEN}`, ...(user === undefined ? {} : { "x-fixture-user": user }),
      ...(body === undefined ? {} : { "content-type": "application/json" }), ...extra },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  const list = async (user: string | undefined, query = "", extra: Record<string, string> = {}) => {
    const response = await call("GET", `/studio/v1/threads${query}`, user, undefined, extra);
    return { status: response.status, body: response.ok ? await response.json() as { threads: Array<{ id: string; metadata: Record<string, unknown> }>; total: number; nextOffset: number | null } : undefined };
  };
  const create = async (user: string | undefined, metadata: Record<string, unknown> = {}) => {
    const response = await call("POST", "/studio/v1/threads", user, { metadata });
    expect(response.status).toBe(201);
    return (await response.json()).id as string;
  };
  return { call, list, create };
}

it("a list decision's filter scopes the thread list to the caller before paging", async () => {
  const f = await fixture();
  const mine = [await f.create("alice"), await f.create("alice")];
  const theirs = await f.create("bob");
  const alice = await f.list("alice");
  expect(alice.status).toBe(200);
  expect(alice.body!.total).toBe(2);
  expect(alice.body!.threads.map(thread => thread.id).sort()).toEqual([...mine].sort());
  expect(alice.body!.threads.every(thread => thread.metadata.owner === "alice")).toBe(true);
  expect(alice.body!.threads.map(thread => thread.id)).not.toContain("planted");
  const bob = await f.list("bob");
  expect(bob.body!.total).toBe(1);
  expect(bob.body!.threads.map(thread => thread.id)).toEqual([theirs]);
}, 60_000);

it("the scope overrides a caller's own metadata query and keeps totals and offsets consistent", async () => {
  const f = await fixture();
  await f.create("alice"); await f.create("alice"); await f.create("bob");
  const asked = await f.list("alice", `?metadata=${encodeURIComponent(JSON.stringify({ owner: "bob" }))}`);
  expect(asked.body!.total).toBe(2);
  expect(asked.body!.threads.every(thread => thread.metadata.owner === "alice")).toBe(true);
  const second = await f.list("alice", "?limit=1&offset=1");
  expect(second.body!.total).toBe(2);
  expect(second.body!.threads).toHaveLength(1);
  expect(second.body!.threads[0]!.metadata.owner).toBe("alice");
  expect(second.body!.nextOffset).toBeNull();
}, 60_000);

it("a client-sent scope header is never trusted", async () => {
  const f = await fixture();
  await f.create("alice"); await f.create("bob");
  const forged = { "x-omega-thread-scope": JSON.stringify({ owner: "bob" }) };
  const alice = await f.list("alice", "", forged);
  expect(alice.body!.threads.every(thread => thread.metadata.owner === "alice")).toBe(true);
  expect(alice.body!.total).toBe(1);
  // A decision without a filter lists everything, and a forged header cannot narrow or widen it.
  const plain = await f.list("plain", "", forged);
  expect(plain.body!.total).toBe(4);
}, 60_000);

it("an invalid list filter fails closed with no list in the body", async () => {
  const f = await fixture();
  await f.create("alice");
  for (const user of ["bad", "huge"]) {
    const refused = await f.call("GET", "/studio/v1/threads", user);
    expect(refused.status).toBe(403);
    expect(await refused.text()).not.toContain("alice");
  }
}, 60_000);

it("with no authorization handler, the list is unscoped as before", async () => {
  const f = await fixture(false);
  await f.create(undefined, { owner: "x" });
  const all = await f.list(undefined, "", { "x-omega-thread-scope": JSON.stringify({ owner: "nobody" }) });
  expect(all.status).toBe(200);
  expect(all.body!.total).toBe(3);
}, 60_000);
