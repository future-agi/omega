// Real serve front/proxy/Studio/worker/store; deterministic local fixture, never a live provider. Restoring a tracing project
// undoes a delete, so it is decided as projects:delete: a handler that allows projects:write but denies projects:delete refuses
// restoreProject with 403 and the project stays deleted.
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { StudioTracingProject } from "@omega/studio-protocol";
import { afterEach, describe, expect, it } from "vitest";
import { StudioDevStore } from "@omega/studio";
import { startAgentServer } from "./agent-server.js";
import { decideServeRequest, SERVE_PROJECT_COUNT_OPERATIONS, serveActionOf, serveThreadScopeOf } from "./auth/actions.js";
import { bindThreadResourceAuth } from "./auth/thread-resources.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture/", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega/", import.meta.url));
const TOKEN = "synthetic-projects-restore-delete-token-000000000";
const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

// alice may read, create and rename projects (projects:write) but every projects:delete (delete and restore) is refused for her; admin is allowed everything.
const WRITE_NOT_DELETE = `
  const allow = { allow: true };
  export const auth = {
    authenticate: ({ headers }) => ({ kind: 'user', id: headers['x-fixture-user'] || 'alice' }),
    auth: {
      'projects:read': () => allow,
      'projects:write': () => allow,
      'projects:delete': request => request.principal.id === 'admin' ? allow : { allow: false, status: 403, reason: 'no project deletes here' },
      '*': () => allow
    }
  };
`;

// A table with only projects:write (no projects:delete, no projects, no *): its write handler allows admin and refuses alice.
const WRITE_ONLY = `
  const allow = { allow: true };
  export const auth = {
    authenticate: ({ headers }) => ({ kind: 'user', id: headers['x-fixture-user'] || 'alice' }),
    auth: {
      'projects:write': request => request.principal.id === 'admin' ? allow : { allow: false, status: 403, reason: 'no project writes here' }
    }
  };
`;

// An explicit projects:delete handler that allows alice: the control for the served path.
const DELETE_ALLOWS = `
  const allow = { allow: true };
  export const auth = {
    authenticate: ({ headers }) => ({ kind: 'user', id: headers['x-fixture-user'] || 'alice' }),
    auth: {
      'projects:write': () => allow,
      'projects:delete': request => request.principal.id === 'alice' ? allow : { allow: false, status: 403, reason: 'alice only' }
    }
  };
`;

async function fixture(source: string) {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "projects-restore-delete-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await cp(FIXTURE, dir, { recursive: true });
  await writeFile(path.join(dir, "auth.mjs"), source);
  await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({
    entries: [{ id: "greet", kind: "workflow", module: "./entries/greet.ts", export: "workflow" }], auth: { path: "./auth.mjs:auth" }
  }));
  const server = await startAgentServer({ projectPath: dir, port: 0, token: TOKEN, storePath: path.join(dir, "runs.sqlite"), env: { ...process.env, OMEGA_RUN_SOURCE: "check" } });
  cleanups.push(() => server.close());
  return (method: string, pathname: string, user: string, body?: unknown) => fetch(server.url + pathname, {
    method, headers: { authorization: `Bearer ${TOKEN}`, "x-fixture-user": user, "x-omega-actor": user,
      ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(15_000)
  });
}

async function openStore() {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "projects-restore-bound-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const store = await StudioDevStore.open({ location: path.join(dir, "runs.sqlite") });
  cleanups.push(() => store.close());
  return store;
}

