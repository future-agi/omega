// Real omega serve front + persisted owner policy + Studio/SQLite; deterministic workflow, no provider.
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
const TOKEN = "synthetic-checkpoint-read-deployment-token-0000000000";
const at = "2026-01-01T00:00:00.000Z";

it("keeps checkpoint selection under thread-read authorization and denies a nonowner before forwarding", async () => {
  expect(serveActionOf("getThreadState")).toEqual({ resource: "threads", action: "read" });
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "thread-checkpoint-auth-"));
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
  const bob = await run("bob");
  const read = (user: string, checkpointId: string) => fetch(`${server.url}/studio/v1/threads/alice/state?checkpointId=${encodeURIComponent(checkpointId)}`, {
    headers: { "x-fixture-user": user }
  });
  const forward = vi.spyOn(proxy, "forwardRequest");
  const denied = await read("bob", alice.checkpoints[0]!.id);
  expect(denied.status).toBe(403);
  expect(forward).not.toHaveBeenCalled();
  expect(seen.at(-1)).toMatchObject({ operationId: "getThreadState", resourceContext: {
    kind: "thread", state: "found", threadId: "alice", metadata: { owner: "alice" }
  } });
  const allowed = await read("alice", alice.checkpoints[0]!.id);
  expect(allowed.status).toBe(200);
  expect(await allowed.json()).toMatchObject({ threadId: "alice", runId: alice.id, state: { checkpointId: alice.checkpoints[0]!.id } });
  expect(forward).toHaveBeenCalledOnce();
  const foreignId = bob.checkpoints[0]!.id;
  const foreign = await read("alice", foreignId);
  expect(foreign.status).toBe(404);
  const body = await foreign.json();
  expect(body).toMatchObject({ error: { code: "checkpoint_not_found", details: { checkpointId: foreignId } } });
  expect(JSON.stringify(body)).not.toContain("bob-private");
}, 60_000);
