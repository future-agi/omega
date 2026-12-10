// Deleting a tracing project or a review queue is decided as the `delete` action, as every other delete is: a handler that allows
// `write` for projects and annotationQueues but refuses `delete` keeps both. The real agent server (front, Studio, worker) on the serve
// fixture; deterministic, no provider.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { startAgentServer } from "./agent-server.js";
import type { ServeAuthHandlers } from "./auth/actions.js";
import { mintServeToken } from "./token.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url));
const TOKEN = mintServeToken();
const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

const refused = () => ({ allow: false as const, status: 403, reason: "No deleting." });
const allowed = () => ({ allow: true as const });

async function serve(auth: ServeAuthHandlers) {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-delete-action-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const server = await startAgentServer({
    projectPath: FIXTURE, port: 0, token: TOKEN, storePath: path.join(dir, "auth.sqlite"), env: { ...process.env, OPENAI_API_KEY: "" },
    authenticate: ({ headers }) => headers["x-omega-project-authorization"] === "Bearer ada" ? { kind: "user", id: "ada" } : null,
    auth
  });
  cleanups.push(() => server.close());
  const call = async (method: string, pathname: string, body?: unknown) => {
    const response = await fetch(server.url + pathname, {
      method, headers: { authorization: `Bearer ${TOKEN}`, "x-omega-project-authorization": "Bearer ada", ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(15_000)
    });
    const text = await response.text();
    return { status: response.status, text };
  };
  const project = async () => {
    const created = await call("POST", "/studio/v1/projects", { name: "support" });
    expect(created.status, created.text).toBe(201);
    return (JSON.parse(created.text) as { project: { id: string } }).project.id;
  };
  const queue = async () => {
    const created = await call("POST", "/studio/v1/annotation-queues", { name: "Review" });
    expect(created.status, created.text).toBe(201);
    return (JSON.parse(created.text) as { queue: { id: string } }).queue.id;
  };
  const caller = async () => {
    const info = await call("GET", "/studio/v1/info");
    expect(info.status, info.text).toBe(200);
    return (JSON.parse(info.text) as { caller: { may: string[] } }).caller.may;
  };
  return { call, project, queue, caller };
}

describe("deleting a project or an annotation queue is the delete action", () => {
  it("write allowed, delete denied: deleting a project or an annotation queue answers 403", async () => {
    const f = await serve({
      "projects:write": allowed, "annotationQueues:write": allowed,
      "projects:delete": refused, "annotationQueues:delete": refused,
      "*": allowed
    });
    const projectId = await f.project(), queueId = await f.queue();
    const project = await f.call("DELETE", `/studio/v1/projects/${projectId}`);
    expect(project.status, project.text).toBe(403);
    const queue = await f.call("DELETE", `/studio/v1/annotation-queues/${queueId}`);
    expect(queue.status, queue.text).toBe(403);
    // Both are still there.
    expect((await f.call("GET", `/studio/v1/projects/${projectId}`)).status).toBe(200);
    expect((await f.call("GET", `/studio/v1/annotation-queues/${queueId}`)).status).toBe(200);
    // The info answer follows the same decision: no delete abilities, but the writes stay.
    const may = await f.caller();
    expect(may).not.toContain("projects:delete");
    expect(may).not.toContain("queues:delete");
    expect(may).toEqual(expect.arrayContaining(["projects:create", "projects:update", "queues:create", "queues:add"]));
  }, 120_000);

  it("write and delete allowed: deleting a project and an annotation queue succeed", async () => {
    const f = await serve({
      "projects:write": allowed, "annotationQueues:write": allowed,
      "projects:delete": allowed, "annotationQueues:delete": allowed,
      "*": allowed
    });
    const projectId = await f.project(), queueId = await f.queue();
    const project = await f.call("DELETE", `/studio/v1/projects/${projectId}`);
    expect(project.status, project.text).toBe(200);
    const queue = await f.call("DELETE", `/studio/v1/annotation-queues/${queueId}`);
    expect(queue.status, queue.text).toBeLessThan(300);
    expect((await f.call("GET", `/studio/v1/projects/${projectId}`)).status).toBe(404);
    expect((await f.call("GET", `/studio/v1/annotation-queues/${queueId}`)).status).toBe(404);
    const may = await f.caller();
    expect(may).toEqual(expect.arrayContaining(["projects:delete", "queues:delete"]));
  }, 120_000);
});

// Served tables with more than one caller: ada is the admin, vera is refused every write; a scoped table stamps each caller's own team.
const admins = (request: { principal: { kind: string; id?: string } }) => request.principal.kind === "user" && request.principal.id === "ada"
  ? { allow: true as const } : { allow: false as const, status: 403, reason: "Admins only." };
const team = (request: { principal: { kind: string; id?: string } }) => {
  const id = request.principal.kind === "user" ? String(request.principal.id) : "none";
  return { allow: true as const, filter: { team: id }, metadata: { team: id } };
};

async function served(auth: ServeAuthHandlers) {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-delete-by-write-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const server = await startAgentServer({
    projectPath: FIXTURE, port: 0, token: TOKEN, storePath: path.join(dir, "auth.sqlite"), env: { ...process.env, OPENAI_API_KEY: "" },
    authenticate: ({ headers }) => {
      const user = /^Bearer (ada|vera)$/.exec(String(headers["x-omega-project-authorization"] ?? ""))?.[1];
      return user === undefined ? null : { kind: "user", id: user };
    },
    auth
  });
  cleanups.push(() => server.close());
  const call = async (user: string, method: string, pathname: string, body?: unknown) => {
    const response = await fetch(server.url + pathname, {
      method, headers: { authorization: `Bearer ${TOKEN}`, "x-omega-project-authorization": `Bearer ${user}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(15_000)
    });
    return { status: response.status, text: await response.text() };
  };
  const kinds = {
    projects: { root: "/studio/v1/projects", made: (text: string) => (JSON.parse(text) as { project: { id: string } }).project.id },
    annotationQueues: { root: "/studio/v1/annotation-queues", made: (text: string) => (JSON.parse(text) as { queue: { id: string } }).queue.id }
  } as const;
  const make = async (resource: keyof typeof kinds, user: string) => {
    const created = await call(user, "POST", kinds[resource].root, { name: `${resource} of ${user}` });
    expect(created.status, created.text).toBe(201);
    return kinds[resource].made(created.text);
  };
  const remove = (resource: keyof typeof kinds, user: string, id: string) => call(user, "DELETE", `${kinds[resource].root}/${id}`);
  const exists = async (resource: keyof typeof kinds, user: string, id: string) => (await call(user, "GET", `${kinds[resource].root}/${id}`)).status === 200;
  return { call, make, remove, exists };
}

describe("on the served path, a project or annotation queue delete with no delete handler is decided by the write handler", () => {
  for (const resource of ["projects", "annotationQueues"] as const) {
    const write = `${resource}:write`;
    it(`${write} only: a caller the write handler refuses gets 403 deleting a ${resource} entry, an allowed caller deletes it`, async () => {
      const f = await served({ [write]: admins });
      const id = await f.make(resource, "ada");
      const refused = await f.remove(resource, "vera", id);
      expect(refused.status, refused.text).toBe(403);
      expect(refused.text).toContain("Admins only.");
      expect(await f.exists(resource, "ada", id)).toBe(true);
      const deleted = await f.remove(resource, "ada", id);
      expect(deleted.status, deleted.text).toBeLessThan(300);
      expect(await f.exists(resource, "ada", id)).toBe(false);
    }, 120_000);

    it(`${write} + * allow-all: a caller the write handler refuses gets 403 deleting a ${resource} entry`, async () => {
      const f = await served({ [write]: admins, "*": () => ({ allow: true as const }) });
      const id = await f.make(resource, "ada");
      const refused = await f.remove(resource, "vera", id);
      expect(refused.status, refused.text).toBe(403);
      expect(await f.exists(resource, "ada", id)).toBe(true);
      expect((await f.remove(resource, "ada", id)).status).toBeLessThan(300);
    }, 120_000);

    it(`${write} + ${resource} key allow-all: a caller the write handler refuses gets 403 deleting a ${resource} entry`, async () => {
      const f = await served({ [write]: admins, [resource]: () => ({ allow: true as const }) });
      const id = await f.make(resource, "ada");
      const refused = await f.remove(resource, "vera", id);
      expect(refused.status, refused.text).toBe(403);
      expect(await f.exists(resource, "ada", id)).toBe(true);
      expect((await f.remove(resource, "ada", id)).status).toBeLessThan(300);
    }, 120_000);

    it(`${write} with a filter: a ${resource} delete is scoped to the caller's own (another scope's is 404, its own is deleted)`, async () => {
      const f = await served({ [write]: team });
      const mine = await f.make(resource, "ada"), theirs = await f.make(resource, "vera");
      const other = await f.remove(resource, "ada", theirs);
      expect(other.status, other.text).toBe(404);
      expect(await f.exists(resource, "vera", theirs)).toBe(true);
      const own = await f.remove(resource, "ada", mine);
      expect(own.status, own.text).toBeLessThan(300);
      expect(await f.exists(resource, "ada", mine)).toBe(false);
    }, 120_000);
  }

  it("projects:delete explicit handler decides on its own, whatever projects:write says (control)", async () => {
    const lenient = await served({ "projects:write": admins, "projects:delete": () => ({ allow: true as const }) });
    const kept = await lenient.make("projects", "ada");
    expect((await lenient.remove("projects", "vera", kept)).status).toBe(200);
    const strict = await served({ "projects:write": () => ({ allow: true as const }), "projects:delete": admins });
    const id = await strict.make("projects", "vera");
    const refused = await strict.remove("projects", "vera", id);
    expect(refused.status, refused.text).toBe(403);
    expect((await strict.remove("projects", "ada", id)).status).toBe(200);
  }, 120_000);
});

// The order a project or annotation queue delete is decided in, one served test per step: each shows the earlier step wins over the later
// one. `<resource>:delete` → `<resource>:write` → `<resource>` → `*` → the default (allow). Every request goes through the bound table.
describe("served (bound table) precedence of a project or annotation queue delete: delete, write, resource key, *, default", () => {
  const allowAll = () => ({ allow: true as const });
  for (const resource of ["projects", "annotationQueues"] as const) {
    const del = `${resource}:delete`, write = `${resource}:write`;
    it(`step 1, ${del} over ${write}: an admins-only ${del} refuses the caller ${write} allows, and an allow-all ${del} lets a caller ${write} refuses delete`, async () => {
      const strict = await served({ [del]: admins, [write]: allowAll, [resource]: allowAll, "*": allowAll });
      const id = await strict.make(resource, "vera");
      const refused = await strict.remove(resource, "vera", id);
      expect(refused.status, refused.text).toBe(403);
      expect(refused.text).toContain("Admins only.");
      expect(await strict.exists(resource, "vera", id)).toBe(true);
      expect((await strict.remove(resource, "ada", id)).status).toBeLessThan(300);
      const lenient = await served({ [del]: allowAll, [write]: admins });
      const kept = await lenient.make(resource, "ada");
      const deleted = await lenient.remove(resource, "vera", kept);
      expect(deleted.status, deleted.text).toBeLessThan(300);
    }, 120_000);

    it(`step 2, ${write} over ${resource} and *: with no ${del}, a caller ${write} refuses gets 403 though ${resource} and * allow`, async () => {
      const f = await served({ [write]: admins, [resource]: allowAll, "*": allowAll });
      const id = await f.make(resource, "ada");
      const refused = await f.remove(resource, "vera", id);
      expect(refused.status, refused.text).toBe(403);
      expect(refused.text).toContain("Admins only.");
      expect(await f.exists(resource, "ada", id)).toBe(true);
      expect((await f.remove(resource, "ada", id)).status).toBeLessThan(300);
    }, 120_000);

    it(`step 3, ${resource} over *: with no ${del} or ${write}, an admins-only ${resource} key refuses the delete though * allows`, async () => {
      const f = await served({ [resource]: admins, "*": allowAll });
      const id = await f.make(resource, "ada");
      const refused = await f.remove(resource, "vera", id);
      expect(refused.status, refused.text).toBe(403);
      expect(await f.exists(resource, "ada", id)).toBe(true);
      expect((await f.remove(resource, "ada", id)).status).toBeLessThan(300);
    }, 120_000);

    it(`step 4, * over the default: with no ${del}, ${write} or ${resource} key, an admins-only * refuses the delete`, async () => {
      const f = await served({ "*": admins });
      const id = await f.make(resource, "ada");
      const refused = await f.remove(resource, "vera", id);
      expect(refused.status, refused.text).toBe(403);
      expect(await f.exists(resource, "ada", id)).toBe(true);
      expect((await f.remove(resource, "ada", id)).status).toBeLessThan(300);
    }, 120_000);

    it(`step 5, the default: a table with no ${del}, ${write}, ${resource} or * handler allows the delete`, async () => {
      const f = await served({ "threads:delete": admins });
      const id = await f.make(resource, "ada");
      const deleted = await f.remove(resource, "vera", id);
      expect(deleted.status, deleted.text).toBeLessThan(300);
      expect(await f.exists(resource, "ada", id)).toBe(false);
    }, 120_000);
  }
});
