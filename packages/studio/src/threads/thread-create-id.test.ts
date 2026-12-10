import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { withStudioToken } from "@omega/studio-protocol";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { tombstoneOmegaAgentThread } from "../chat/omega-agent-sessions.js";

const cleanups: Array<() => unknown> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });
async function fixture(serve = false) {
  const scratch = fileURLToPath(new URL("../../.omega/", import.meta.url));
  await mkdir(scratch, { recursive: true });
  const dir = await mkdtemp(path.join(scratch, "create-id-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const store = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  cleanups.push(() => store.close());
  const server = await startStudioServer({ devStore: store, ...(serve ? { identity: { mode: "serve" as const, deployment: null, authHandlers: true } } : {}), project: { root: dir, name: "create-id", source: "manifest", entries: [], secretValues: [] } });
  cleanups.push(() => server.close());
  const call = (body: unknown, key?: string, headers: Record<string, string> = {}) => fetch(server.url + "/studio/v1/threads", withStudioToken(server.token, {
    method: "POST", headers: { "content-type": "application/json", ...(key ? { "idempotency-key": key } : {}), ...headers }, body: JSON.stringify(body)
  }));
  return { store, server, call };
}
it("uses trusted read scope for existing views and replay, and refuses missing scope", async () => {
  const { call } = await fixture(true);
  const alice = { "x-omega-thread-stamp": JSON.stringify({ owner: "alice" }), "x-omega-thread-scope": JSON.stringify({ owner: "alice" }) };
  const bob = { "x-omega-thread-scope": JSON.stringify({ owner: "bob" }) };
  const body = { threadId: "scoped", metadata: { owner: "forged" } };
  const first = await call(body, "scoped-key", alice);
  expect(first.status).toBe(201);
  const original = await first.json();
  expect(original.metadata).toEqual({ owner: "alice", "omega:stamped": ["owner"] });
  expect((await call(body, "scoped-key", alice)).status).toBe(201);
  const existing = await call({ threadId: "scoped", ifExists: "do_nothing" }, undefined, alice);
  expect(existing.status).toBe(200);
  expect(await existing.json()).toEqual(original);
  for (const headers of [bob, {}, { "x-omega-thread-stamp": alice["x-omega-thread-stamp"] }]) {
    const refused = await call({ threadId: "scoped", ifExists: "do_nothing" }, undefined, headers);
    expect(refused.status).toBe(409);
    expect(await refused.text()).not.toMatch(/alice|metadata/);
  }
  // A valid replay key is not itself permission to disclose a view under a different read scope.
  expect((await call(body, "scoped-key", { ...alice, ...bob })).status).toBe(409);
});
it("creates the chosen id, defaults to raise, and do_nothing preserves every stored field", async () => {
  const { call, store } = await fixture();
  const body = { threadId: "chosen_1:A.b", name: "original", metadata: { secret: "kept" }, ttl: { strategy: "delete", ttlMinutes: 10 } };
  const first = await call(body);
  expect(first.status).toBe(201);
  const thread = await first.json();
  expect(thread.id).toBe(body.threadId);
  expect(first.headers.get("location")).toBe("/studio/v1/threads/chosen_1%3AA.b");
  const saved = store.threads.get(body.threadId);
  for (const ifExists of [undefined, "raise"]) {
    const conflict = await call({ threadId: body.threadId, ifExists });
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toMatchObject({ error: { code: "thread_exists", details: { threadId: body.threadId } } });
  }
  const existing = await call({ threadId: body.threadId, ifExists: "do_nothing", name: "ignored", metadata: {}, model: "missing-model", ttl: { strategy: "delete", ttlMinutes: 1 } });
  expect(existing.status).toBe(200);
  expect(await existing.json()).toEqual(thread);
  expect(store.threads.get(body.threadId)).toEqual(saved);
});
it("replays both 201 and 200 with Idempotency-Key and fingerprints the body", async () => {
  const { call, store } = await fixture();
  for (const [ifExists, status] of [["raise", 201], ["do_nothing", 200]] as const) {
    const body = { threadId: "replay", ifExists };
    const key = `key-${ifExists}`;
    const first = await call(body, key);
    expect(first.status).toBe(status);
    const replay = await call(body, key);
    expect(replay.status).toBe(status);
    expect(replay.headers.get("idempotent-replayed")).toBe("true");
    expect(await replay.json()).toEqual(await first.json());
    expect((await call({ ...body, name: "changed" }, key)).status).toBe(422);
  }
  expect(store.threads.list()).toHaveLength(1);
});
it("refuses revoked deleted ids for either policy and abandons failed keys", async () => {
  const { call, store } = await fixture();
  tombstoneOmegaAgentThread(store, "revoked", "agent-workflow");
  for (const ifExists of ["raise", "do_nothing"]) {
    const refused = await call({ threadId: "revoked", ifExists }, "failed-key");
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ error: { code: "thread_exists", details: { threadId: "revoked" } } });
  }
  expect(store.threads.get("revoked")).toBeUndefined();
  expect((await call({ threadId: "fresh" }, "failed-key")).status).toBe(201);
});
it("rejects malformed create options with sanitized field errors and still generates ids", async () => {
  const { call } = await fixture();
  for (const [body, field] of [[{ threadId: "secret/bad" }, "threadId"], [{ threadId: "ok", ifExists: "secret-policy" }, "ifExists"], [{ ifExists: "raise" }, "ifExists"]] as const) {
    const response = await call(body);
    expect(response.status).toBe(400);
    const text = await response.text();
    expect(text).not.toContain("secret");
    expect(JSON.parse(text)).toMatchObject({ error: { code: "invalid_request", details: { field } } });
  }
  const generated = await call({});
  expect(generated.status).toBe(201);
  expect((await generated.json()).id).toMatch(/^thread/);
});
it("never re-creates a caller id after its thread was deleted or pruned, for either ifExists", async () => {
  const { server, call } = await fixture();
  const send = (method: string, pathname: string, body?: unknown) => fetch(server.url + pathname, withStudioToken(server.token, {
    method, headers: { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) })
  }));
  expect((await call({ threadId: "chosen" })).status).toBe(201);
  expect((await send("DELETE", "/studio/v1/threads/chosen")).status).toBe(200);
  const raised = await call({ threadId: "chosen" });
  const kept = await call({ threadId: "chosen", ifExists: "do_nothing" });
  expect(raised.status).toBe(409);
  expect(kept.status).toBe(409);
  expect(await kept.text()).toBe(await raised.text());
  expect((await send("GET", "/studio/v1/threads/chosen")).status).toBe(404);

  expect((await call({ threadId: "pruned" })).status).toBe(201);
  const pruned = await send("POST", "/studio/v1/threads/prune", { threadIds: ["pruned"] });
  expect(pruned.status).toBe(200);
  expect((await pruned.json()).prunedCount).toBe(1);
  expect((await call({ threadId: "pruned", ifExists: "do_nothing" })).status).toBe(409);

  // Generated ids are unaffected.
  expect((await call({})).status).toBe(201);
});
