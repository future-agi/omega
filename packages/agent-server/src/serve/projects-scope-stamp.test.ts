// Tracing projects are stamped and scoped like presets, through the real serve front, proxy, Studio worker and SQLite store. A
// project created under a stamping decision carries that stamp; a caller whose projects decision carries a filter lists, reads,
// renames and deletes only projects stamped into it, and names only those on a run. Anything else answers as an unknown id does.
// Deterministic local fixture, never a live provider.
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { StudioDevStore } from "@omega/studio";
import { afterEach, describe, expect, it } from "vitest";
import { startAgentServer } from "./agent-server.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture/", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega/", import.meta.url));
const TOKEN = "synthetic-projects-scope-stamp-token-0000000000000";
const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

// Header identities are deterministic test credentials, not a production authentication example. `root` is unscoped; `carol`'s
// create decision carries a filter her stamp does not satisfy.
const POLICY = `
  const SCOPED = ['listProjects', 'getProject', 'updateProject', 'deleteProject', 'createRun', 'createThreadRun', 'createThreadRunStream', 'listRuns'];
  export const auth = {
    authenticate: ({ headers }) => ({ kind: 'user', id: typeof headers['x-fixture-user'] === 'string' ? headers['x-fixture-user'] : 'alice' }),
    auth: { '*': request => {
      const user = request.principal.id;
      if (request.operationId === 'createThread') return { allow: true, metadata: { owner: user } };
      if (request.operationId === 'createProject') {
        if (user === 'root') return { allow: true };
        if (user === 'carol') return { allow: true, filter: { owner: 'carol' }, metadata: { owner: 'someone-else' } };
        return { allow: true, filter: { owner: user }, metadata: { owner: user } };
      }
      if (SCOPED.includes(request.operationId) && user !== 'root') return { allow: true, filter: { owner: user }, ...(request.operationId === 'createRun' ? { metadata: { owner: user } } : {}) };
      return { allow: true };
    } }
  };
`;

async function fixture() {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "projects-scope-stamp-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await cp(FIXTURE, dir, { recursive: true });
  const manifest = JSON.parse(await readFile(path.join(dir, "omega.studio.json"), "utf8")) as Record<string, unknown>;
  await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({ ...manifest, auth: { path: "./auth.mjs:auth" } }));
  await writeFile(path.join(dir, "auth.mjs"), POLICY);
  const storePath = path.join(dir, "runs.sqlite");
  // A project written before projects were stamped: no stamp.
  const seed = await StudioDevStore.open({ location: storePath });
  seed.sqlite.prepare("INSERT INTO studio_projects(id, name, description, actor, created_at) VALUES (?, ?, ?, ?, ?)").run("project_legacy", "legacy-secret", "old", "someone", "2026-01-01T00:00:00.000Z");
  seed.close();
  const server = await startAgentServer({ projectPath: dir, port: 0, token: TOKEN, storePath, env: { ...process.env, OMEGA_RUN_SOURCE: "check" } });
  cleanups.push(() => server.close());
  const call = async (method: string, pathname: string, user: string, body?: unknown) => {
    const response = await fetch(server.url + pathname, {
      method, headers: { authorization: `Bearer ${TOKEN}`, "x-fixture-user": user, "x-omega-actor": user, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(15_000)
    });
    const text = await response.text();
    return { status: response.status, text, json: (): any => JSON.parse(text) };
  };
  const create = async (user: string, name: string) => {
    const made = await call("POST", "/studio/v1/projects", user, { name });
    expect([name, made.status, made.text]).toEqual([name, 201, made.text]);
    return made.json().project.id as string;
  };
  const listed = async (user: string) => (await call("GET", "/studio/v1/projects", user)).json().items.map((p: { id: string }) => p.id).sort() as string[];
  // A thread run: the thread is stamped for its caller, and a thread run's project is resolved in the caller's scope too.
  const threadRun = async (user: string, project?: string) => {
    const made = await call("POST", "/studio/v1/threads", user, {});
    expect(made.status, made.text).toBe(201);
    return call("POST", `/studio/v1/threads/${made.json().id}/runs`, user, { entry: "greet", input: "Ada", ...(project === undefined ? {} : { project }) });
  };
  const runs = async (user: string, query = "") => (await call("GET", `/studio/v1/runs${query}`, user)).json() as { runs: { id: string; project?: string | null }[]; total: number };
  const threadRunStream = async (user: string, project: string) => {
    const made = await call("POST", "/studio/v1/threads", user, {});
    expect(made.status, made.text).toBe(201);
    return call("POST", `/studio/v1/threads/${made.json().id}/runs/stream`, user, { entry: "greet", input: "Ada", project });
  };
  const statelessRun = (user: string, project: string) => call("POST", "/studio/v1/runs", user, { entry: "greet", input: "Ada", project });
  const rename = (user: string, id: string, name: string) => call("PATCH", `/studio/v1/projects/${id}`, user, { name });
  const createRaw = (user: string, name: string) => call("POST", "/studio/v1/projects", user, { name });
  return { call, create, createRaw, rename, listed, runs, threadRun, threadRunStream, statelessRun, legacy: "project_legacy" };
}
/** A refusal's bytes with the id it names replaced, so two refusals compare as the same answer. */
const masked = (text: string, ...names: string[]) => names.reduce((out, name) => out.split(name).join("<id>"), text);

