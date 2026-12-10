// A subgraph at depth 2 and 3 through omega serve: the namespace never widens who may read or write a thread. Real omega serve front + persisted owner policy + Studio/SQLite; deterministic workflow, no provider.
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { importUserModule, StudioDevStore } from "@omega/studio";
import type { StudioRunView } from "@omega/studio-protocol";
import { afterEach, expect, it, vi } from "vitest";
import { startAgentServer } from "./agent-server.js";
import { serveActionOf } from "./auth/actions.js";
import * as proxy from "./proxy.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture/", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../../../.omega/thread-nested-auth-fixtures/", import.meta.url));
const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { vi.restoreAllMocks(); for (const close of cleanups.splice(0).reverse()) await close(); });
const TOKEN = "synthetic-subgraph-read-deployment-token-000000000000";
const at = "2026-01-01T00:00:00.000Z";

it("asks the owner at every depth: a namespace of two or three levels is read and written under the thread's own authorization", async () => {
  expect(serveActionOf("getThreadState")).toEqual({ resource: "threads", action: "read" });
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "thread-subgraphs-auth-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await cp(FIXTURE, dir, { recursive: true });
  await writeFile(path.join(dir, "entries/checkpoint.mjs"), `const asking = {
    id: 'asking', name: 'Asking', entryNodeIds: ['in'], outputNodeId: 'out',
    nodes: [{ id: 'in', kind: 'input' }, { id: 'ask', kind: 'wait', config: { resumeKey: 'answer' } }, { id: 'out', kind: 'output' }],
    edges: [{ id: 'a', source: 'in', target: 'ask' }, { id: 'b', source: 'ask', target: 'out' }]
  };
  const around = (id, child) => ({
    id, name: id, entryNodeIds: ['input'], outputNodeId: 'final',
    nodes: [{ id: 'input', kind: 'input' }, { id: 'mid', kind: 'workflow', config: { workflow: child } }, { id: 'final', kind: 'output' }],
    edges: [{ id: 'i', source: 'input', target: 'mid' }, { id: 'f', source: 'mid', target: 'final' }]
  });
  export const workflow = around('greet', around('inner', around('innermost', asking)));`);
  await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({
    entries: [{ id: "greet", kind: "workflow", module: "./entries/checkpoint.mjs", export: "workflow" }], auth: { path: "./auth.mjs:auth" }
  }));
  await writeFile(path.join(dir, "auth.mjs"), `
    export const seen = [];
    export const auth = {
      authenticate: ({ headers }) => ({ kind: 'user', id: headers['x-fixture-user'] === 'bob' ? 'bob' : 'alice' }),
      auth: { '*': request => {
        seen.push(request);
        const context = request.resourceContext;
        if (!context || context.kind === 'unsupported') return { allow: true };
        return context.state === 'found' && Object.hasOwn(context.metadata, 'owner') && context.metadata.owner === request.principal.id
          ? { allow: true } : { allow: false, status: 403, reason: 'Ownership required' };
      } }
    };
  `);
  const storePath = path.join(dir, "runs.sqlite");
  const seed = await StudioDevStore.open({ location: storePath });
  for (const owner of ["alice", "bob"]) {
    seed.threads.create({ id: owner, entryId: "greet", name: owner, metadata: { owner }, createdAt: at, updatedAt: at });
  }
  // A thread of alice's that runs on a text input, so the input node's output takes no added field.
  // One thread of alice's per depth for the writes: a write makes a new paused run, which holds only the child it wrote.
  for (const depth of [1, 2, 3]) seed.threads.create({ id: `alice-d${depth}`, entryId: "greet", name: `alice-d${depth}`, metadata: { owner: "alice" }, createdAt: at, updatedAt: at });
  seed.threads.create({ id: "alice-text", entryId: "greet", name: "alice-text", metadata: { owner: "alice" }, createdAt: at, updatedAt: at });
  seed.close();
  const server = await startAgentServer({ projectPath: dir, port: 0, token: TOKEN, storePath, env: { ...process.env, OMEGA_RUN_SOURCE: "check" } });
  cleanups.push(() => server.close());
  const { seen } = await importUserModule("./auth.mjs", dir) as { seen: Array<Record<string, unknown>> };
  const run = async (owner: string, thread = owner, input: unknown = { topic: `${owner}-private` }) => {
    const response = await fetch(`${server.url}/studio/v1/threads/${thread}/runs`, {
      method: "POST", headers: { "content-type": "application/json", "x-fixture-user": owner }, body: JSON.stringify({ input })
    });
    expect(response.status).toBe(200);
    return await response.json() as StudioRunView;
  };
  const alice = await run("alice");
  await run("bob");
  await run("alice", "alice-text", "alice-text-private");
  for (const depth of [1, 2, 3]) await run("alice", `alice-d${depth}`);
  expect(alice.status).toBe("waiting");
  const readOf = (thread: string) => (user: string, route: string, query: string) => fetch(`${server.url}/studio/v1/threads/${thread}/${route}${query}`, { headers: { "x-fixture-user": user } });
  const read = readOf("alice");
  const forward = vi.spyOn(proxy, "forwardRequest");
  for (const namespace of ["mid", "mid:mid", "mid:mid:mid"]) {
    const query = `?checkpointNs=${encodeURIComponent(namespace)}&limit=200`;
    for (const route of ["state", "history"]) {
      const forwarded = forward.mock.calls.length;
      const denied = await read("bob", route, route === "state" ? `?checkpointNs=${encodeURIComponent(namespace)}` : query);
      expect(denied.status, `${route} at ${namespace} for another user`).toBe(403);
      expect(forward.mock.calls.length, `${route} at ${namespace} reached the server`).toBe(forwarded);
    }
    const items = await read("alice", "history", query);
    expect(items.status, `history at ${namespace} for the owner`).toBe(200);
    const page = await items.json() as { items: Array<{ checkpoint: { id: string; phase: string } }> };
    expect(page.items.length).toBeGreaterThan(0);
    expect(JSON.stringify(page)).not.toContain("bob-private");
    const target = page.items.find((item) => item.checkpoint.phase === "after_superstep")!;
    const write = (user: string) => fetch(`${server.url}/studio/v1/threads/alice/state`, {
      method: "POST", headers: { "content-type": "application/json", "x-fixture-user": user },
      body: JSON.stringify({ values: { note: "edited" }, checkpointId: target.checkpoint.id, checkpointNs: namespace })
    });
    const forwardedBefore = forward.mock.calls.length;
    const refused = await write("bob");
    expect(refused.status, `a write at ${namespace} by another user`).toBe(403);
    expect(forward.mock.calls.length, `a write at ${namespace} reached the server`).toBe(forwardedBefore);
  }
  // The owner reads the state at every depth, and writes at every depth, under the same authorization. The input node of each
  // child holds the run's object input, so the field is added: 201 at every depth, and the state then shows it.
  for (const [index, namespace] of ["mid", "mid:mid", "mid:mid:mid"].entries()) {
    const thread = `alice-d${index + 1}`, own = readOf(thread);
    const state = await own("alice", "state", `?checkpointNs=${encodeURIComponent(namespace)}`);
    expect(state.status, `the owner reads the state at ${namespace}`).toBe(200);
    const history = await (await own("alice", "history", `?checkpointNs=${encodeURIComponent(namespace)}&limit=200`)).json() as { items: Array<{ checkpoint: { id: string; phase: string; completedNodeIds: string[] } }> };
    const target = history.items.find((item) => item.checkpoint.phase === "after_superstep")!;
    const written = await fetch(`${server.url}/studio/v1/threads/${thread}/state`, {
      method: "POST", headers: { "content-type": "application/json", "x-fixture-user": "alice" },
      body: JSON.stringify({ values: { note: "edited" }, checkpointId: target.checkpoint.id, checkpointNs: namespace, ...(target.checkpoint.completedNodeIds.length === 1 ? {} : { asNode: target.checkpoint.completedNodeIds[0] }) })
    });
    expect(written.status, `the owner writes at ${namespace}: ${await written.clone().text()}`).toBe(201);
    const after = await own("alice", "state", `?checkpointNs=${encodeURIComponent(namespace)}`);
    expect(after.status, `the owner reads the state at ${namespace} after the write`).toBe(200);
    const values = (await after.json() as { state: { values: { nodes: Record<string, unknown> } } }).state.values.nodes;
    expect(JSON.stringify(values), `the written value is in the state at ${namespace}`).toContain("edited");
  }
  // A text input gives the input node a text output: the owner's write is authorized and refused for its shape (422), not as a 403.
  for (const namespace of ["mid", "mid:mid", "mid:mid:mid"]) {
    const items = await (await fetch(`${server.url}/studio/v1/threads/alice-text/history?checkpointNs=${encodeURIComponent(namespace)}&limit=200`, { headers: { "x-fixture-user": "alice" } })).json() as { items: Array<{ checkpoint: { id: string; phase: string; completedNodeIds: string[] } }> };
    const target = items.items.find((item) => item.checkpoint.phase === "after_superstep")!;
    const refused = await fetch(`${server.url}/studio/v1/threads/alice-text/state`, {
      method: "POST", headers: { "content-type": "application/json", "x-fixture-user": "alice" },
      body: JSON.stringify({ values: { note: "edited" }, checkpointId: target.checkpoint.id, checkpointNs: namespace, ...(target.checkpoint.completedNodeIds.length === 1 ? {} : { asNode: target.checkpoint.completedNodeIds[0] }) })
    });
    const body = await refused.json() as { error?: { code?: string } };
    expect([refused.status, body.error?.code], `a text-input write at ${namespace}`).toEqual([422, "patch_invalid_pointer"]);
  }
  const allowed = await read("alice", "state", `?checkpointNs=${encodeURIComponent("mid:mid:mid")}`);
  expect(allowed.status).toBe(200);
}, 60_000);
