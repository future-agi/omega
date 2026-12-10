// Importing a thread under omega serve through the real front, proxy, Studio and SQLite store: stamped for the importer,
// refused before any write on an invalid stamp, and never trusting a client-sent stamp header.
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

// The policy stamps the caller as owner on an import as on a create or copy, and requires that owner everywhere else.
const POLICY = `
  export const auth = {
    authenticate: ({ headers }) => ({ kind: 'user', id: typeof headers['x-fixture-user'] === 'string' ? headers['x-fixture-user'] : 'alice' }),
    auth: { '*': request => {
      const user = request.principal.id;
      // An import also asks runs:create on the same request (the power updateThreadState gates); record who is asked.
      if (request.operationId === 'importThread' && request.resource === 'runs') {
        return user === 'norun' ? { allow: false, status: 403, reason: 'Runs refused' } : { allow: true, metadata: { owner: 'ignored' } };
      }
      if (request.operationId === 'importThread' && user === 'nothread') return { allow: false, status: 403, reason: 'Threads refused' };
      if (request.operationId === 'createThread' || request.operationId === 'copyThread' || request.operationId === 'importThread') {
        if (user === 'plain') return { allow: true };
        if (user === 'bad') return { allow: true, metadata: { owner: 5 } };
        return { allow: true, metadata: { owner: user } };
      }
      const context = request.resourceContext;
      if (!context || context.kind === 'unsupported') return { allow: true };
      return (context.state === 'found' || context.state === 'linked') && Object.hasOwn(context.metadata, 'owner') && context.metadata.owner === user
        ? { allow: true } : { allow: false, status: 403, reason: 'Ownership required' };
    } }
  };
`;

async function fixture() {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "thread-import-http-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await cp(FIXTURE, dir, { recursive: true });
  await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({
    entries: [{ id: "greet", kind: "workflow", module: "./entries/greet.ts", export: "workflow" }],
    auth: { path: "./auth.mjs:auth" }
  }));
  await writeFile(path.join(dir, "auth.mjs"), POLICY);
  const storePath = path.join(dir, "runs.sqlite");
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
  const runsTotal = async () => ((await (await call("GET", "/studio/v1/runs", "alice")).json()) as { total: number }).total;
  return { call, stored, count, runsTotal };
}

const importBody = () => ({
  entryId: "greet", name: "From staging", source: { url: "https://staging.example.test", threadId: "t_src" },
  runs: [{ runId: "r_src", checkpoints: [{
    id: "cp1", phase: "finished", superstep: 0, createdAt: new Date().toISOString(), completedNodeIds: [], scheduledNodeIds: [],
    matchedEdgeIds: [], nextNodeIds: [], state: {}
  }] }]
});

it("omega serve imports a thread from another deployment and stamps it for the importer", async () => {
  const f = await fixture();
  const imported = await f.call("POST", "/studio/v1/threads/import", "alice", importBody());
  expect(imported.status).toBe(201);
  const thread = await imported.json();
  expect(thread.metadata).toEqual({ owner: "alice", [STAMPED]: ["owner"] });
  expect((await f.stored(thread.id))?.metadata).toEqual({ owner: "alice", [STAMPED]: ["owner"] });
  expect((await f.call("GET", `/studio/v1/threads/${thread.id}`, "alice")).status).toBe(200);
  expect((await f.call("GET", `/studio/v1/threads/${thread.id}`, "mallory")).status).toBe(403);
  const history = await f.call("GET", `/studio/v1/threads/${thread.id}/history`, "alice");
  expect(history.status).toBe(200);
  expect(JSON.stringify(await history.json())).toContain("cp1");
}, 60_000);

it("an invalid import stamp fails closed before any thread or run is written", async () => {
  const f = await fixture();
  const threads = await f.count(), runs = await f.runsTotal();
  const refused = await f.call("POST", "/studio/v1/threads/import", "bad", importBody());
  expect(refused.status).toBe(403);
  // The same answer a bad create stamp gets; it names nothing of the stamp.
  expect(((await refused.json()) as { error: { message: string } }).error.message).toBe("Resource authorization unavailable.");
  expect(await f.count()).toBe(threads);
  expect(await f.runsTotal()).toBe(runs);
}, 60_000);

it("a client-sent stamp header on an import is never trusted", async () => {
  const f = await fixture();
  const forged = { "x-omega-thread-stamp": JSON.stringify({ owner: "mallory" }) };
  const imported = await f.call("POST", "/studio/v1/threads/import", "plain", importBody(), forged);
  expect(imported.status).toBe(201);
  expect((await imported.json()).metadata).toEqual({});
}, 60_000);

it("an import is refused when threads:create allows but runs:create refuses, and no record is written", async () => {
  const f = await fixture();
  const threads = await f.count(), runs = await f.runsTotal();
  const refused = await f.call("POST", "/studio/v1/threads/import", "norun", importBody());
  expect(refused.status).toBe(403);
  expect(JSON.stringify(await refused.json())).toContain("Runs refused");
  expect(await f.count()).toBe(threads);
  expect(await f.runsTotal()).toBe(runs);
}, 60_000);

it("an import is refused when threads:create refuses (runs:create not consulted or irrelevant), and no record is written", async () => {
  const f = await fixture();
  const threads = await f.count(), runs = await f.runsTotal();
  const refused = await f.call("POST", "/studio/v1/threads/import", "nothread", importBody());
  expect(refused.status).toBe(403);
  expect(JSON.stringify(await refused.json())).toContain("Threads refused");
  expect(await f.count()).toBe(threads);
  expect(await f.runsTotal()).toBe(runs);
}, 60_000);

it("an import succeeds and is stamped when both allow", async () => {
  const f = await fixture();
  const imported = await f.call("POST", "/studio/v1/threads/import", "alice", importBody());
  expect(imported.status).toBe(201);
  const thread = await imported.json();
  expect(thread.metadata).toEqual({ owner: "alice", [STAMPED]: ["owner"] });
  // The runs:create answer carries its own metadata ('ignored'); only threads:create's stamp reaches the thread.
  expect(JSON.stringify(await f.stored(thread.id))).not.toContain("ignored");
}, 60_000);
