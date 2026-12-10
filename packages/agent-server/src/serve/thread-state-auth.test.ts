// updateThreadState through the real front, owner policy, Studio and SQLite store; no replacement authorization.
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { importUserModule, StudioDevStore } from "@omega/studio";
import { afterEach, expect, it, vi } from "vitest";
import { startAgentServer } from "./agent-server.js";
import { serveActionOf } from "./auth/actions.js";
import { startsRun } from "./front-server.js";
import * as proxy from "./proxy.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture/", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega/", import.meta.url));
const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { vi.restoreAllMocks(); for (const close of cleanups.splice(0).reverse()) await close(); });
const TOKEN = "synthetic-thread-state-deployment-token-000000000000";
const at = "2026-01-01T00:00:00.000Z";

async function fixture() {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "thread-state-auth-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await cp(FIXTURE, dir, { recursive: true });
  await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({
    entries: [{ id: "greet", kind: "workflow", module: "./entries/greet.ts", export: "workflow" }], auth: { path: "./auth.mjs:auth" }
  }));
  // Header identities are deterministic test credentials; the policy requires the persisted owner.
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
  seed.threads.create({ id: "thread", entryId: "greet", name: "fixture", metadata: { owner: "alice" }, createdAt: at, updatedAt: at });
  seed.close();
  const server = await startAgentServer({ projectPath: dir, port: 0, token: TOKEN, storePath, env: { ...process.env, OMEGA_RUN_SOURCE: "check" } });
  cleanups.push(() => server.close());
  const { seen } = await importUserModule("./auth.mjs", dir) as { seen: Array<Record<string, any>> };
  const write = (user: string) => fetch(`${server.url}/studio/v1/threads/thread/state`, {
    method: "POST", headers: { "content-type": "application/json", "x-fixture-user": user }, body: JSON.stringify({ values: { note: "edited" } })
  });
  const runs = async () => {
    const store = await StudioDevStore.open({ location: storePath });
    try { return store.threads.runsOf("thread").length; } finally { store.close(); }
  };
  return { seen, write, runs };
}

it("classifies updateThreadState as a run-creating operation that drain refuses", () => {
  expect(serveActionOf("updateThreadState")).toEqual({ resource: "runs", action: "create" });
  expect(startsRun("POST", "/studio/v1/threads/t-1/state")).toBe(true);
  expect(startsRun("GET", "/studio/v1/threads/t-1/state")).toBe(false);
});

it("gives the owner policy the path thread and denies a nonowner before forwarding or creating a run", async () => {
  const f = await fixture();
  const forward = vi.spyOn(proxy, "forwardRequest");
  const denied = await f.write("bob");
  expect(denied.status).toBe(403);
  expect(forward).not.toHaveBeenCalled();
  expect(await f.runs()).toBe(0);
  expect(f.seen.at(-1)).toMatchObject({ operationId: "updateThreadState", resourceContext: { kind: "thread", state: "found", threadId: "thread", metadata: { owner: "alice" } } });
  forward.mockClear();
  // The owner is admitted: Studio answers (a thread with no state yet is refused there, not by authorization).
  const owner = await f.write("alice");
  expect(owner.status).not.toBe(403);
  expect(forward).toHaveBeenCalledOnce();
}, 60_000);
