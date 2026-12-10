// Real serve front/proxy/Studio/worker/store; deterministic local fixture, never a live provider. Tracing projects: a caller whose
// runs decision carries a filter sees only runs inside it through ?project=, createRun's project and the project reads, and the
// counts that cross scopes are null.
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { StudioRunListPage, StudioTracingProject, StudioTracingProjectList } from "@omega/studio-protocol";
import { afterEach, describe, expect, it } from "vitest";
import { startAgentServer } from "./agent-server.js";
import { decideServeRequest, SERVE_PROJECT_COUNT_OPERATIONS, serveActionOf, serveThreadScopeOf, serveThreadStampOf, STAMPING_OPERATIONS } from "./auth/actions.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture/", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega/", import.meta.url));
const TOKEN = "synthetic-projects-scope-token-0000000000000000";
const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

const SCOPED = `
  export const auth = {
    authenticate: ({ headers }) => ({ kind: 'user', id: headers['x-fixture-user'] || 'alice' }),
    auth: { '*': request => {
      const owner = request.principal.id;
      if (request.operationId === 'createThread' || request.operationId === 'createProject') return { allow: true, metadata: { owner } };
      if (['listRuns', 'getRunStats'].includes(request.operationId)) return { allow: true, filter: { owner } };
      return { allow: true };
    } }
  };
`;
const OPEN = `
  export const auth = {
    authenticate: ({ headers }) => ({ kind: 'user', id: headers['x-fixture-user'] || 'alice' }),
    auth: { '*': request => request.operationId === 'createThread' ? { allow: true, metadata: { owner: request.principal.id } } : { allow: true } }
  };
`;

async function fixture(source: string) {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "projects-scope-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await cp(FIXTURE, dir, { recursive: true });
  await writeFile(path.join(dir, "auth.mjs"), source);
  await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({
    entries: [{ id: "greet", kind: "workflow", module: "./entries/greet.ts", export: "workflow" }], auth: { path: "./auth.mjs:auth" }
  }));
  const server = await startAgentServer({ projectPath: dir, port: 0, token: TOKEN, storePath: path.join(dir, "runs.sqlite"), env: { ...process.env, OMEGA_RUN_SOURCE: "check" } });
  cleanups.push(() => server.close());
  const call = (method: string, pathname: string, user: string, body?: unknown) => fetch(server.url + pathname, {
    method, headers: { authorization: `Bearer ${TOKEN}`, "x-fixture-user": user, "x-omega-actor": user,
      // A client-supplied scope cannot widen, or invent, the trusted policy's.
      "x-omega-thread-scope": JSON.stringify({ owner: "bob" }), ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(15_000)
  });
  const thread = async (user: string) => {
    const response = await call("POST", "/studio/v1/threads", user, {});
    expect(response.status).toBe(201);
    return (await response.json()).id as string;
  };
  const run = async (user: string, threadId: string, project: string) => {
    const response = await call("POST", `/studio/v1/threads/${threadId}/runs`, user, { entry: "greet", input: "Ada", project });
    const result = await response.json();
    expect(response.status, JSON.stringify(result)).toBe(200);
    return result.id as string;
  };
  const project = async (user: string, name: string) => {
    const response = await call("POST", "/studio/v1/projects", user, { name });
    expect(response.status).toBe(201);
    return ((await response.json()) as { project: StudioTracingProject }).project;
  };
  return { call, thread, run, project };
}

