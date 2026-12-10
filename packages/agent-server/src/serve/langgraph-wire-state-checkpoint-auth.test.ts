// The LangGraph-wire read of a thread's state at a named checkpoint (`get_state(checkpoint_id=...)`, `get_state(checkpoint=...)`): the
// caller needs the thread-read decision before anything is read, and a checkpoint the thread does not hold answers like an unknown one.
// Real omega serve front + persisted owner policy + Studio/SQLite; deterministic workflow, no provider.
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { StudioDevStore } from "@omega/studio";
import type { StudioRunView } from "@omega/studio-protocol";
import { afterEach, expect, it, vi } from "vitest";
import { startAgentServer } from "./agent-server.js";
import * as proxy from "./proxy.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture/", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../../../.omega/langgraph-wire-state-auth/", import.meta.url));
const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { vi.restoreAllMocks(); for (const close of cleanups.splice(0).reverse()) await close(); });
const TOKEN = "synthetic-wire-state-checkpoint-token-00000000000000";
const at = "2026-01-01T00:00:00.000Z";

async function serveOwned() {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "state-auth-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await cp(FIXTURE, dir, { recursive: true });
  await writeFile(path.join(dir, "entries/checkpoint.mjs"), `export const workflow = {
    id: 'greet', name: 'Echo', entryNodeIds: ['input'], outputNodeId: 'final',
    nodes: [{ id: 'input', kind: 'input' }, { id: 'final', kind: 'output' }],
    edges: [{ id: 'e', source: 'input', target: 'final' }]
  };`);
  await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({
    entries: [{ id: "greet", kind: "workflow", module: "./entries/checkpoint.mjs", export: "workflow" }], auth: { path: "./auth.mjs:auth" }
  }));
  await writeFile(path.join(dir, "auth.mjs"), `
    export const auth = {
      authenticate: ({ headers }) => ({ kind: 'user', id: headers['x-fixture-user'] === 'bob' ? 'bob' : 'alice' }),
      auth: { '*': request => {
        const context = request.resourceContext;
        if (!context || context.kind === 'unsupported') return { allow: true };
        return context.state === 'found' && Object.hasOwn(context.metadata, 'owner') && context.metadata.owner === request.principal.id
          ? { allow: true } : { allow: false, status: 403, reason: 'Ownership required' };
      } }
    };
  `);
  const storePath = path.join(dir, "runs.sqlite");
  const seed = await StudioDevStore.open({ location: storePath });
  for (const owner of ["alice", "bob"]) seed.threads.create({ id: owner, entryId: "greet", name: owner, metadata: { owner }, createdAt: at, updatedAt: at });
  seed.close();
  const server = await startAgentServer({ projectPath: dir, port: 0, token: TOKEN, storePath, env: { ...process.env, OMEGA_RUN_SOURCE: "check" } });
  cleanups.push(() => server.close());
  return server;
}

it("WIRE-GET-STATE-OLDER-NEEDS-THREADS-READ: an older checkpoint is read only with the thread-read decision, made before anything is read", async () => {
  const server = await serveOwned();
  const run = async (owner: string) => {
    const response = await fetch(`${server.url}/studio/v1/threads/${owner}/runs`, {
      method: "POST", headers: { "content-type": "application/json", "x-fixture-user": owner }, body: JSON.stringify({ input: `${owner}-private` })
    });
    expect(response.status).toBe(200);
    return await response.json() as StudioRunView;
  };
  const alice = await run("alice");
  await run("alice");
  const bob = await run("bob");
  const older = alice.checkpoints[0]!.id;
  const byId = (user: string, id: string) => fetch(`${server.url}/threads/alice/state/${encodeURIComponent(id)}`, { headers: { "x-fixture-user": user } });
  const byConfig = (user: string, id: string) => fetch(`${server.url}/threads/alice/state/checkpoint`, {
    method: "POST", headers: { "content-type": "application/json", "x-fixture-user": user },
    body: JSON.stringify({ checkpoint: { thread_id: "alice", checkpoint_ns: "", checkpoint_id: id } })
  });
  for (const read of [byId, byConfig]) {
    const forward = vi.spyOn(proxy, "forwardRequest");
    const denied = await read("bob", older);
    expect(denied.status).toBe(403);
    expect(forward, "nothing is forwarded before the decision").not.toHaveBeenCalled();
    forward.mockRestore();
    const allowed = await read("alice", older);
    expect(allowed.status).toBe(200);
    expect(await allowed.json()).toMatchObject({ checkpoint: { thread_id: "alice", checkpoint_id: older } });
    // A checkpoint another thread holds answers like an unknown one: no value of it is sent.
    const foreign = await read("alice", bob.checkpoints[0]!.id);
    expect(foreign.status).toBe(404);
    expect(await foreign.text()).not.toContain("bob-private");
  }
}, 90_000);

it("WIRE-UPDATE-STATE-NULL-VALUES-AUTH-SAME-DECISION: a write with null values and as_node gets the same decision as a values write; a hidden thread answers like a missing one", async () => {
  const server = await serveOwned();
  const post = (user: string, thread: string, body: unknown) => fetch(`${server.url}/threads/${thread}/state`, {
    method: "POST", headers: { "content-type": "application/json", "x-fixture-user": user }, body: JSON.stringify(body)
  });
  const run = await fetch(`${server.url}/studio/v1/threads/alice/runs`, {
    method: "POST", headers: { "content-type": "application/json", "x-fixture-user": "alice" }, body: JSON.stringify({ input: "alice-private" })
  });
  expect(run.status).toBe(200);
  for (const thread of ["alice", "no-such-thread"]) {
    const forward = vi.spyOn(proxy, "forwardRequest");
    const withValues = await post("bob", thread, { values: { a: 1 }, as_node: "input" });
    const withNull = await post("bob", thread, { values: null, as_node: "input" });
    expect([withNull.status, await withNull.text()], thread).toEqual([withValues.status, await withValues.text()]);
    expect([403, 404]).toContain(withNull.status);
    expect(forward, "nothing is forwarded before the decision").not.toHaveBeenCalled();
    forward.mockRestore();
  }
  const hidden = await post("bob", "alice", { values: null, as_node: "input" });
  const missing = await post("bob", "no-such-thread", { values: null, as_node: "input" });
  expect([hidden.status, await hidden.text()]).toEqual([missing.status, await missing.text()]);
}, 90_000);