describe("tracing project scope", () => {
  it("a scoped create is stamped for its owner, and a scoped list shows only that scope's projects", { timeout: 60_000 }, async () => {
    const f = await fixture();
    const a = await f.create("alice", "alice-proj"), b = await f.create("bob", "bob-proj");
    expect(await f.listed("alice")).toEqual([a]);
    expect(await f.listed("bob")).toEqual([b]);
    expect((await f.call("GET", "/studio/v1/projects", "alice")).text).not.toMatch(/bob-proj|legacy-secret/);
  });

  it("an unscoped caller is unchanged: it lists every project, stamped or not, with counts", { timeout: 60_000 }, async () => {
    const f = await fixture();
    const a = await f.create("alice", "alice-proj"), b = await f.create("bob", "bob-proj");
    expect(await f.listed("root")).toEqual([a, b, f.legacy].sort());
    const one = await f.call("GET", `/studio/v1/projects/${a}`, "root");
    expect(one.status).toBe(200);
    expect(one.json()).toMatchObject({ name: "alice-proj", runCount: 0 });
    expect((await f.call("PATCH", `/studio/v1/projects/${f.legacy}`, "root", { name: "legacy-renamed" })).status).toBe(200);
  });

  it("another scope's project and an unstamped one answer a read, rename or delete exactly as an unknown id does", { timeout: 60_000 }, async () => {
    const f = await fixture();
    const b = await f.create("bob", "bob-proj");
    for (const [method, body] of [["GET", undefined], ["PATCH", { name: "taken-over" }], ["DELETE", undefined]] as const) {
      const unknown = await f.call(method, "/studio/v1/projects/project_absent", "alice", body);
      expect([method, unknown.status]).toEqual([method, 404]);
      for (const id of [b, f.legacy]) {
        const refused = await f.call(method, `/studio/v1/projects/${id}`, "alice", body);
        expect([method, id, refused.status]).toEqual([method, id, 404]);
        expect(masked(refused.text, id)).toBe(masked(unknown.text, "project_absent"));
        expect(refused.text).not.toMatch(/bob-proj|legacy-secret/);
      }
    }
    // Nothing changed or went away.
    expect((await f.call("GET", `/studio/v1/projects/${b}`, "bob")).json()).toMatchObject({ name: "bob-proj" });
    expect(await f.listed("root")).toContain(f.legacy);
    expect((await f.call("DELETE", `/studio/v1/projects/${b}`, "bob")).status).toBe(200);
  });

  it("a scoped caller reads, renames and deletes its own project, with null counts", { timeout: 60_000 }, async () => {
    const f = await fixture();
    const a = await f.create("alice", "alice-proj");
    expect((await f.call("GET", `/studio/v1/projects/${a}`, "alice")).json()).toMatchObject({ name: "alice-proj", runCount: null, lastRunAt: null });
    expect((await f.call("PATCH", `/studio/v1/projects/${a}`, "alice", { name: "alice-renamed" })).json()).toMatchObject({ name: "alice-renamed", runCount: null });
    expect((await f.call("DELETE", `/studio/v1/projects/${a}`, "alice")).status).toBe(200);
    expect(await f.listed("alice")).toEqual([]);
  });

  it("a run that names another scope's project by id or by name is 404 as for an unknown project, and nothing starts", { timeout: 60_000 }, async () => {
    const f = await fixture();
    const b = await f.create("bob", "bob-proj");
    const start = (project: string) => f.call("POST", "/studio/v1/runs", "alice", { entry: "greet", input: "Ada", project });
    const unknown = await start("absent-proj");
    for (const reference of [b, "bob-proj", f.legacy, "legacy-secret"]) {
      const refused = await start(reference);
      expect([reference, refused.status]).toEqual([reference, 404]);
      expect(masked(refused.text, reference)).toBe(masked(unknown.text, "absent-proj"));
    }
    expect((await f.runs("root")).total).toBe(0);
    const own = await f.create("alice", "alice-proj");
    expect((await start("alice-proj")).status).toBe(200);
    expect((await start(own)).status).toBe(200);
  });

  it("GET /runs?project= with another scope's project id answers as an unknown id does: an empty page", { timeout: 60_000 }, async () => {
    const f = await fixture();
    const b = await f.create("bob", "bob-proj");
    expect((await f.threadRun("bob", b)).status).toBe(200);
    const unknown = await f.call("GET", "/studio/v1/runs?project=project_absent", "alice");
    const other = await f.call("GET", `/studio/v1/runs?project=${b}`, "alice");
    expect(other.status).toBe(200);
    expect(other.text).toBe(unknown.text);
    expect((await f.runs("bob", `?project=${b}`)).total).toBe(1);
  });

  it("a create whose stamp does not satisfy its filter is refused 403 before anything is created", { timeout: 60_000 }, async () => {
    const f = await fixture();
    const refused = await f.call("POST", "/studio/v1/projects", "carol", { name: "carol-proj" });
    expect(refused.status).toBe(403);
    expect(await f.listed("root")).toEqual([f.legacy]);
  });

  it("run list items carry the project they were recorded into, or null", { timeout: 60_000 }, async () => {
    const f = await fixture();
    const a = await f.create("alice", "alice-proj");
    const tagged = await f.threadRun("alice", a), plain = await f.threadRun("alice");
    const page = await f.runs("alice");
    expect(page.runs.find((run) => run.id === tagged.json().id)?.project).toBe(a);
    expect(page.runs.find((run) => run.id === plain.json().id)?.project).toBeNull();
  });
});

