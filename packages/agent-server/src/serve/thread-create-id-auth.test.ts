import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";
import { startAgentServer } from "./agent-server.js";
const cleanups: Array<() => unknown> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });
async function fixture() {
  const scratch = fileURLToPath(new URL("../../.omega/", import.meta.url));
  await mkdir(scratch, { recursive: true });
  const dir = await mkdtemp(path.join(scratch, "create-id-auth-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await cp(fileURLToPath(new URL("../../fixtures/serve-fixture/", import.meta.url)), dir, { recursive: true });
  await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({ entries: [{ id: "greet", kind: "workflow", module: "./entries/greet.ts", export: "workflow" }], auth: { path: "./auth.mjs:auth" } }));
  await writeFile(path.join(dir, "auth.mjs"), `export const auth = {
    authenticate: ({ headers }) => ({ kind: 'user', id: headers['x-fixture-user'] }),
    auth: { '*': request => {
      const user = request.principal.id;
      if (request.operationId === 'createThread') return user === 'denied' ? { allow: false, status: 403 } : user === 'unstamped' ? { allow: true } : { allow: true, metadata: { owner: user } };
      if (request.operationId === 'getThread') {
        (globalThis.__createIdReads ??= []).push(user);
        if (user === 'broken') throw new Error('read policy backend unavailable');
        const target = request.resourceContext;
        if (request.method !== 'GET' || request.resource !== 'threads' || request.action !== 'read' ||
            request.pathname !== '/studio/v1/threads/' + encodeURIComponent(target?.threadId) ||
            target?.kind !== 'thread' || target.state !== 'found') return { allow: false, status: 403, reason: 'Wrong read context' };
        if (user === 'refused' || user === 'hidden') return { allow: false, status: user === 'hidden' ? 404 : 403, reason: 'Private policy text' };
        if (user === 'outside') return { allow: true, filter: { owner: user } };
        if (target.metadata.owner !== user) return { allow: false, status: 404, reason: 'Not owner' };
        return user === 'unfiltered' ? { allow: true } : { allow: true, filter: { owner: user } };
      }
      if (request.operationId === 'listThreads') return { allow: true, filter: { owner: user } };
      return { allow: true };
    } }
  };`);
  const token = "synthetic-create-id-auth-token-0000000000000000";
  const server = await startAgentServer({ projectPath: dir, port: 0, token, storePath: path.join(dir, "runs.sqlite"), env: { ...process.env, OMEGA_RUN_SOURCE: "check" } });
  cleanups.push(() => server.close());
  const call = (user: string, body: unknown, key?: string, headers: Record<string, string> = {}) => fetch(server.url + "/studio/v1/threads", {
    method: "POST", headers: { authorization: `Bearer ${token}`, "x-fixture-user": user, "content-type": "application/json", ...(key ? { "idempotency-key": key } : {}), ...headers }, body: JSON.stringify(body)
  });
  const first = await call("alice", { threadId: "private", metadata: { owner: "bob", secret: "private-content" } });
  expect(first.status).toBe(201);
  const original = await first.json();
  expect(original.metadata).toEqual({ owner: "alice", secret: "private-content", "omega:stamped": ["owner"] });
  return { call, original };
}
it("threads:create preserves stamps and refuses another scoped principal with or without a create stamp", async () => {
  const { call } = await fixture();
  const conflict = await (await call("alice", { threadId: "private", ifExists: "raise" })).text();
  for (const user of ["bob", "unstamped"]) for (const ifExists of ["raise", "do_nothing"]) {
    const refused = await call(user, { threadId: "private", ifExists }, `${user}-${ifExists}`);
    expect(refused.status).toBe(409);
    const text = await refused.text();
    expect(text).toBe(conflict);
    expect(text).not.toMatch(/alice|private-content|metadata|createdAt/);
    expect(JSON.parse(text)).toMatchObject({ error: { code: "thread_exists", details: { threadId: "private" } } });
  }
  expect((await call("denied", { threadId: "private", ifExists: "do_nothing" })).status).toBe(403);
}, 60_000);
it("returns the own visible existing thread to a scoped principal", async () => {
  const { call, original } = await fixture();
  const own = await call("alice", { threadId: "private", ifExists: "do_nothing", metadata: { owner: "bob" } });
  expect(own.status).toBe(200);
  expect(await own.json()).toEqual(original);
}, 60_000);
it("maps refused, hidden and out-of-scope getThread decisions to the same conflict", async () => {
  const { call } = await fixture();
  const expected = await (await call("alice", { threadId: "private", ifExists: "raise" })).text();
  for (const user of ["refused", "hidden", "outside"]) for (const ifExists of ["raise", "do_nothing"]) {
    const response = await call(user, { threadId: "private", ifExists });
    expect(response.status).toBe(409);
    expect(await response.text()).toBe(expected);
  }
}, 60_000);
it("ignores client-supplied authorization scopes and stamps", async () => {
  const { call, original } = await fixture();
  const headers = { "x-omega-thread-scope": JSON.stringify({ owner: "alice" }), "x-omega-thread-stamp": JSON.stringify({ owner: "alice" }) };
  const expected = await (await call("alice", { threadId: "private", ifExists: "raise" })).text();
  const refused = await call("bob", { threadId: "private", ifExists: "do_nothing" }, undefined, headers);
  expect(refused.status).toBe(409);
  expect(await refused.text()).toBe(expected);
  const allowed = await call("alice", { threadId: "private", ifExists: "do_nothing" }, undefined, { "x-omega-thread-scope": JSON.stringify({ owner: "bob" }) });
  expect(allowed.status).toBe(200);
  expect(await allowed.json()).toEqual(original);
}, 60_000);
it("honors an unfiltered getThread allow without deriving permission from the create stamp", async () => {
  const { call } = await fixture();
  const first = await call("unfiltered", { threadId: "unfiltered" });
  expect(first.status).toBe(201);
  const reused = await call("unfiltered", { threadId: "unfiltered", ifExists: "do_nothing" });
  expect(reused.status).toBe(200);
  expect(await reused.json()).toEqual(await first.json());
}, 60_000);
it("replays caller-id creates for the same scoped principal without changing stamps", async () => {
  const { call } = await fixture();
  const body = { threadId: "keyed", metadata: { owner: "forged" } };
  const first = await call("alice", body, "replay");
  expect(first.status).toBe(201);
  const replay = await call("alice", body, "replay");
  expect(replay.status).toBe(201);
  expect(replay.headers.get("idempotent-replayed")).toBe("true");
  expect(await replay.json()).toEqual(await first.json());
}, 60_000);
it("a failing read policy cannot turn ifExists raise into a server error", async () => {
  const { call } = await fixture();
  const conflict = await (await call("alice", { threadId: "private", ifExists: "raise" })).text();
  const raised = await call("broken", { threadId: "private", ifExists: "raise" });
  expect(raised.status).toBe(409);
  expect(await raised.text()).toBe(conflict);
  const implicit = await call("broken", { threadId: "private" });
  expect(implicit.status).toBe(409);
}, 60_000);
it("an invalid key is refused before thread-dependent work, and a failing read policy never leaks or fails", async () => {
  const { call } = await fixture();
  const missing = await call("broken", { threadId: "no-such-thread", ifExists: "do_nothing" }, "bad key with spaces");
  const existing = await call("broken", { threadId: "private", ifExists: "do_nothing" }, "bad key with spaces");
  expect(missing.status).toBe(400);
  expect(existing.status).toBe(400);
  expect(await existing.text()).toBe(await missing.text());
  const conflict = await (await call("alice", { threadId: "private", ifExists: "raise" })).text();
  const kept = await call("broken", { threadId: "private", ifExists: "do_nothing" });
  expect(kept.status).toBe(409);
  const text = await kept.text();
  expect(text).toBe(conflict);
  expect(text).not.toMatch(/backend/); // the policy threw "read policy backend unavailable"; the normal 409 text is identical to conflict
}, 60_000);
it("a bad key is refused before the existing-thread read decision is asked", async () => {
  const { call } = await fixture();
  const reads = () => ((globalThis as { __createIdReads?: string[] }).__createIdReads ?? []).filter(user => user === "reader");
  const before = reads().length;
  const refused = await call("reader", { threadId: "private", ifExists: "do_nothing" }, "bad key with spaces");
  expect(refused.status).toBe(400);
  expect(reads().length).toBe(before);
  // Control: the same request with a valid key does ask the read decision for the existing thread.
  await call("reader", { threadId: "private", ifExists: "do_nothing" }, "good-key");
  expect(reads().length).toBe(before + 1);
}, 60_000);
