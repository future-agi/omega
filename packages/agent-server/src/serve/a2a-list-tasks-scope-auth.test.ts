// A2A ListTasks under a scope-returning listRuns policy, through the real front, A2A mount, Studio worker and SQLite store.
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
const TOKEN = "synthetic-a2a-list-scope-deployment-token-00000000000";
const at = "2026-01-01T00:00:00.000Z";

// Header identities are deterministic test credentials, not a production authentication example.
const POLICY = `
  export const auth = {
    authenticate: ({ headers }) => ({ kind: 'user', id: typeof headers['x-fixture-user'] === 'string' ? headers['x-fixture-user'] : 'alice' }),
    auth: { '*': request => {
      const user = request.principal.id;
      if (request.operationId === 'createThread') return { allow: true, metadata: { owner: user } };
      if (request.operationId === 'listRuns') {
        if (user === 'plain') return { allow: true };
        if (user === 'bad') return { allow: true, filter: { owner: 5 } };
        return { allow: true, filter: { owner: user } };
      }
      return { allow: true };
    } }
  };
`;

async function fixture(withPolicy = true) {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "a2a-list-scope-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await cp(FIXTURE, dir, { recursive: true });
  await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({
    entries: [{ id: "greet", kind: "workflow", module: "./entries/greet.ts", export: "workflow" }],
    ...(withPolicy ? { auth: { path: "./auth.mjs:auth" } } : {})
  }));
  if (withPolicy) await writeFile(path.join(dir, "auth.mjs"), POLICY);
  const storePath = path.join(dir, "runs.sqlite");
  const seed = await StudioDevStore.open({ location: storePath });
  // A caller-set owner value cannot plant an unstamped thread in Alice's scope.
  seed.threads.create({ id: "planted", entryId: null, name: "planted", metadata: { owner: "alice" }, createdAt: at, updatedAt: at });
  seed.close();
  const server = await startAgentServer({ projectPath: dir, port: 0, token: TOKEN, storePath, env: { ...process.env, OMEGA_RUN_SOURCE: "check" } });
  cleanups.push(() => server.close());
  const headers = (user: string | undefined) => ({ authorization: `Bearer ${TOKEN}`, "content-type": "application/json",
    ...(user === undefined ? {} : { "x-fixture-user": user }) });
  const create = async (user: string | undefined) => {
    const response = await fetch(`${server.url}/studio/v1/threads`, { method: "POST", headers: headers(user), body: JSON.stringify({ metadata: {} }) });
    expect(response.status).toBe(201);
    return (await response.json()).id as string;
  };
  const run = async (user: string | undefined, threadId: string | null) => {
    const response = await fetch(threadId === null ? `${server.url}/studio/v1/runs` : `${server.url}/studio/v1/threads/${encodeURIComponent(threadId)}/runs`,
      { method: "POST", headers: headers(user), body: JSON.stringify({ entry: "greet", input: "Ada" }) });
    expect(response.status).toBe(200);
    return (await response.json()).id as string;
  };
  const list = async (user: string | undefined) => {
    const response = await fetch(`${server.url}/a2a/greet`, { method: "POST", headers: { ...headers(user), "A2A-Version": "1.0" },
      body: JSON.stringify({ jsonrpc: "2.0", id: "scope", method: "ListTasks", params: {} }) });
    return { status: response.status, body: await response.json() as { result?: { tasks: Array<{ id: string; contextId: string }>; totalSize: number }; error?: unknown } };
  };
  return { create, run, list };
}
const ids = (reply: { body: { result?: { tasks: Array<{ id: string }> } } }) => (reply.body.result?.tasks ?? []).map(task => task.id).sort();

it("refuses ListTasks for a caller whose listRuns decision carries a filter and lists everything for one without", async () => {
  const f = await fixture();
  const alice = await f.run("alice", await f.create("alice")), bob = await f.run("bob", await f.create("bob"));
  const planted = await f.run("alice", "planted"), stateless = await f.run("alice", null);
  for (const user of ["alice", "bob", "nobody"]) {
    const refused = await f.list(user);
    expect(refused.status).toBe(403);
    expect(refused.body.result).toBeUndefined();
    expect(JSON.stringify(refused.body)).not.toMatch(new RegExp([alice, bob, planted, stateless].join("|")));
  }
  expect(ids(await f.list("plain"))).toEqual([alice, bob, planted, stateless].sort());
}, 60_000);

it("refuses a malformed listRuns filter without listing any task", async () => {
  const f = await fixture();
  const alice = await f.run("alice", await f.create("alice"));
  const refused = await f.list("bad");
  expect(refused.status).toBe(403);
  expect(refused.body.result).toBeUndefined();
  expect(JSON.stringify(refused.body)).not.toContain(alice);
}, 60_000);

it("keeps ListTasks unscoped without an authorization handler", async () => {
  const f = await fixture(false);
  const one = await f.run(undefined, await f.create(undefined)), two = await f.run(undefined, null);
  expect(ids(await f.list(undefined))).toEqual([one, two].sort());
}, 60_000);