describe("restoreProject is decided as projects:delete", () => {
  it("is a projects:delete by id that takes the allow's filter as its scope and is in the project count operations", () => {
    expect(serveActionOf("restoreProject")).toEqual({ resource: "projects", action: "delete" });
    expect(serveThreadScopeOf("restoreProject", { allow: true, filter: { owner: "alice" } })).toEqual({ owner: "alice" });
    expect(SERVE_PROJECT_COUNT_OPERATIONS).toContain("restoreProject");
  });

  it("bound table: a handler that allows projects:write but denies projects:delete refuses deleteProject", async () => {
    const store = await openStore();
    const deny = { allow: false, status: 403, reason: "no project deletes here" } as const;
    const bound = bindThreadResourceAuth({ "projects:read": () => ({ allow: true }), "projects:write": () => ({ allow: true }), "projects:delete": () => deny }, store)!;
    const principal = { kind: "user", id: "alice" } as const;
    const request = (operationId: string, method: string, pathname: string) => ({ ...serveActionOf(operationId)!, operationId, method, pathname, principal });
    expect(await decideServeRequest(bound, request("deleteProject", "DELETE", "/studio/v1/projects/p"))).toMatchObject({ allow: false, status: 403, reason: "no project deletes here" });
    expect(await decideServeRequest(bound, request("updateProject", "PATCH", "/studio/v1/projects/p"))).toMatchObject({ allow: true });
  });

  it("through omega serve a caller allowed projects:write but denied projects:delete gets 403 on delete and the project stays live", async () => {
    const call = await fixture(WRITE_NOT_DELETE);
    const created = await call("POST", "/studio/v1/projects", "alice", { name: "support" });
    expect(created.status).toBe(201);
    const { project } = await created.json() as { project: StudioTracingProject };
    expect((await call("PATCH", `/studio/v1/projects/${project.id}`, "alice", { name: "support desk" })).status).toBe(200);
    expect((await call("DELETE", `/studio/v1/projects/${project.id}`, "alice")).status).toBe(403);
    const live = await call("GET", `/studio/v1/projects/${project.id}`, "alice");
    expect(live.status).toBe(200);
    expect(await live.json()).toMatchObject({ id: project.id, name: "support desk" });
  }, 90_000);

  it("a handler that allows projects:write but denies projects:delete refuses restoreProject", async () => {
    const principal = { kind: "user", id: "alice" } as const;
    const request = (operationId: string) => ({ ...serveActionOf(operationId)!, operationId, method: "POST", pathname: "/studio/v1/projects/p/restore", principal });
    const deny = { allow: false, status: 403, reason: "no project deletes here" } as const;
    const handlers = { "projects:read": () => ({ allow: true }) as const, "projects:write": () => ({ allow: true }) as const, "projects:delete": () => deny };
    expect(await decideServeRequest(handlers, request("restoreProject"))).toEqual(deny);
    expect(await decideServeRequest(handlers, request("updateProject"))).toMatchObject({ allow: true });
    expect(await decideServeRequest(handlers, request("createProject"))).toMatchObject({ allow: true });
  });

  it("through omega serve a caller denied projects:delete gets 403 on restore and the project stays deleted; an allowed caller restores it", async () => {
    const call = await fixture(WRITE_NOT_DELETE);
    const created = await call("POST", "/studio/v1/projects", "alice", { name: "support" });
    expect(created.status).toBe(201);
    const { project } = await created.json() as { project: StudioTracingProject };
    const removed = await call("DELETE", `/studio/v1/projects/${project.id}`, "admin");
    expect(removed.status).toBe(200);
    const refused = await call("POST", `/studio/v1/projects/${project.id}/restore`, "alice");
    expect(refused.status).toBe(403);
    expect(await call("GET", `/studio/v1/projects/${project.id}`, "alice").then((response) => response.status)).toBe(404);
    const restored = await call("POST", `/studio/v1/projects/${project.id}/restore`, "admin");
    expect(restored.status).toBe(200);
    expect(await restored.json()).toMatchObject({ id: project.id, name: "support" });
    expect(await call("GET", `/studio/v1/projects/${project.id}`, "alice").then((response) => response.status)).toBe(200);
  }, 90_000);
});

// With no projects:delete handler, a restore (a projects:delete) is decided by the projects:write handler: its refusal is a 403.
// This holds on the raw table, on the bound table the served path uses (bindThreadResourceAuth, which holds only "*" and asks the
// original table's lookup), and through omega serve.
describe("restoreProject on the served path (bindThreadResourceAuth)", () => {
  it("raw table: a projects:write-only table whose write handler refuses the caller refuses restoreProject", async () => {
    const deny = { allow: false, status: 403, reason: "no project writes here" } as const;
    const principal = { kind: "user", id: "alice" } as const;
    const request = { ...serveActionOf("restoreProject")!, operationId: "restoreProject", method: "POST", pathname: "/studio/v1/projects/p/restore", principal };
    expect(await decideServeRequest({ "projects:write": () => deny }, request)).toEqual(deny);
  });

  it("bound table: a projects:write-only table whose write handler refuses the caller refuses restoreProject", async () => {
    const store = await openStore();
    const deny = { allow: false, status: 403, reason: "no project writes here" } as const;
    const bound = bindThreadResourceAuth({ "projects:write": () => deny }, store)!;
    const principal = { kind: "user", id: "alice" } as const;
    const request = { ...serveActionOf("restoreProject")!, operationId: "restoreProject", method: "POST", pathname: "/studio/v1/projects/p/restore", principal };
    expect(await decideServeRequest(bound, request)).toMatchObject({ allow: false, status: 403 });
  });

  it("through omega serve: a projects:write-only table whose write handler refuses the caller answers 403 on restore and the project stays deleted", async () => {
    const call = await fixture(WRITE_ONLY);
    const created = await call("POST", "/studio/v1/projects", "admin", { name: "support" });
    expect(created.status).toBe(201);
    const { project } = await created.json() as { project: StudioTracingProject };
    expect((await call("DELETE", `/studio/v1/projects/${project.id}`, "admin")).status).toBe(200);
    expect((await call("POST", `/studio/v1/projects/${project.id}/restore`, "alice")).status).toBe(403);
    expect((await call("GET", `/studio/v1/projects/${project.id}`, "admin")).status).toBe(404);
  }, 90_000);

  it("through omega serve an explicit projects:delete handler that allows the caller restores the project", async () => {
    const call = await fixture(DELETE_ALLOWS);
    const created = await call("POST", "/studio/v1/projects", "alice", { name: "support" });
    expect(created.status).toBe(201);
    const { project } = await created.json() as { project: StudioTracingProject };
    expect((await call("DELETE", `/studio/v1/projects/${project.id}`, "alice")).status).toBe(200);
    const restored = await call("POST", `/studio/v1/projects/${project.id}/restore`, "alice");
    expect(restored.status).toBe(200);
    expect(await restored.json()).toMatchObject({ id: project.id, name: "support" });
    expect((await call("GET", `/studio/v1/projects/${project.id}`, "alice")).status).toBe(200);
  }, 90_000);
});
