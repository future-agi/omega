// Server-stamped thread metadata through the real front, proxy, Studio and SQLite store; no replacement implementation.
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
const TOKEN = "synthetic-thread-stamp-deployment-token-000000000000";
const STAMPED = "omega:stamped";
const at = "2026-01-01T00:00:00.000Z";
const MAX_KEYS = Array.from({ length: 8 }, (_, index) => `k${index}`.padEnd(64, "x"));

// Header identities are deterministic test credentials. The policy stamps the caller as owner on create and copy and
// requires that owner everywhere a persisted resource context is supplied.
const POLICY = `
  export const auth = {
    authenticate: ({ headers }) => ({ kind: 'user', id: typeof headers['x-fixture-user'] === 'string' ? headers['x-fixture-user'] : 'alice' }),
    auth: { '*': request => {
      const user = request.principal.id;
      if (request.operationId === 'createThread' || request.operationId === 'copyThread') {
        if (user === 'plain') return { allow: true };
        if (user === 'bad') return { allow: true, metadata: { owner: 5 } };
        if (user === 'huge') return { allow: true, metadata: Object.fromEntries(Array.from({ length: 9 }, (_, i) => ['k' + i, 'v'])) };
        if (user === 'max') return { allow: true, metadata: Object.fromEntries(${JSON.stringify(MAX_KEYS)}.map(key => [key, 'v'.repeat(256)])) };
        if (user === 'quoted') return { allow: true, metadata: Object.fromEntries(${JSON.stringify(MAX_KEYS)}.map(key => [key, '"'.repeat(256)])) };
        if (user === 'tenant') return { allow: true, metadata: { owner: user, tenant: 'acme' } };
        return { allow: true, metadata: { owner: user } };
      }
      const context = request.resourceContext;
      if (!context || context.kind === 'unsupported') return { allow: true };
      return (context.state === 'found' || context.state === 'linked') && Object.hasOwn(context.metadata, 'owner') && context.metadata.owner === user
        ? { allow: true } : { allow: false, status: 403, reason: 'Ownership required' };
    } }
  };
`;

