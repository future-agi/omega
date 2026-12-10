// Nested subgraph state through omega serve. Real omega serve front + persisted owner policy + Studio/SQLite; deterministic workflow, no provider.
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
const SCRATCH = fileURLToPath(new URL("../../../../.omega/thread-checkpoint-fixtures/", import.meta.url));
const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { vi.restoreAllMocks(); for (const close of cleanups.splice(0).reverse()) await close(); });
const TOKEN = "synthetic-subgraph-read-deployment-token-000000000000";
const at = "2026-01-01T00:00:00.000Z";

it("keeps subgraphs=true under the same thread-read authorization and nests only the owner's child state", async () => {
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
  export const workflow = {
    id: 'greet', name: 'Nested', entryNodeIds: ['input'], outputNodeId: 'final',
    nodes: [{ id: 'input', kind: 'input' }, { id: 'mid', kind: 'workflow', config: { workflow: asking } }, { id: 'final', kind: 'output' }],
    edges: [{ id: 'i', source: 'input', target: 'mid' }, { id: 'f', source: 'mid', target: 'final' }]
  };`);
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
  seed.close();
  const server = await startAgentServer({ projectPath: dir, port: 0, token: TOKEN, storePath, env: { ...process.env, OMEGA_RUN_SOURCE: "check" } });
  cleanups.push(() => server.close());
  const { seen } = await importUserModule("./auth.mjs", dir) as { seen: Array<Record<string, unknown>> };
  const run = async (owner: string) => {
    const response = await fetch(`${server.url}/studio/v1/threads/${owner}/runs`, {
      method: "POST", headers: { "content-type": "application/json", "x-fixture-user": owner }, body: JSON.stringify({ input: `${owner}-private` })
    });
    expect(response.status).toBe(200);
    return await response.json() as StudioRunView;
  };
  const alice = await run("alice");
  await run("bob");
  expect(alice.status).toBe("waiting");
  const read = (user: string, query: string) => fetch(`${server.url}/studio/v1/threads/alice/state${query}`, { headers: { "x-fixture-user": user } });
  const forward = vi.spyOn(proxy, "forwardRequest");
  for (const query of ["?subgraphs=true", `?checkpointId=${encodeURIComponent(alice.lastCheckpointId!)}&subgraphs=true`]) {
    const denied = await read("bob", query);
    expect(denied.status).toBe(403);
    expect(forward).not.toHaveBeenCalled();
    expect(seen.at(-1)).toMatchObject({ operationId: "getThreadState", resourceContext: { kind: "thread", state: "found", threadId: "alice" } });
  }
  for (const query of ["?subgraphs=true", `?checkpointId=${encodeURIComponent(alice.lastCheckpointId!)}&subgraphs=true`]) {
    const allowed = await read("alice", query);
    expect(allowed.status).toBe(200);
    const body = await allowed.json();
    expect(body).toMatchObject({ threadId: "alice", runId: alice.id, subgraphs: [{ node: "mid", namespace: "mid", state: { status: "waiting", values: { input: "alice-private" } } }] });
    expect(JSON.stringify(body)).not.toContain("bob-private");
  }
  expect(forward).toHaveBeenCalledTimes(2);
}, 60_000);
