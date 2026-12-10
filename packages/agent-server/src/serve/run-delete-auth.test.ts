// Native owner policy, deterministic local worker, real HTTP and persisted SQLite.
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { importUserModule, StudioDevStore } from "@omega/studio";
import { afterEach, expect, it, vi } from "vitest";
import { startAgentServer } from "./agent-server.js";
import { SERVE_ACTION_TABLE } from "./auth/actions.js";
import * as proxy from "./proxy.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture/", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega/", import.meta.url));
const TOKEN = "synthetic-run-delete-deployment-token-00000000";
const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { vi.restoreAllMocks(); for (const close of cleanups.splice(0).reverse()) await close(); });
async function fixture() {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "run-delete-auth-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await cp(FIXTURE, dir, { recursive: true });
  await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({
    entries: [{ id: "greet", kind: "workflow", module: "./entries/greet.ts", export: "workflow" }], auth: { path: "./auth.mjs:auth" }
  }));
  await writeFile(path.join(dir, "auth.mjs"), `
    export const seen = [];
    export const policy = { status: 403 };
    export const auth = {
      authenticate: ({ headers }) => ({ kind: 'user', id: headers['x-fixture-user'] === 'bob' ? 'bob' : 'alice' }),
      auth: { '*': request => {
        seen.push(request);
        const c = request.resourceContext;
        if (!c || c.kind === 'unsupported') return { allow: true };
        return (c.state === 'found' || c.state === 'linked') && Object.hasOwn(c.metadata, 'owner') && c.metadata.owner === request.principal.id
          ? { allow: true } : { allow: false, status: policy.status, reason: 'Ownership required' };
      } }
    };
  `);
  const storePath = path.join(dir, "runs.sqlite"), at = "2026-01-01T00:00:00.000Z";
  const seed = await StudioDevStore.open({ location: storePath });
  seed.threads.create({ id: "thread", entryId: "greet", name: "owned", metadata: { owner: "alice" }, createdAt: at, updatedAt: at });
  seed.close();
  const server = await startAgentServer({ projectPath: dir, port: 0, token: TOKEN, storePath, env: { ...process.env, OMEGA_RUN_SOURCE: "check" } });
  cleanups.push(() => server.close());
  const store = await StudioDevStore.open({ location: storePath });
  cleanups.push(() => store.close());
  const { seen, policy } = await importUserModule("./auth.mjs", dir) as { seen: Array<Record<string, any>>; policy: { status: 403 | 404 } };
  const call = (method: string, route: string, body?: unknown, user = "alice", headers: Record<string, string> = {}) => fetch(server.url + route, {
    method, headers: { "x-fixture-user": user, "content-type": "application/json", ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(15_000)
  });
  return { store, call, seen, policy };
}
function snapshot(store: StudioDevStore) {
  return store.sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(row => {
    const name = String(row.name);
    return [name, store.sqlite.prepare(`SELECT * FROM "${name.replaceAll('"', '""')}"`).all().map(value => JSON.stringify(value)).sort()];
  });
}
it("classifies deleteRun as runs:delete", () => {
  expect(SERVE_ACTION_TABLE.deleteRun).toEqual({ resource: "runs", action: "delete" });
});
it("nonowner gets the policy's refusal before forwarding; owner can delete", async () => {
  const f = await fixture();
  const created = await f.call("POST", "/studio/v1/threads/thread/runs", { input: "Ada" });
  expect(created.status).toBe(200);
  const run = await created.json();
  expect(run.status).toBe("succeeded");
  const route = `/studio/v1/runs/${encodeURIComponent(run.id)}`, forward = vi.spyOn(proxy, "forwardRequest");
  for (const status of [403, 404] as const) {
    f.policy.status = status; f.seen.length = 0; forward.mockClear();
    const before = snapshot(f.store);
    const response = await f.call("DELETE", route + "?owner=bob", undefined, "bob");
    expect(response.status).toBe(status);
    expect(await response.json()).toMatchObject({ error: { message: "Ownership required" } });
    expect(forward).not.toHaveBeenCalled();
    expect(snapshot(f.store)).toEqual(before);
    expect(f.seen).toEqual([expect.objectContaining({ operationId: "deleteRun", resource: "runs", action: "delete", principal: { kind: "user", id: "bob" },
      resourceContext: { kind: "run", state: "linked", runId: run.id, threadId: "thread", metadata: { owner: "alice" } } })]);
  }
  f.seen.length = 0; forward.mockClear();
  const response = await f.call("DELETE", route);
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ deleted: run.id });
  expect(forward).toHaveBeenCalledOnce();
  expect(f.seen[0]).toMatchObject({ operationId: "deleteRun", principal: { id: "alice" }, resourceContext: { state: "linked", threadId: "thread" } });
  expect(f.store.index.get(run.id)).toBeUndefined();
  expect(await f.store.runs.get(run.id)).toBeUndefined();
  expect(f.store.threads.get("thread")).toBeDefined();
}, 60_000);
it("replays a keyed owner delete but never authorizes a different owner or reads through deletion provenance", async () => {
  const f = await fixture();
  const run = await (await f.call("POST", "/studio/v1/threads/thread/runs", { input: "Ada" })).json();
  const route = `/studio/v1/runs/${encodeURIComponent(run.id)}`, key = { "idempotency-key": "owner-delete-retry" };
  const first = await f.call("DELETE", route, undefined, "alice", key);
  expect(first.status).toBe(200);
  const retry = await f.call("DELETE", route, undefined, "alice", key);
  expect(retry.status).toBe(200);
  expect(retry.headers.get("idempotent-replayed")).toBe("true");
  expect(retry.headers.get("studio-receipt-id")).toBe(first.headers.get("studio-receipt-id"));
  const forward = vi.spyOn(proxy, "forwardRequest");
  expect((await f.call("DELETE", route, undefined, "bob", key)).status).toBe(403);
  expect((await f.call("GET", route)).status).toBe(403);
  expect(forward).not.toHaveBeenCalled();
  f.store.sqlite.prepare("UPDATE studio_threads SET metadata_json = ? WHERE id = 'thread'").run(JSON.stringify({ owner: "bob" }));
  expect((await f.call("DELETE", route, undefined, "alice", key)).status).toBe(403);
  expect(forward).not.toHaveBeenCalled();
  f.store.sqlite.prepare("UPDATE studio_run_deletions SET expires_at = '2000-01-01T00:00:00.000Z'").run();
  expect((await f.call("DELETE", route, undefined, "bob", key)).status).toBe(403);
  f.store.sqlite.prepare("UPDATE studio_run_deletions SET expires_at = '2999-01-01T00:00:00.000Z'").run();
  f.store.sqlite.prepare("DELETE FROM studio_threads WHERE id = 'thread'").run();
  expect((await f.call("DELETE", route, undefined, "bob", key)).status).toBe(403);
  expect(forward).not.toHaveBeenCalled();
}, 60_000);

