// Real serve front/proxy/Studio/worker/store; deterministic local fixture, never a live provider.
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { StudioRunListPage } from "@omega/studio-protocol";
import { afterEach, expect, it } from "vitest";
import { startAgentServer } from "./agent-server.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture/", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega/", import.meta.url));
const TOKEN = "synthetic-run-list-filter-token-00000000000000000";
const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

it("filters and pages only authorized runs, with totals and offsets that reveal no other owner's runs", async () => {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "run-list-filters-scope-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await cp(FIXTURE, dir, { recursive: true });
  await writeFile(path.join(dir, "auth.mjs"), `
    export const auth = {
      authenticate: ({ headers }) => ({ kind: 'user', id: headers['x-fixture-user'] || 'alice' }),
      auth: { '*': request => {
        const owner = request.principal.id;
        if (request.operationId === 'createThread') return { allow: true, metadata: { owner } };
        if (request.operationId === 'listRuns') return { allow: true, filter: { owner } };
        return { allow: true };
      } }
    };
  `);
  await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({
    entries: [{ id: "greet", kind: "workflow", module: "./entries/greet.ts", export: "workflow" }], auth: { path: "./auth.mjs:auth" }
  }));
  const server = await startAgentServer({ projectPath: dir, port: 0, token: TOKEN, storePath: path.join(dir, "runs.sqlite"), env: { ...process.env, OMEGA_RUN_SOURCE: "check" } });
  cleanups.push(() => server.close());
  const call = (method: string, pathname: string, user: string, body?: unknown) => fetch(server.url + pathname, {
    method, headers: { authorization: `Bearer ${TOKEN}`, "x-fixture-user": user,
      // Client-supplied scope cannot widen the trusted policy filter.
      "x-omega-thread-scope": JSON.stringify({ owner: "bob" }), ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(15_000)
  });
  const create = async (user: string) => {
    const response = await call("POST", "/studio/v1/threads", user, {});
    expect(response.status).toBe(201);
    return (await response.json()).id as string;
  };
  const run = async (user: string, thread: string | null, paused = false) => {
    const response = await call("POST", thread === null ? "/studio/v1/runs" : `/studio/v1/threads/${thread}/runs`, user,
      { entry: "greet", input: "Ada", ...(paused ? { breakpoints: { before: ["final"] } } : {}) });
    const result = await response.json();
    expect(response.status, JSON.stringify(result)).toBe(200);
    expect(result.status).toBe(paused ? "paused" : "succeeded");
    return result.id as string;
  };
  const list = async (user: string, query = "") => {
    const response = await call("GET", `/studio/v1/runs${query}`, user);
    expect(response.status).toBe(200);
    return await response.json() as StudioRunListPage;
  };
  const alice = await create("alice"), bob = await create("bob");
  const first = await run("alice", alice);
  await run("bob", bob);
  const second = await run("alice", alice);
  const paused = await run("alice", alice, true);
  await run("bob", bob, true);
  await run("alice", null);
  const own = await list("alice");
  expect(own).toMatchObject({ total: 3, nextOffset: null });
  expect(own.runs.map(item => item.id)).toEqual([paused, second, first]);
  const firstPage = await list("alice", "?status=succeeded&limit=1");
  expect(firstPage).toMatchObject({ total: 2, nextOffset: 1 });
  expect(firstPage.runs.map(item => item.id)).toEqual([second]);
  const lastPage = await list("alice", "?status=succeeded&limit=1&offset=1");
  expect(lastPage).toMatchObject({ total: 2, nextOffset: null });
  expect(lastPage.runs.map(item => item.id)).toEqual([first]);
  expect(await list("alice", "?status=succeeded&offset=2")).toEqual({ runs: [], total: 2, nextOffset: null });
  expect(await list("bob", "?status=succeeded,paused&limit=1")).toMatchObject({ total: 2, nextOffset: 1 });
  expect(await list("nobody", "?status=succeeded,paused&limit=1")).toEqual({ runs: [], total: 0, nextOffset: null });
}, 60_000);