describe("tracing projects through omega serve", () => {
  it("a filter-scoped caller sees only their own runs under ?project=, and null counts on every project read", async () => {
    const f = await fixture(SCOPED);
    const alice = await f.thread("alice"), bob = await f.thread("bob");
    // Each caller's project is stamped for its owner; a runs-scoped caller reaches only projects stamped into its scope.
    const mine = await f.project("alice", "support-a"), theirs = await f.project("bob", "support-b");
    const own = await f.run("alice", alice, mine.id);
    const other = await f.run("bob", bob, "support-b");
    const listed = await f.call("GET", `/studio/v1/runs?project=${mine.id}`, "alice");
    expect(listed.status).toBe(200);
    const page = await listed.json() as StudioRunListPage;
    expect(page).toMatchObject({ total: 1, nextOffset: null });
    expect(page.runs.map((item) => item.id)).toEqual([own]);
    const bobs = await (await f.call("GET", `/studio/v1/runs?project=${theirs.id}`, "bob")).json() as StudioRunListPage;
    expect(bobs.runs.map((item) => item.id)).toEqual([other]);
    // Another scope's project reads as an unknown id: an empty page.
    expect(await (await f.call("GET", `/studio/v1/runs?project=${theirs.id}`, "alice")).json()).toMatchObject({ runs: [], total: 0 });
    // Counts across scopes are not shown, and nothing says another caller's run exists.
    const one = await f.call("GET", `/studio/v1/projects/${mine.id}`, "alice");
    expect(one.status).toBe(200);
    expect(await one.json()).toMatchObject({ name: "support-a", runCount: null, lastRunAt: null });
    const all = await (await f.call("GET", "/studio/v1/projects", "alice")).json() as StudioTracingProjectList;
    expect(all.items.find((item) => item.id === mine.id)).toMatchObject({ runCount: null, lastRunAt: null });
    const text = JSON.stringify([page, all]);
    expect(text).not.toContain(other);
  }, 90_000);

  it("a caller whose runs are unscoped sees the counts", async () => {
    const f = await fixture(OPEN);
    const alice = await f.thread("alice"), bob = await f.thread("bob");
    const shared = await f.project("alice", "support");
    await f.run("alice", alice, shared.id);
    await f.run("bob", bob, shared.id);
    const one = await (await f.call("GET", `/studio/v1/projects/${shared.id}`, "alice")).json() as StudioTracingProject;
    expect(one.runCount).toBe(2);
    expect(typeof one.lastRunAt).toBe("string");
  }, 90_000);

  it("an unknown project on a thread run is 404 and the run never starts", async () => {
    const f = await fixture(SCOPED);
    const alice = await f.thread("alice");
    const response = await f.call("POST", `/studio/v1/threads/${alice}/runs`, "alice", { entry: "greet", input: "Ada", project: "absent" });
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ error: { code: "project_not_found" } });
    const page = await (await f.call("GET", "/studio/v1/runs", "alice")).json() as StudioRunListPage;
    expect(page.total).toBe(0);
  }, 60_000);
});