async function fixture(withPolicy = true) {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "thread-stamp-http-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await cp(FIXTURE, dir, { recursive: true });
  await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({
    entries: [{ id: "greet", kind: "workflow", module: "./entries/greet.ts", export: "workflow" }],
    ...(withPolicy ? { auth: { path: "./auth.mjs:auth" } } : {})
  }));
  if (withPolicy) await writeFile(path.join(dir, "auth.mjs"), POLICY);
  const storePath = path.join(dir, "runs.sqlite");
  // A thread written by a server-internal caller (cron, A2A, MCP) goes straight to the store with no stamp.
  const seed = await StudioDevStore.open({ location: storePath });
  seed.threads.create({ id: "internal", entryId: null, name: "internal", metadata: {}, createdAt: at, updatedAt: at });
  seed.close();
  const server = await startAgentServer({ projectPath: dir, port: 0, token: TOKEN, storePath, env: { ...process.env, OMEGA_RUN_SOURCE: "check" } });
  cleanups.push(() => server.close());
  const call = (method: string, pathname: string, user: string | undefined, body?: unknown, extra: Record<string, string> = {}) => fetch(server.url + pathname, {
    method, headers: { authorization: `Bearer ${TOKEN}`, ...(user === undefined ? {} : { "x-fixture-user": user }),
      ...(body === undefined ? {} : { "content-type": "application/json" }), ...extra },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  const stored = async (id: string) => {
    const store = await StudioDevStore.open({ location: storePath });
    try { return store.threads.get(id); } finally { store.close(); }
  };
  const count = async () => {
    const store = await StudioDevStore.open({ location: storePath });
    try { return store.threads.list().length; } finally { store.close(); }
  };
  return { call, stored, count };
}

it("stamped keys win over caller metadata on create, are recorded under the reserved key, and drive the owner policy", async () => {
  const f = await fixture();
  const created = await f.call("POST", "/studio/v1/threads", "alice", { metadata: { owner: "mallory", note: "kept", [STAMPED]: [] } });
  expect(created.status).toBe(201);
  const thread = await created.json();
  expect(thread.metadata).toEqual({ owner: "alice", note: "kept", [STAMPED]: ["owner"] });
  expect((await f.stored(thread.id))?.metadata).toEqual({ owner: "alice", note: "kept", [STAMPED]: ["owner"] });
  expect((await f.call("GET", `/studio/v1/threads/${thread.id}`, "alice")).status).toBe(200);
  expect((await f.call("GET", `/studio/v1/threads/${thread.id}`, "mallory")).status).toBe(403);
}, 60_000);

it("a client-sent stamp header is never trusted, with or without a stamping decision", async () => {
  const f = await fixture();
  const forged = { "x-omega-thread-stamp": JSON.stringify({ owner: "mallory" }) };
  const plain = await (await f.call("POST", "/studio/v1/threads", "plain", { metadata: { owner: "plain" } }, forged)).json();
  expect(plain.metadata).toEqual({ owner: "plain" });
  const stamped = await (await f.call("POST", "/studio/v1/threads", "alice", { metadata: {} }, forged)).json();
  expect(stamped.metadata).toEqual({ owner: "alice", [STAMPED]: ["owner"] });
}, 60_000);

it("updateThread cannot overwrite or delete stamped keys, whatever the patch replaces", async () => {
  const f = await fixture();
  const { id } = await (await f.call("POST", "/studio/v1/threads", "alice", { metadata: { note: "a" } })).json();
  const emptied = await f.call("PATCH", `/studio/v1/threads/${id}`, "alice", { metadata: {} });
  expect(emptied.status).toBe(200);
  expect((await emptied.json()).metadata).toEqual({ owner: "alice", [STAMPED]: ["owner"] });
  const forged = await f.call("PATCH", `/studio/v1/threads/${id}`, "alice", { metadata: { owner: "mallory", x: 1, [STAMPED]: [] } });
  expect((await forged.json()).metadata).toEqual({ owner: "alice", x: 1, [STAMPED]: ["owner"] });
  const renamed = await f.call("PATCH", `/studio/v1/threads/${id}`, "alice", { name: "renamed" });
  expect((await renamed.json()).metadata).toEqual({ owner: "alice", x: 1, [STAMPED]: ["owner"] });
  expect((await f.stored(id))?.metadata).toEqual({ owner: "alice", x: 1, [STAMPED]: ["owner"] });
  expect((await f.call("GET", `/studio/v1/threads/${id}`, "mallory")).status).toBe(403);
}, 60_000);

it("a copy carries the copier's stamp over the source metadata and keeps the source's stamped keys protected", async () => {
  const f = await fixture();
  const { id } = await (await f.call("POST", "/studio/v1/threads", "alice", { metadata: { tag: "t" } })).json();
  const copied = await f.call("POST", `/studio/v1/threads/${id}/copy`, "bob", {});
  expect(copied.ok).toBe(true);
  const copy = await copied.json();
  const copyId = typeof copy.id === "string" ? copy.id : copy.thread?.id;
  expect(typeof copyId).toBe("string");
  expect((await f.stored(copyId))?.metadata).toEqual({ owner: "bob", tag: "t", [STAMPED]: ["owner"] });
  expect((await f.stored(id))?.metadata).toEqual({ owner: "alice", tag: "t", [STAMPED]: ["owner"] });
  expect((await f.call("GET", `/studio/v1/threads/${copyId}`, "bob")).status).toBe(200);
  expect((await f.call("GET", `/studio/v1/threads/${copyId}`, "alice")).status).toBe(403);
}, 60_000);

it("a stamped copy drops the source's stamped keys the copier's stamp does not replace", async () => {
  const f = await fixture();
  const { id } = await (await f.call("POST", "/studio/v1/threads", "tenant", { metadata: { tag: "t" } })).json();
  expect((await f.stored(id))?.metadata).toEqual({ owner: "tenant", tenant: "acme", tag: "t", [STAMPED]: ["owner", "tenant"] });
  const copy = await (await f.call("POST", `/studio/v1/threads/${id}/copy`, "bob", {})).json();
  expect((await f.stored(copy.id))?.metadata).toEqual({ owner: "bob", tag: "t", [STAMPED]: ["owner"] });
}, 60_000);

it("a stamped create replays for its principal and creates a separately stamped thread for another principal", async () => {
  const f = await fixture();
  const key = { "idempotency-key": "stamp-key-1" };
  const first = await f.call("POST", "/studio/v1/threads", "alice", { metadata: {} }, key);
  expect(first.status).toBe(201);
  const { id } = await first.json();
  const replay = await f.call("POST", "/studio/v1/threads", "alice", { metadata: {} }, key);
  expect((await replay.json()).id).toBe(id);
  const other = await f.call("POST", "/studio/v1/threads", "bob", { metadata: {} }, key);
  expect(other.status).toBe(201);
  const otherThread = await other.json();
  expect(otherThread.id).not.toBe(id);
  expect((await f.stored(otherThread.id))?.metadata).toEqual({ owner: "bob", [STAMPED]: ["owner"] });
  expect((await f.stored(id))?.metadata).toEqual({ owner: "alice", [STAMPED]: ["owner"] });
}, 60_000);

it("an invalid stamping decision fails closed before any thread is created", async () => {
  const f = await fixture();
  const before = await f.count();
  for (const user of ["bad", "huge", "quoted"]) {
    const refused = await f.call("POST", "/studio/v1/threads", user, { metadata: { owner: user } });
    expect(refused.status).toBe(403);
    expect(await refused.text()).not.toContain("owner");
  }
  expect(await f.count()).toBe(before);
}, 60_000);

it("the maximum stamp (8 keys, 64-character keys, 256-character values) travels the proxy header end to end", async () => {
  const f = await fixture();
  const created = await f.call("POST", "/studio/v1/threads", "max", { metadata: { note: "n" } });
  expect(created.status).toBe(201);
  const { id } = await created.json();
  const metadata = (await f.stored(id))?.metadata as Record<string, unknown>;
  for (const key of MAX_KEYS) expect(metadata[key]).toBe("v".repeat(256));
  expect(metadata.note).toBe("n");
  expect(metadata[STAMPED]).toEqual([...MAX_KEYS].sort());
}, 60_000);

it("a thread written by a server-internal caller carries no stamp, so an owner-requiring policy denies it", async () => {
  const f = await fixture();
  expect((await f.stored("internal"))?.metadata).toEqual({});
  for (const user of ["alice", "bob"]) expect((await f.call("GET", "/studio/v1/threads/internal", user)).status).toBe(403);
}, 60_000);

it("with no authorization handler, metadata is stored as sent except the reserved key, and updates replace as before", async () => {
  const f = await fixture(false);
  const created = await f.call("POST", "/studio/v1/threads", undefined, { metadata: { owner: "x", [STAMPED]: ["owner"] } },
    { "x-omega-thread-stamp": JSON.stringify({ owner: "mallory" }) });
  expect(created.status).toBe(201);
  const { id, metadata } = await created.json();
  expect(metadata).toEqual({ owner: "x" });
  const replaced = await f.call("PATCH", `/studio/v1/threads/${id}`, undefined, { metadata: { other: 1 } });
  expect((await replaced.json()).metadata).toEqual({ other: 1 });
}, 60_000);