it("unbound, orphan, missing and malformed runs fail closed without forwarding or mutation", async () => {
  const f = await fixture();
  const created = await f.call("POST", "/studio/v1/runs", { entry: "greet", input: "Ada" });
  expect(created.status).toBe(200);
  const run = await created.json();
  const at = "2026-01-01T00:00:00.000Z";
  f.store.threads.link({ runId: "orphan", threadId: "gone", entryId: "greet", createdAt: at });
  const forward = vi.spyOn(proxy, "forwardRequest");
  for (const [id, state] of [[run.id, "unbound"], ["orphan", "orphan"], ["missing", "missing"], ["%ZZ", "malformed"]]) {
    f.seen.length = 0; forward.mockClear();
    const before = snapshot(f.store), response = await f.call("DELETE", `/studio/v1/runs/${id}`);
    expect(response.status).toBe(403);
    expect(forward).not.toHaveBeenCalled();
    expect(snapshot(f.store)).toEqual(before);
    if (state === "malformed") expect(f.seen).toEqual([]);
    else expect(f.seen).toEqual([expect.objectContaining({ operationId: "deleteRun", resourceContext: expect.objectContaining({ kind: "run", state }) })]);
  }
  expect(await f.store.runs.get(run.id)).toBeDefined();
}, 60_000);
