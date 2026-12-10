import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { parseStudioTracingProject, parseStudioTracingProjectCreated, parseStudioTracingProjectList, STUDIO_LOCAL_ACTOR, STUDIO_RECEIPT_HEADER, StudioClient, withStudioToken } from "@omega/studio-protocol";
import { loadStudioProject } from "../project/entry-loader.js";
import { discoverStudioProject } from "../project/manifest.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/studio-fixture/", import.meta.url));
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function serve(mode?: "serve") {
  const dir = await mkdtemp(path.join(tmpdir(), "studio-projects-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const { project } = await loadStudioProject(discoverStudioProject(FIXTURE));
  const location = path.join(dir, "studio.sqlite");
  const open = async () => {
    const store = await StudioDevStore.open({ location });
    const server = await startStudioServer({ project, devStore: store, ...(mode === undefined ? {} : { identity: { mode } }) });
    let closed = false;
    const close = async () => { if (!closed) { closed = true; await server.close(); store.close(); } };
    cleanups.push(close);
    const api = new StudioClient({ baseUrl: server.url, token: server.token });
    const call = (method: string, route: string, body?: unknown, actor?: string, extra: Record<string, string> = {}) => fetch(server.url + route, withStudioToken(server.token, {
      method, headers: { ...extra, ...(actor === undefined ? {} : { "x-omega-actor": actor }), ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    }));
    // Under omega serve the front decides the run's assistant and sends that with the start; a router run has no preset.
    const decided = mode === "serve" ? { "x-omega-preset-decision": JSON.stringify([{ id: null, readable: true }]) } : {};
    const start = async (project?: string, extra: Record<string, string> = {}) => {
      const response = await call("POST", "/studio/v1/runs", { entry: "router", input: { question: "Which lane?" }, ...(project === undefined ? {} : { project }) }, undefined, { ...decided, ...extra });
      return { response, view: await response.json() as { id: string } };
    };
    return { store, api, call, close, start };
  };
  return { ...(await open()), reopen: open };
}
async function refusal(response: Response, status: number, code: string) {
  expect(response.status).toBe(status);
  expect(await response.json()).toMatchObject({ error: { code, message: expect.any(String) } });
}
const make = async (f: Awaited<ReturnType<typeof serve>>, name: string, extra: Record<string, unknown> = {}) =>
  parseStudioTracingProjectCreated(await (await f.call("POST", "/studio/v1/projects", { name, ...extra })).json()).project;
const runsOf = async (f: Awaited<ReturnType<typeof serve>>, query: string) =>
  (await (await f.call("GET", `/studio/v1/runs${query}`)).json() as { runs: Array<{ id: string }>; total: number }).runs.map((run) => run.id);

describe("tracing projects: the routes", () => {
  it("creates with 201 {protocol, project}, receipts the write with the actor, and reads it back across reopen", async () => {
    const f = await serve();
    const response = await f.call("POST", "/studio/v1/projects", { name: "support", description: "Support lane" });
    expect(response.status).toBe(201);
    const body = await response.json() as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(["project", "protocol"]);
    expect(body.protocol).toBe("studio-project/1");
    const created = parseStudioTracingProject(body.project);
    expect(created).toMatchObject({ name: "support", description: "Support lane", actor: STUDIO_LOCAL_ACTOR, runCount: 0, lastRunAt: null });
    const receipt = response.headers.get(STUDIO_RECEIPT_HEADER);
    expect(receipt).toBeTruthy();
    const receipts = await (await f.call("GET", "/studio/v1/receipts")).text();
    expect(receipts).toContain(receipt!);
    expect(receipts).toContain('"operationId":"createProject"');
    expect(await f.api.getProject(created.id)).toEqual(created);
    await f.close();
    const reopened = await f.reopen();
    expect(parseStudioTracingProject(await (await reopened.call("GET", `/studio/v1/projects/${created.id}`)).json())).toEqual(created);
  }, 30_000);

  it("refuses a duplicate name with 409 project_exists, on create and on rename", async () => {
    const f = await serve();
    const first = await make(f, "alpha");
    const second = await make(f, "beta");
    await refusal(await f.call("POST", "/studio/v1/projects", { name: "alpha" }), 409, "project_exists");
    await refusal(await f.call("PATCH", `/studio/v1/projects/${second.id}`, { name: "alpha" }), 409, "project_exists");
    expect((await f.api.updateProject(first.id, { name: "alpha" })).name).toBe("alpha");
    expect((await f.api.listProjects()).items).toHaveLength(2);
  }, 30_000);

  it("answers 404 project_not_found for an unknown id on get, update and delete", async () => {
    const f = await serve();
    await refusal(await f.call("GET", "/studio/v1/projects/absent"), 404, "project_not_found");
    await refusal(await f.call("PATCH", "/studio/v1/projects/absent", { name: "x" }), 404, "project_not_found");
    await refusal(await f.call("DELETE", "/studio/v1/projects/absent"), 404, "project_not_found");
  }, 30_000);

  it("refuses invalid bodies before storing anything", async () => {
    const f = await serve();
    for (const body of [{}, { name: "" }, { name: " lead" }, { name: "has/slash" }, { name: "n", extra: 1 }, { name: "n", description: "" }, { name: "n", description: "d".repeat(2001) }]) {
      await refusal(await f.call("POST", "/studio/v1/projects", body), 400, "invalid_request");
    }
    const kept = await make(f, "kept");
    for (const body of [{}, { name: null }, { name: "bad/name" }, { id: "x" }]) await refusal(await f.call("PATCH", `/studio/v1/projects/${kept.id}`, body), 400, "invalid_request");
    expect((await f.api.listProjects()).items.map((item) => item.name)).toEqual(["kept"]);
  }, 30_000);

  it("updates the name and description, and a null description clears it", async () => {
    const f = await serve();
    const project = await make(f, "alpha", { description: "first" });
    expect(await f.api.updateProject(project.id, { description: null })).toMatchObject({ name: "alpha", description: null });
    expect(await f.api.updateProject(project.id, { name: "renamed", description: "second" })).toMatchObject({ id: project.id, name: "renamed", description: "second" });
    expect(await f.api.getProject(project.id)).toMatchObject({ name: "renamed", description: "second" });
  }, 30_000);

  it("lists newest first and pages with limit and an opaque cursor", async () => {
    const f = await serve();
    const ids: string[] = [];
    for (const name of ["p1", "p2", "p3", "p4", "p5"]) ids.push((await make(f, name)).id);
    const page = async (query: string) => parseStudioTracingProjectList(await (await f.call("GET", `/studio/v1/projects${query}`)).json());
    const first = await page("?limit=2");
    expect(first.items.map((item) => item.id)).toEqual([ids[4], ids[3]]);
    expect(typeof first.nextCursor).toBe("string");
    const second = await page(`?limit=2&cursor=${encodeURIComponent(first.nextCursor!)}`);
    expect(second.items.map((item) => item.id)).toEqual([ids[2], ids[1]]);
    const third = await page(`?limit=2&cursor=${encodeURIComponent(second.nextCursor!)}`);
    expect(third).toMatchObject({ items: [{ id: ids[0] }], nextCursor: null });
    expect((await page("")).items).toHaveLength(5);
    for (const query of ["?limit=0", "?limit=201", "?limit=x", "?cursor=garbage", "?other=1"]) await refusal(await f.call("GET", `/studio/v1/projects${query}`), 400, "invalid_request");
    expect((await f.call("GET", "/studio/v1/projects?limit=200")).status).toBe(200);
  }, 30_000);

  it("the same Idempotency-Key replays the first answer, refuses another body with 422, and keeps one project", async () => {
    const f = await serve();
    const key = { "idempotency-key": "project-key-1" };
    const first = await f.call("POST", "/studio/v1/projects", { name: "keyed" }, undefined, key);
    expect(first.status).toBe(201);
    const firstBody = await first.json();
    const replay = await f.call("POST", "/studio/v1/projects", { name: "keyed" }, undefined, key);
    expect(replay.status).toBe(201);
    expect(replay.headers.get("idempotent-replayed")).toBe("true");
    expect(await replay.json()).toEqual(firstBody);
    await refusal(await f.call("POST", "/studio/v1/projects", { name: "other" }, undefined, key), 422, "idempotency_conflict");
    expect((await f.api.listProjects()).items).toHaveLength(1);
  }, 30_000);

  it("under omega serve an unidentified caller gets 403 actor_required on every write and nothing is stored", async () => {
    const f = await serve("serve");
    await refusal(await f.call("POST", "/studio/v1/projects", { name: "anon" }), 403, "actor_required");
    expect((await f.api.listProjects()).items).toEqual([]);
    const made = parseStudioTracingProjectCreated(await (await f.call("POST", "/studio/v1/projects", { name: "named" }, "alice")).json()).project;
    expect(made.actor).toBe("alice");
    await refusal(await f.call("PATCH", `/studio/v1/projects/${made.id}`, { name: "renamed" }), 403, "actor_required");
    await refusal(await f.call("DELETE", `/studio/v1/projects/${made.id}`), 403, "actor_required");
    expect(await f.api.getProject(made.id)).toMatchObject({ name: "named" });
    expect((await f.call("DELETE", `/studio/v1/projects/${made.id}`, undefined, "bob")).status).toBe(200);
  }, 30_000);
});

describe("tracing projects: runs", () => {
  it("createRun takes a project by id or by exact name, stores the id, and counts it", async () => {
    const f = await serve();
    const project = await make(f, "support");
    const byId = await f.start(project.id);
    const byName = await f.start("support");
    const plain = await f.start();
    expect([byId.response.status, byName.response.status, plain.response.status]).toEqual([200, 200, 200]);
    expect((await runsOf(f, `?project=${project.id}`)).sort()).toEqual([byId.view.id, byName.view.id].sort());
    const counted = await f.api.getProject(project.id);
    expect(counted.runCount).toBe(2);
    expect(typeof counted.lastRunAt).toBe("string");
    expect((await f.api.listProjects()).items[0]).toMatchObject({ id: project.id, runCount: 2 });
    // The tag is the project's id, never a field of the run itself.
    expect(JSON.stringify(await f.api.getRun(byName.view.id))).not.toContain("support");
  }, 60_000);

  it("an unknown project is 404 project_not_found and nothing starts", async () => {
    const f = await serve();
    const before = (await runsOf(f, "")).length;
    const unknown = await f.start("absent") as unknown as { response: Response; view: unknown };
    expect(unknown.response.status).toBe(404);
    expect(unknown.view).toMatchObject({ error: { code: "project_not_found", message: expect.any(String) } });
    expect(await runsOf(f, "")).toHaveLength(before);
    for (const project of ["", 1, "p".repeat(129)]) {
      await refusal(await f.call("POST", "/studio/v1/runs", { entry: "router", input: {}, project }), 400, "invalid_run");
    }
  }, 30_000);

  it("?project= takes an id, combines with the other filters, and an unknown id is an empty page", async () => {
    const f = await serve();
    const project = await make(f, "alpha");
    const tagged = await f.start(project.id);
    await f.start();
    expect(await runsOf(f, `?project=${project.id}&status=succeeded`)).toEqual([tagged.view.id]);
    expect(await runsOf(f, `?project=${project.id}&status=failed`)).toEqual([]);
    const missing = await (await f.call("GET", "/studio/v1/runs?project=absent")).json() as { runs: unknown[]; total: number; nextOffset: number | null };
    expect(missing).toEqual({ runs: [], total: 0, nextOffset: null });
    // A name is not an id here.
    expect(await runsOf(f, "?project=alpha")).toEqual([]);
  }, 60_000);

  it("deleting a project keeps its runs, which lose the tag and match no ?project= filter", async () => {
    const f = await serve();
    const project = await make(f, "alpha");
    const tagged = await f.start(project.id);
    const deleted = await f.call("DELETE", `/studio/v1/projects/${project.id}`);
    expect(deleted.status).toBe(200);
    expect(await deleted.json()).toEqual({ protocol: "studio-project/1", id: project.id, deleted: true, restoreUntil: expect.any(String) });
    await refusal(await f.call("GET", `/studio/v1/projects/${project.id}`), 404, "project_not_found");
    expect(await runsOf(f, "")).toContain(tagged.view.id);
    expect(await runsOf(f, `?project=${project.id}`)).toEqual([]);
    // The name is free again, and a new project of it starts empty.
    const again = await make(f, "alpha");
    expect(again.id).not.toBe(project.id);
    expect(again.runCount).toBe(0);
  }, 60_000);

  it("the tag survives a reopen, and deleting a tagged run lowers the count", async () => {
    const f = await serve();
    const project = await make(f, "alpha");
    const tagged = await f.start(project.id);
    await f.close();
    const reopened = await f.reopen();
    expect(await (async () => (await (await reopened.call("GET", `/studio/v1/runs?project=${project.id}`)).json() as { runs: Array<{ id: string }> }).runs.map((run) => run.id))()).toEqual([tagged.view.id]);
    expect((await reopened.api.deleteRun(tagged.view.id)).deleted).toBe(tagged.view.id);
    expect((await reopened.api.getProject(project.id)).runCount).toBe(0);
  }, 60_000);

  it("a rerun keeps the original run's project unless it names another", async () => {
    const f = await serve();
    const alpha = await make(f, "alpha");
    const original = await f.start(alpha.id);
    const rerun = await f.call("POST", `/studio/v1/runs/${original.view.id}/rerun`, {});
    expect(rerun.status).toBe(200);
    const again = (await rerun.json() as { id: string }).id;
    expect((await runsOf(f, `?project=${alpha.id}`)).sort()).toEqual([original.view.id, again].sort());
  }, 60_000);

  it("a caller whose runs are filter-scoped sees null counts, and never a run outside the filter", async () => {
    const f = await serve("serve");
    const project = parseStudioTracingProjectCreated(await (await f.call("POST", "/studio/v1/projects", { name: "alpha" }, "alice", { "x-omega-thread-stamp": JSON.stringify({ owner: "nobody" }) })).json()).project;
    await f.start(project.id);
    expect(await f.api.getProject(project.id)).toMatchObject({ runCount: 1 });
    const scope = { "x-omega-thread-scope": JSON.stringify({ owner: "nobody" }) };
    const scoped = parseStudioTracingProject(await (await f.call("GET", `/studio/v1/projects/${project.id}`, undefined, undefined, scope)).json());
    expect(scoped).toMatchObject({ name: "alpha", runCount: null, lastRunAt: null });
    const list = parseStudioTracingProjectList(await (await f.call("GET", "/studio/v1/projects", undefined, undefined, scope)).json());
    expect(list.items[0]).toMatchObject({ name: "alpha", runCount: null, lastRunAt: null });
    const runs = await (await f.call("GET", `/studio/v1/runs?project=${project.id}`, undefined, undefined, scope)).json() as { runs: unknown[]; total: number };
    expect(runs).toMatchObject({ runs: [], total: 0 });
  }, 60_000);
});

describe("tracing projects: stamps and scope (omega serve)", () => {
  const stampOf = (owner: string) => ({ "x-omega-thread-stamp": JSON.stringify({ owner }) });
  const scopeOf = (owner: string) => ({ "x-omega-thread-scope": JSON.stringify({ owner }) });
  const projectNamed = async (f: Awaited<ReturnType<typeof serve>>, name: string, owner?: string) =>
    parseStudioTracingProjectCreated(await (await f.call("POST", "/studio/v1/projects", { name }, "alice", owner === undefined ? {} : stampOf(owner))).json()).project;
  /** A refusal's bytes with the id it names replaced. */
  const masked = (text: string, id: string) => text.split(id).join("<id>");

  it("a stamped project is read, renamed and deleted only under a scope its stamp satisfies; the stamp is never shown", async () => {
    const f = await serve("serve");
    const mine = await projectNamed(f, "mine", "alice");
    expect(JSON.stringify(mine)).not.toMatch(/stamp|owner/);
    const route = `/studio/v1/projects/${mine.id}`;
    expect((await f.call("GET", route, undefined, undefined, scopeOf("alice"))).status).toBe(200);
    expect((await f.call("PATCH", route, { name: "mine-2" }, "alice", scopeOf("alice"))).status).toBe(200);
    const unknown = await f.call("GET", "/studio/v1/projects/project_absent", undefined, undefined, scopeOf("bob"));
    expect(unknown.status).toBe(404);
    const unknownText = await unknown.text();
    for (const [method, body] of [["GET", undefined], ["PATCH", { name: "taken" }], ["DELETE", undefined]] as const) {
      const refused = await f.call(method, route, body, "bob", scopeOf("bob"));
      expect([method, refused.status]).toEqual([method, 404]);
      expect(masked(await refused.text(), mine.id)).toBe(masked(unknownText, "project_absent"));
    }
    expect((await f.api.getProject(mine.id)).name).toBe("mine-2");
    expect((await f.call("DELETE", route, undefined, "alice", scopeOf("alice"))).status).toBe(200);
  }, 60_000);

  it("an unstamped project is shown to an unscoped caller only", async () => {
    const f = await serve("serve");
    const old = await projectNamed(f, "old");
    const scoped = await f.call("GET", `/studio/v1/projects/${old.id}`, undefined, undefined, scopeOf("alice"));
    expect(scoped.status).toBe(404);
    expect(parseStudioTracingProjectList(await (await f.call("GET", "/studio/v1/projects", undefined, undefined, scopeOf("alice"))).json()).items).toEqual([]);
    expect((await f.api.getProject(old.id)).name).toBe("old");
    expect(parseStudioTracingProjectList(await (await f.call("GET", "/studio/v1/projects")).json()).items.map((item) => item.id)).toEqual([old.id]);
  }, 60_000);

  it("a scoped list shows and pages only the projects stamped into its scope", async () => {
    const f = await serve("serve");
    const a = [await projectNamed(f, "a1", "alice"), await projectNamed(f, "b1", "bob"), await projectNamed(f, "a2", "alice"), await projectNamed(f, "a3", "alice")];
    const first = parseStudioTracingProjectList(await (await f.call("GET", "/studio/v1/projects?limit=2", undefined, undefined, scopeOf("alice"))).json());
    expect(first.items.map((item) => item.name)).toEqual(["a3", "a2"]);
    expect(first.nextCursor).not.toBeNull();
    const second = parseStudioTracingProjectList(await (await f.call("GET", `/studio/v1/projects?limit=2&cursor=${first.nextCursor}`, undefined, undefined, scopeOf("alice"))).json());
    expect(second.items.map((item) => item.name)).toEqual(["a1"]);
    expect(second.nextCursor).toBeNull();
    expect(a).toHaveLength(4);
  }, 60_000);

  it("a run names a project only inside its scope: another scope's, by id or name, is the unknown-project 404 and nothing starts", async () => {
    const f = await serve("serve");
    const theirs = await projectNamed(f, "theirs", "bob");
    const mine = await projectNamed(f, "mine", "alice");
    const unknown = await f.start("absent", scopeOf("alice"));
    expect(unknown.response.status).toBe(404);
    for (const reference of [theirs.id, "theirs"]) {
      const refused = await f.start(reference, scopeOf("alice"));
      expect([reference, refused.response.status]).toEqual([reference, 404]);
      expect(JSON.stringify(refused.view).split(reference).join("<ref>")).toBe(JSON.stringify(unknown.view).split("absent").join("<ref>"));
    }
    expect(await runsOf(f, "")).toEqual([]);
    expect((await f.start("mine", scopeOf("alice"))).response.status).toBe(200);
    expect((await f.start(mine.id, scopeOf("alice"))).response.status).toBe(200);
  }, 60_000);

  it("?project= under a scope that does not cover the project is an empty page", async () => {
    const f = await serve("serve");
    const theirs = await projectNamed(f, "theirs", "bob");
    await f.start(theirs.id);
    expect(await runsOf(f, `?project=${theirs.id}`)).toHaveLength(1);
    const page = await (await f.call("GET", `/studio/v1/runs?project=${theirs.id}`, undefined, undefined, scopeOf("alice"))).json() as { runs: unknown[]; total: number };
    expect(page).toMatchObject({ runs: [], total: 0 });
  }, 60_000);

  it("a scoped caller's counts are null, and an unscoped caller's are unchanged", async () => {
    const f = await serve("serve");
    const mine = await projectNamed(f, "mine", "alice");
    await f.start(mine.id);
    expect(await f.api.getProject(mine.id)).toMatchObject({ runCount: 1 });
    expect(parseStudioTracingProject(await (await f.call("GET", `/studio/v1/projects/${mine.id}`, undefined, undefined, scopeOf("alice"))).json())).toMatchObject({ runCount: null, lastRunAt: null });
  }, 60_000);

  it("run list items carry their project id, or null", async () => {
    const f = await serve();
    const project = await make(f, "alpha");
    const tagged = await f.start(project.id), plain = await f.start();
    const page = await (await f.call("GET", "/studio/v1/runs")).json() as { runs: Array<{ id: string; project?: string | null }> };
    expect(page.runs.find((run) => run.id === tagged.view.id)?.project).toBe(project.id);
    expect(page.runs.find((run) => run.id === plain.view.id)?.project).toBeNull();
    await f.call("DELETE", `/studio/v1/projects/${project.id}`);
    expect(((await (await f.call("GET", "/studio/v1/runs")).json()) as { runs: Array<{ id: string; project?: string | null }> }).runs.find((run) => run.id === tagged.view.id)?.project).toBeNull();
  }, 60_000);

  it("a project name may hold spaces, but not start with one", async () => {
    const f = await serve();
    expect((await make(f, "Support lane 2")).name).toBe("Support lane 2");
    expect((await f.call("POST", "/studio/v1/projects", { name: " lead" })).status).toBe(400);
  }, 60_000);
});
