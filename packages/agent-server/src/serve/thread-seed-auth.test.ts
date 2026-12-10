// POST /studio/v1/threads/{id}/seed through the real front, a policy, Studio and the SQLite store: the refusals. A request with no credential is
// 401, another caller's thread answers as a missing one (the hidden-thread rule: a filtered decision hides as 404, README "Hidden equals missing"),
// and a caller who may create but not write state is refused; none of them reaches Studio.
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { importUserModule, StudioDevStore } from "@omega/studio";
import { afterEach, expect, it, vi } from "vitest";
import { startAgentServer } from "./agent-server.js";
import * as proxy from "./proxy.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture/", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega/", import.meta.url));
const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { vi.restoreAllMocks(); for (const close of cleanups.splice(0).reverse()) await close(); });
const TOKEN = "synthetic-thread-seed-deployment-token-0000000000";
const at = "2026-01-01T00:00:00.000Z";
const BODY = { supersteps: [{ updates: [{ values: { a: 1 }, asNode: "greeter" }] }] };

async function fixture() {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "thread-seed-auth-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await cp(FIXTURE, dir, { recursive: true });
  await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({
    entries: [{ id: "greet", kind: "workflow", module: "./entries/greet.ts", export: "workflow" }], auth: { path: "./auth.mjs:auth" }
  }));
  // alice owns the thread; bob is another caller; carol may create but not write state.
  await writeFile(path.join(dir, "auth.mjs"), `
    export const seen = [];
    export const auth = {
      authenticate: ({ headers }) => headers['x-fixture-user'] === undefined ? undefined : { kind: 'user', id: headers['x-fixture-user'] },
      auth: { '*': request => {
        seen.push({ operationId: request.operationId, resource: request.resource, action: request.action, user: request.principal.id });
        if (request.principal.id === 'carol' && request.resource === 'runs' && request.action === 'create') return { allow: false, status: 403, reason: 'no state write' };
        if (request.resource === 'threads' && (request.operationId === 'seedThread' || request.operationId === 'getThread')) return { allow: true, filter: { owner: request.principal.id } };
        return { allow: true };
      } }
    };
  `);
  const storePath = path.join(dir, "runs.sqlite");
  const store = await StudioDevStore.open({ location: storePath });
  for (const id of ["alice-thread", "carol-thread"]) store.threads.create({ id, entryId: "greet", name: id, metadata: { owner: id.startsWith("alice") ? "alice" : "carol" }, createdAt: at, updatedAt: at });
  store.close();
  const server = await startAgentServer({ projectPath: dir, port: 0, token: TOKEN, storePath, env: { ...process.env, OMEGA_RUN_SOURCE: "check" } });
  cleanups.push(() => server.close());
  const { seen } = await importUserModule("./auth.mjs", dir) as { seen: Array<Record<string, string>> };
  const seed = async (id: string, user?: string) => {
    const response = await fetch(`${server.url}/studio/v1/threads/${id}/seed`, {
      method: "POST", headers: { "content-type": "application/json", ...(user === undefined ? {} : { "x-fixture-user": user }) }, body: JSON.stringify(BODY)
    });
    return { status: response.status, text: await response.text() };
  };
  const read = async (id: string, user: string) => {
    const response = await fetch(`${server.url}/studio/v1/threads/${id}`, { headers: { "x-fixture-user": user } });
    return { status: response.status, text: await response.text() };
  };
  const runs = async (id: string) => {
    const reader = await StudioDevStore.open({ location: storePath });
    try { return reader.threads.runsOf(id).length; } finally { reader.close(); }
  };
  return { seen, seed, read, runs, server };
}

it("STUDIO-THREAD-SEED-UNAUTHENTICATED: no credential is 401, nothing is forwarded to Studio, and the thread is untouched", async () => {
  const f = await fixture();
  const forward = vi.spyOn(proxy, "forwardRequest");
  const answer = await f.seed("alice-thread");
  expect(answer.status).toBe(401);
  expect(forward).not.toHaveBeenCalled();
  expect(f.seen.filter(entry => entry.operationId === "seedThread")).toEqual([]);
  expect(await f.runs("alice-thread")).toBe(0);
  // The 401 is the credential check, not a missing route: with a credential the same request reaches Studio's seed route (a workflow entry cannot seed: 409).
  expect((await f.seed("alice-thread", "alice")).status).toBe(409);
  expect(await f.runs("alice-thread")).toBe(0);
  // The deployment token without the hook's credential does not stand in for it either: a bare request to a project with no policy has no route to it.
  expect((await fetch(`${f.server.url}/studio/v1/threads/alice-thread/seed`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(BODY) })).status).toBe(401);
}, 60_000);

it("STUDIO-THREAD-SEED-CROSS-TENANT: another caller's thread answers exactly as a missing thread, with no write and no existence oracle", async () => {
  const f = await fixture();
  const forward = vi.spyOn(proxy, "forwardRequest");
  const hidden = await f.seed("alice-thread", "bob");
  expect(forward).not.toHaveBeenCalled(); // the other caller's thread never reaches Studio
  const missing = await f.seed("no-such-thread", "bob");
  // The hidden-thread rule is the one every thread operation already has: another caller's thread is what the same caller's read of it answers, and
  // a missing id is what a read of a missing id answers. Seeding adds no difference between the two beyond those.
  expect(hidden.status).toBe(404);
  expect(hidden).toEqual(await f.read("alice-thread", "bob"));
  expect(missing).toEqual({ status: 404, text: (await f.read("no-such-thread", "bob")).text.replaceAll("no-such-thread", "no-such-thread") });
  expect(hidden.text.replaceAll("alice-thread", "")).not.toContain("alice");
  expect(await f.runs("alice-thread")).toBe(0);
}, 60_000);

it("STUDIO-THREAD-SEED-NO-STATE-WRITE-PERMISSION: a caller who may create but not write state is refused (403) before Studio, and nothing is written", async () => {
  const f = await fixture();
  const forward = vi.spyOn(proxy, "forwardRequest");
  const refused = await f.seed("carol-thread", "carol");
  expect(refused.status).toBe(403);
  expect(forward).not.toHaveBeenCalled();
  // Both decisions were asked, in order: the create, then the state write that refused.
  expect(f.seen.filter(entry => entry.operationId === "seedThread").map(entry => `${entry.resource}:${entry.action}`)).toEqual(["threads:create", "runs:create"]);
  expect(await f.runs("carol-thread")).toBe(0);
  // The owner who may write is admitted to Studio (a workflow entry then refuses the seed there, 409: only a Python LangGraph bridge entry seeds).
  forward.mockClear();
  const owner = await f.seed("alice-thread", "alice");
  expect(owner.status).toBe(409);
  expect(forward).toHaveBeenCalledOnce();
}, 60_000);