describe("the serve auth rows for tracing projects", () => {
  const rows = { createProject: "write", listProjects: "read", getProject: "read", updateProject: "write", deleteProject: "delete", restoreProject: "delete" } as const;
  it("classifies every project operation as projects:read or projects:write, and deleting or restoring one as projects:delete", () => {
    for (const [id, action] of Object.entries(rows)) expect(serveActionOf(id), id).toEqual({ resource: "projects", action });
  });
  it("createProject is a stamping operation: its allow stamps the project; the read and write operations by id take the allow's filter as their scope", () => {
    expect(STAMPING_OPERATIONS).toContain("createProject");
    expect(serveThreadStampOf("createProject", { allow: true, metadata: { owner: "alice" } })).toEqual({ owner: "alice" });
    for (const id of ["listProjects", "getProject", "updateProject", "deleteProject"]) expect(serveThreadScopeOf(id, { allow: true, filter: { owner: "alice" } }), id).toEqual({ owner: "alice" });
    expect(serveThreadScopeOf("createProject", { allow: true, filter: { owner: "alice" } })).toBeUndefined();
  });
  it("is decided by the projects:write, projects or * handler like any other action", async () => {
    const principal = { kind: "user", id: "alice" } as const;
    const request = (operationId: string) => ({ ...serveActionOf(operationId)!, operationId, method: "POST", pathname: "/studio/v1/projects", principal });
    const deny = { allow: false, status: 403, reason: "read-only here" } as const;
    expect(await decideServeRequest({}, request("createProject"))).toMatchObject({ allow: true });
    expect(await decideServeRequest({ "projects:write": () => deny }, request("createProject"))).toEqual(deny);
    expect(await decideServeRequest({ "projects:write": () => deny }, request("listProjects"))).toMatchObject({ allow: true });
    expect(await decideServeRequest({ projects: () => deny }, request("getProject"))).toEqual(deny);
    expect(await decideServeRequest({ "*": () => deny }, request("deleteProject"))).toEqual(deny);
    // Deleting is its own action: projects:delete decides it, then projects, then *.
    expect(await decideServeRequest({ "projects:delete": () => deny }, request("deleteProject"))).toEqual(deny);
    expect(await decideServeRequest({ "projects:write": () => ({ allow: true }), "projects:delete": () => deny }, request("deleteProject"))).toEqual(deny);
    expect(await decideServeRequest({ "projects:write": () => deny, "projects:delete": () => ({ allow: true }) }, request("deleteProject"))).toMatchObject({ allow: true });
  });
  it("raw table: with no delete handler, a project or annotation queue delete is decided by the write handler before the resource key and *", async () => {
    const principal = { kind: "user", id: "alice" } as const;
    const request = (operationId: string) => ({ ...serveActionOf(operationId)!, operationId, method: "DELETE", pathname: "/studio/v1/projects/p", principal });
    const allow = () => ({ allow: true } as const), deny = () => ({ allow: false, status: 403, reason: "admins only" } as const);
    const scoped = () => ({ allow: true, filter: { team: "a" } } as const);
    for (const [resource, operationId] of [["projects", "deleteProject"], ["annotationQueues", "deleteAnnotationQueue"]] as const) {
      const write = `${resource}:write`, del = `${resource}:delete`;
      expect(await decideServeRequest({ [write]: deny }, request(operationId)), `${write} only`).toEqual(deny());
      expect(await decideServeRequest({ [write]: allow }, request(operationId)), `${write} only`).toEqual(allow());
      expect(await decideServeRequest({ [write]: deny, "*": allow }, request(operationId)), `${write} + *`).toEqual(deny());
      expect(await decideServeRequest({ [write]: deny, [resource]: allow }, request(operationId)), `${write} + ${resource}`).toEqual(deny());
      expect(await decideServeRequest({ [write]: scoped, "*": allow }, request(operationId)), `${write} with a filter`).toEqual(scoped());
      // An explicit delete handler decides on its own.
      expect(await decideServeRequest({ [write]: allow, [del]: deny, "*": allow }, request(operationId)), del).toEqual(deny());
      expect(await decideServeRequest({ [write]: deny, [del]: allow }, request(operationId)), del).toEqual(allow());
      // With no write and no delete handler, the resource key, then *, then the default decide.
      expect(await decideServeRequest({ [resource]: deny, "*": allow }, request(operationId))).toEqual(deny());
      expect(await decideServeRequest({ "*": deny }, request(operationId))).toEqual(deny());
      expect(await decideServeRequest({}, request(operationId))).toMatchObject({ allow: true });
    }
    // Other resources keep their own order: a thread delete is not decided by a write or update handler.
    const thread = { resource: "threads", action: "delete", operationId: "deleteThread", method: "DELETE", pathname: "/studio/v1/threads/t", principal } as const;
    expect(await decideServeRequest({ "threads:update": deny, "*": allow }, thread)).toEqual(allow());
  });
  it("restoreProject is a projects:delete by id that takes the allow's filter as its scope, like deleteProject, and shows counts only to an unscoped caller", () => {
    expect(serveActionOf("restoreProject")).toEqual({ resource: "projects", action: "delete" });
    expect(serveThreadScopeOf("restoreProject", { allow: true, filter: { owner: "alice" } })).toEqual({ owner: "alice" });
    expect(serveThreadScopeOf("restoreProject", { allow: true, filter: { counts: "hidden" } })).toBeNull();
    expect(SERVE_PROJECT_COUNT_OPERATIONS).toContain("restoreProject");
  });
});