describe("a thread run's project tag is scoped by the decision's filter", () => {
  it("another scope's project, by id or by name, and an unstamped one answer the unknown-project 404 on a thread run and a thread run stream, and nothing starts", { timeout: 90_000 }, async () => {
    const f = await fixture();
    const b = await f.create("bob", "bob-proj");
    for (const [label, start] of [["run", f.threadRun], ["stream", f.threadRunStream]] as const) {
      const unknown = await start("alice", "absent-proj");
      expect([label, unknown.status]).toEqual([label, 404]);
      for (const reference of [b, "bob-proj", f.legacy, "legacy-secret"]) {
        const refused = await start("alice", reference);
        expect([label, reference, refused.status]).toEqual([label, reference, 404]);
        expect(masked(refused.text, reference)).toBe(masked(unknown.text, "absent-proj"));
      }
    }
    expect((await f.runs("root")).total).toBe(0);
  });

  it("a covered project still works on a thread run and a thread run stream, by id and by name; an unscoped caller is unchanged", { timeout: 90_000 }, async () => {
    const f = await fixture();
    const own = await f.create("alice", "alice-proj");
    expect((await f.threadRun("alice", "alice-proj")).status).toBe(200);
    expect((await f.threadRun("alice", own)).status).toBe(200);
    expect((await f.threadRunStream("alice", own)).status).toBe(200);
    expect((await f.threadRun("root", f.legacy)).status).toBe(200);
    expect((await f.threadRun("root", "bob-absent")).status).toBe(404);
    const bob = await f.create("bob", "bob-proj");
    expect((await f.threadRun("root", bob)).status).toBe(200);
  });
});

describe("tracing project names are unique per scope", () => {
  it("two scopes create the same name and each lists only its own", { timeout: 60_000 }, async () => {
    const f = await fixture();
    const a = await f.create("alice", "shared"), b = await f.create("bob", "shared");
    expect(a).not.toBe(b);
    expect(await f.listed("alice")).toEqual([a]);
    expect(await f.listed("bob")).toEqual([b]);
  });

  it("a rename to a name only another scope uses succeeds, and a duplicate within one scope stays 409 project_exists", { timeout: 60_000 }, async () => {
    const f = await fixture();
    const a = await f.create("alice", "alice-one"), a2 = await f.create("alice", "alice-two");
    await f.create("bob", "bob-name");
    expect((await f.rename("alice", a, "bob-name")).status).toBe(200);
    const dup = await f.createRaw("alice", "bob-name");
    expect([dup.status, dup.json().error?.code ?? dup.json().code]).toEqual([409, "project_exists"]);
    const clash = await f.rename("alice", a2, "bob-name");
    expect(clash.status).toBe(409);
    expect((await f.createRaw("alice", "alice-two")).status).toBe(409);
  });

  it("an unscoped caller shares the unstamped group: a name an unstamped project holds is 409, a name only a stamped project holds is free", { timeout: 60_000 }, async () => {
    const f = await fixture();
    await f.create("bob", "bob-only");
    expect((await f.createRaw("root", "legacy-secret")).status).toBe(409);
    expect((await f.createRaw("root", "bob-only")).status).toBe(201);
    expect((await f.createRaw("root", "bob-only")).status).toBe(409);
  });

  it("a scoped by-name run tag resolves its own project when another scope has the same name, and never another scope's", { timeout: 90_000 }, async () => {
    const f = await fixture();
    const a = await f.create("alice", "shared"), b = await f.create("bob", "shared");
    await f.create("bob", "bob-only");
    const stateless = await f.statelessRun("alice", "shared"), threaded = await f.threadRun("alice", "shared"), streamed = await f.threadRunStream("alice", "shared");
    expect([stateless.status, threaded.status, streamed.status]).toEqual([200, 200, 200]);
    const page = await f.runs("root");
    expect(page.runs.map((run) => run.project).sort()).toEqual([a, a, a]);
    expect(page.runs.some((run) => run.project === b)).toBe(false);
    for (const start of [f.statelessRun, f.threadRun, f.threadRunStream]) expect((await start("alice", "bob-only")).status).toBe(404);
    const bobRun = await f.statelessRun("bob", "shared");
    expect(bobRun.status).toBe(200);
    expect((await f.runs("root", `?project=${b}`)).total).toBe(1);
  });
});
