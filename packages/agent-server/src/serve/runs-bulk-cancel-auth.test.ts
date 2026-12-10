// Real front, owner policy and Studio. Delayed runs remain queued; no provider/network fixtures.
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { StudioDevStore } from "@omega/studio";
import { afterEach, expect, it, vi } from "vitest";
import { startAgentServer } from "./agent-server.js";
import * as proxy from "./proxy.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture/", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega/", import.meta.url));
const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { vi.restoreAllMocks(); for (const close of cleanups.splice(0).reverse()) await close(); });
const TOKEN = "synthetic-bulk-cancel-owner-token-000000000000000000000";
const at = "2026-01-01T00:00:00.000Z";

async function fixture() {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "runs-bulk-cancel-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await cp(FIXTURE, dir, { recursive: true });
  await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({
    entries: [{ id: "greet", kind: "workflow", module: "./entries/greet.ts", export: "workflow" }], auth: { path: "./auth.mjs:auth" }
  }));
  await writeFile(path.join(dir, "auth.mjs"), `
    export const auth = {
      authenticate: ({ headers }) => ({ kind: 'user', id: headers['x-fixture-user'] === 'bob' ? 'bob' : 'alice' }),
      auth: { '*': request => {
        if (request.operationId === 'cancelRuns' && request.principal.id === 'alice') return { allow: true, filter: { owner: 'alice' } };
        const context = request.resourceContext;
        if (!context || context.kind === 'unsupported') return { allow: true };
        return (context.state === 'linked' || context.state === 'found') && context.metadata.owner === request.principal.id
          ? { allow: true } : { allow: false, status: 403, reason: 'Ownership required' };
      } }
    };
  `);
  const storePath = path.join(dir, "runs.sqlite"), seed = await StudioDevStore.open({ location: storePath });
  for (const who of ["alice", "bob"]) seed.threads.create({ id: `thread-${who}`, entryId: "greet", name: who, metadata: { owner: who }, createdAt: at, updatedAt: at });
  seed.close();
  const server = await startAgentServer({ projectPath: dir, port: 0, token: TOKEN, storePath, env: { ...process.env, OMEGA_RUN_SOURCE: "check" } });
  cleanups.push(() => server.close());
  const request = (user: string, route: string, body?: unknown) => fetch(`${server.url}/studio/v1${route}`, {
    method: body === undefined ? "GET" : "POST", headers: { "content-type": "application/json", "x-fixture-user": user, prefer: "respond-async" },
    ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) })
  });
  const create = async (user: string) => {
    const response = await request(user, `/threads/thread-${user}/runs`, { input: "hold", afterSeconds: 60, multitaskStrategy: "enqueue" });
    const body = await response.json(); expect(response.status, JSON.stringify(body)).toBe(202); return body.id as string;
  };
  const a = await create("alice"), b = await create("bob"), b2 = await create("bob");
  return { request, a, b, b2, batch: (user: string, body: unknown) => request(user, "/runs/cancel", body) };
}

it.each(["interrupt", "rollback"] as const)("preflights every id before %s; hidden and missing runs look alike", async action => {
  const f = await fixture(), forward = vi.spyOn(proxy, "forwardRequest");
  for (const [user, owned, hidden] of [["bob", f.b, f.a], ["alice", f.a, f.b]]) {
    for (const id of [hidden!, "missing"]) {
      const response = await f.batch(user!, { runIds: [owned, id], action });
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ error: { code: "not_found", message: `run ${id} was not found` } });
    }
  }
  expect(forward).not.toHaveBeenCalled();
  for (const [user, id] of [["alice", f.a], ["bob", f.b]]) expect(await (await f.request(user!, `/runs/${id}`)).json()).toMatchObject({ status: "queued" });
}, 60_000);

it("forwards an owner's batch exactly once and byte-for-byte, then cancels all selected runs", async () => {
  const f = await fixture(), forward = vi.spyOn(proxy, "forwardRequest");
  const body = ` { "action": "rollback", "runIds": ${JSON.stringify([f.b2, f.b])} }\n`;
  const response = await f.batch("bob", body);
  expect(response.status).toBe(200); expect(await response.json()).toEqual({ cancelled: [f.b2, f.b], skipped: [], control: expect.objectContaining({ schema: "omega.run-control/v1", action: "cancel" }) });
  expect(forward).toHaveBeenCalledTimes(1); expect(forward.mock.calls[0]![2].body?.toString("utf8")).toBe(body);
  expect((await f.request("alice", `/runs/${f.a}`)).status).toBe(200);
}, 60_000);

it("authorizes thread forms as listThreadRuns before forwarding the exact bytes", async () => {
  const f = await fixture(), forward = vi.spyOn(proxy, "forwardRequest");
  expect((await f.batch("bob", { threadId: "thread-alice", status: "all", action: "rollback" })).status).toBe(404);
  expect(forward).not.toHaveBeenCalled();
  const body = ' { "threadId": "thread-bob", "status": "pending" }\n';
  const response = await f.batch("bob", body);
  expect(response.status).toBe(200); expect(await response.json()).toEqual({ cancelled: [f.b2, f.b], skipped: [], control: expect.objectContaining({ schema: "omega.run-control/v1", action: "cancel" }) });
  expect(forward).toHaveBeenCalledTimes(1); expect(forward.mock.calls[0]![2].body?.toString("utf8")).toBe(body);
  expect(await (await f.request("alice", `/runs/${f.a}`)).json()).toMatchObject({ status: "queued" });
}, 60_000);

it("refuses malformed forms and bounded bodies before any forwarding or cancellation", async () => {
  const f = await fixture(), forward = vi.spyOn(proxy, "forwardRequest");
  for (const body of ["{", null, [], {}, { runIds: [] }, { runIds: [f.b, f.b] }, { runIds: [f.b, null] },
    { runIds: [f.b], action: "bad" }, { runIds: [f.b], threadId: "thread-bob", status: "all" },
    { runIds: [f.b], extra: 1 }, { runIds: [f.b], status: "all" }, { threadId: "thread-bob" },
    { threadId: "thread-bob", status: "all", extra: 1 }, { runIds: Array.from({ length: 101 }, (_, i) => String(i)) }]) {
    const response = await f.batch("bob", body === null ? "null" : body);
    expect(response.status, JSON.stringify(body)).toBe(400);
    if (body !== "{") expect(await response.json()).toMatchObject({ error: { code: "invalid_request", details: { path: expect.any(String) } } });
  }
  expect((await f.batch("bob", " ".repeat(1024 * 1024 + 1))).status).toBe(413);
  expect(forward).not.toHaveBeenCalled();
  expect(await (await f.request("bob", `/runs/${f.b}`)).json()).toMatchObject({ status: "queued" });
}, 60_000);

it("forwards the cancel wait query to Studio: a bad value is refused there (400 naming wait), wait=false on a queued run answers 200 cancelled", async () => {
  const f = await fixture();
  const cancel = (id: string, query: string) => f.request("bob", `/runs/${id}/cancel${query}`, {});
  const bad = await cancel(f.b, "?wait=maybe");
  expect(bad.status).toBe(400);
  expect(JSON.stringify(await bad.json())).toContain("wait");
  const repeated = await cancel(f.b, "?wait=true&wait=false");
  expect(repeated.status).toBe(400);
  const response = await cancel(f.b, "?wait=false");
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ id: f.b, status: "cancelled" });
}, 60_000);
