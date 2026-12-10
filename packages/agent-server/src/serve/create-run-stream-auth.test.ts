// Real front authorization, upstream worker and SQLite; deterministic local function model only.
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
const TOKEN = "synthetic-create-stream-token-00000000000000000000";
const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { vi.restoreAllMocks(); for (const close of cleanups.splice(0).reverse()) await close(); });
const stateless = "/studio/v1/runs/stream";
const threaded = "/studio/v1/threads/thread/runs/stream";

async function fixture() {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "create-stream-auth-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await cp(FIXTURE, dir, { recursive: true });
  await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({
    entries: [{ id: "greet", kind: "workflow", module: "./entries/greet.ts", export: "workflow" }], auth: { path: "./auth.mjs:auth" }
  }));
  // Fixture identities only; require the actual original actions, never a stream/read permission.
  await writeFile(path.join(dir, "auth.mjs"), `
    export const seen = [];
    const deny = { allow: false, status: 403, reason: 'Creation denied' };
    export const auth = {
      authenticate: ({ headers }) => ({ kind: 'user', id: headers['x-fixture-user'] === 'bob' ? 'bob' : 'alice' }),
      auth: {
        'runs:create': request => { seen.push(request); return request.principal.id === 'alice' ? { allow: true } : deny; },
        'threads:create_run': request => {
          seen.push(request);
          const context = request.resourceContext;
          return context?.state === 'found' && context.metadata.owner === request.principal.id ? { allow: true } : deny;
        },
        '*': () => ({ allow: true })
      }
    };
  `);
  const storePath = path.join(dir, "runs.sqlite");
  const seed = await StudioDevStore.open({ location: storePath });
  const at = "2026-01-01T00:00:00.000Z";
  seed.threads.create({ id: "thread", entryId: "greet", name: "fixture", metadata: { owner: "alice" }, createdAt: at, updatedAt: at });
  seed.close();
  const server = await startAgentServer({ projectPath: dir, port: 0, token: TOKEN, storePath, env: { ...process.env, OMEGA_RUN_SOURCE: "check" } });
  cleanups.push(() => server.close());
  const { seen } = await importUserModule("./auth.mjs", dir) as { seen: Array<Record<string, unknown>> };
  const call = (root: string, user = "alice") => fetch(server.url + root, {
    method: "POST", headers: { "content-type": "application/json", "x-fixture-user": user },
    body: JSON.stringify({ entry: "greet", input: "Ada" }), signal: AbortSignal.timeout(15_000)
  });
  const runs = async () => {
    const store = await StudioDevStore.open({ location: storePath });
    try { return store.threads.links(); } finally { store.close(); }
  };
  return { server, call, runs, seen };
}

it("uses the originals' create actions and classifies both routes as drain-gated starts", () => {
  expect(serveActionOf("createRunStream")).toEqual(serveActionOf("createRun"));
  expect(serveActionOf("createThreadRunStream")).toEqual({ resource: "threads", action: "create_run" });
  expect(startsRun("POST", stateless)).toBe(true);
  expect(startsRun("POST", threaded)).toBe(true);
  expect(startsRun("GET", stateless)).toBe(false);
});

it("denies both starts and missing/foreign thread ownership before forwarding or creating any run", async () => {
  const f = await fixture();
  const forward = vi.spyOn(proxy, "forwardRequest");
  for (const root of [stateless, threaded, "/studio/v1/threads/missing/runs/stream"]) {
    const denied = await f.call(root, "bob");
    expect(denied.status).toBe(403);
    expect(denied.headers.get("content-type")).toContain("application/json");
    await denied.text();
  }
  expect(forward).not.toHaveBeenCalled();
  expect(await f.runs()).toEqual([]);
  expect(f.seen).toEqual([
    expect.objectContaining({ operationId: "createRunStream", resource: "runs", action: "create" }),
    expect.objectContaining({ operationId: "createThreadRunStream", resource: "threads", action: "create_run",
      resourceContext: { kind: "thread", state: "found", threadId: "thread", metadata: { owner: "alice" } } }),
    expect.objectContaining({ operationId: "createThreadRunStream", resourceContext: { kind: "thread", state: "missing", threadId: "missing" } })
  ]);
}, 60_000);

it("admits the owner using the existing create actions and streams both runs through the front", async () => {
  const f = await fixture();
  for (const root of [stateless, threaded]) {
    const response = await f.call(root);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    expect(response.headers.get("location")).toMatch(/^\/studio\/v1\/runs\//);
    expect(response.headers.get("studio-receipt-id")).toBeTruthy();
    expect(await response.text()).toContain("event: studio.end");
  }
  expect(await f.runs()).toHaveLength(2);
  expect(f.seen.map(request => request.operationId)).toEqual(["createRunStream", "createThreadRunStream"]);
}, 60_000);

it("returns the existing drain refusal as JSON and forwards neither start", async () => {
  const f = await fixture();
  await f.server.drain();
  const forward = vi.spyOn(proxy, "forwardRequest");
  for (const root of [stateless, threaded]) {
    const response = await f.call(root);
    expect(response.status).toBe(503);
    expect(response.headers.get("retry-after")).toBe("5");
    expect(await response.json()).toMatchObject({ error: { code: "server_closing" } });
  }
  expect(forward).not.toHaveBeenCalled();
  expect(await f.runs()).toEqual([]);
}, 60_000);
