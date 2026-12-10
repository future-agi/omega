// The run side of tracing projects behind its map (projects/run-projects.ts): a run's project is written once, so a later tag
// leaves the first in place on every store, and deleting a project removes its runs' tags from the run store first, so a
// failure there leaves the project and its tags as they were and the route answers that failure.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { parseStudioTracingProjectCreated, withStudioToken } from "@omega/studio-protocol";
import { loadStudioProject } from "../project/entry-loader.js";
import { discoverStudioProject } from "../project/manifest.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { studioTracingProjects } from "./store.js";
import { sqliteRunProjectMap } from "./run-projects.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/studio-fixture/", import.meta.url));
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function serve(prepare?: (store: StudioDevStore) => void) {
  const dir = await mkdtemp(path.join(tmpdir(), "studio-run-projects-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const { project } = await loadStudioProject(discoverStudioProject(FIXTURE));
  const store = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  prepare?.(store);
  const server = await startStudioServer({ project, devStore: store });
  cleanups.push(async () => { await server.close(); store.close(); });
  const call = (method: string, route: string, body?: unknown) => fetch(server.url + route, withStudioToken(server.token, {
    method, headers: body === undefined ? {} : { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) })
  }));
  const make = async (name: string) => parseStudioTracingProjectCreated(await (await call("POST", "/studio/v1/projects", { name })).json()).project;
  const start = async (projectRef: string) => {
    const response = await call("POST", "/studio/v1/runs", { entry: "router", input: { question: "Which lane?" }, project: projectRef });
    expect(response.status).toBe(200);
    return (await response.json() as { id: string }).id;
  };
  const runsOf = async (query: string) => (await (await call("GET", `/studio/v1/runs${query}`)).json() as { runs: Array<{ id: string }> }).runs.map((run) => run.id);
  return { store, call, make, start, runsOf };
}

describe("tracing projects: the run → project map", () => {
  it("on the SQLite store a run keeps its first project: a later tag does not move it", async () => {
    const f = await serve();
    const alpha = await f.make("alpha"), beta = await f.make("beta");
    const run = await f.start(alpha.id);
    await studioTracingProjects(f.store).tag(run, beta.id);
    expect(await f.runsOf(`?project=${alpha.id}`)).toEqual([run]);
    expect(await f.runsOf(`?project=${beta.id}`)).toEqual([]);
    expect(await studioTracingProjects(f.store).projectOf(run)).toBe(alpha.id);
  }, 60_000);

  it("on the SQLite store a tag whose run never got a row is not counted, never listed, and stays with its deleted project for a restore", async () => {
    const f = await serve();
    const alpha = await f.make("alpha");
    const live = await f.start(alpha.id);
    // A queued run abandoned before its row was written leaves its tag behind: the foreign key is set aside to make one.
    f.store.sqlite.exec("PRAGMA foreign_keys = OFF");
    try { f.store.sqlite.prepare("INSERT INTO studio_run_projects(run_id, project_id) VALUES (?, ?)").run("workflow_run_never_written", alpha.id); }
    finally { f.store.sqlite.exec("PRAGMA foreign_keys = ON"); }
    const tracing = studioTracingProjects(f.store);
    expect([...(await tracing.runIdsOf(alpha.id))].sort()).toEqual([live, "workflow_run_never_written"].sort());
    // The last run time is the run row's own created_at (the run list's createdAt can be stamped a clock tick apart).
    const createdAt = (f.store.sqlite.prepare("SELECT created_at FROM studio_runs WHERE id = ?").get(live) as { created_at: string }).created_at;
    expect(Object.fromEntries(await tracing.stats([alpha.id]))).toEqual({ [alpha.id]: { runCount: 1, lastRunAt: createdAt } });
    expect(await f.runsOf(`?project=${alpha.id}`)).toEqual([live]);
    expect((await f.call("DELETE", `/studio/v1/projects/${alpha.id}`)).status).toBe(200);
    expect(await f.runsOf(`?project=${alpha.id}`)).toEqual([]);
    expect(f.store.sqlite.prepare("SELECT COUNT(*) AS n FROM studio_run_projects WHERE project_id = ?").get(alpha.id)).toEqual({ n: 2 });
  }, 60_000);

  it("a tag naming a project that has no row names no project on the run's list item, and that id's filter is an empty page", async () => {
    const f = await serve();
    const alpha = await f.make("alpha");
    const run = await f.start(alpha.id);
    // A tag left behind for a project that is gone (on Postgres no foreign key ties the two): the foreign key is set aside to make one.
    f.store.sqlite.exec("PRAGMA foreign_keys = OFF");
    try { f.store.sqlite.prepare("UPDATE studio_run_projects SET project_id = ? WHERE run_id = ?").run("project_gone", run); }
    finally { f.store.sqlite.exec("PRAGMA foreign_keys = ON"); }
    const listed = ((await (await f.call("GET", "/studio/v1/runs")).json()) as { runs: Array<{ id: string; project: string | null }> }).runs.find((item) => item.id === run);
    expect(listed?.project).toBeNull();
    expect(await f.runsOf("?project=project_gone")).toEqual([]);
  }, 60_000);

  it("on the SQLite store tagsOf reads only the runs it is given", async () => {
    const f = await serve();
    const alpha = await f.make("alpha");
    const first = await f.start(alpha.id), second = await f.start(alpha.id);
    const map = sqliteRunProjectMap(f.store.sqlite);
    expect([...map.tagsOf([first, "workflow_run_none"])]).toEqual([[first, alpha.id]]);
    expect([...map.tagsOf([second, first])].sort()).toEqual([[first, alpha.id], [second, alpha.id]].sort());
    expect(map.tagsOf([]).size).toBe(0);
  }, 60_000);

  it("a rerun of a run whose tag names a project with no row starts untagged", async () => {
    const f = await serve();
    const alpha = await f.make("alpha");
    const original = await f.start(alpha.id);
    // A tag left for a project that is gone: the foreign key is set aside to make one.
    f.store.sqlite.exec("PRAGMA foreign_keys = OFF");
    try { f.store.sqlite.prepare("UPDATE studio_run_projects SET project_id = ? WHERE run_id = ?").run("project_gone", original); }
    finally { f.store.sqlite.exec("PRAGMA foreign_keys = ON"); }
    const rerun = await f.call("POST", `/studio/v1/runs/${original}/rerun`, {});
    const body = await rerun.json() as { id: string };
    expect(rerun.status, JSON.stringify(body)).toBe(200);
    expect(await studioTracingProjects(f.store).projectOf(body.id)).toBeUndefined();
  }, 60_000);

  it("a project delete leaves the run store alone: its runs keep their tags, and a restore brings them back", async () => {
    const f = await serve((store) => {
      // The store's own map, with a removal that fails: a delete that asked the run store for it would answer 500.
      const own = (store as unknown as { runProjects?: Record<string, unknown> }).runProjects ?? {};
      Object.defineProperty(store, "runProjects", {
        configurable: true,
        value: { ...own, removeProject: () => Promise.reject(new Error("The run store could not remove a project's run tags.")) }
      });
    });
    const alpha = await f.make("alpha");
    const run = await f.start(alpha.id);
    expect((await f.call("DELETE", `/studio/v1/projects/${alpha.id}`)).status).toBe(200);
    expect((await f.call("GET", `/studio/v1/projects/${alpha.id}`)).status).toBe(404);
    expect(await f.runsOf(`?project=${alpha.id}`)).toEqual([]);
    expect((await f.call("POST", `/studio/v1/projects/${alpha.id}/restore`)).status).toBe(200);
    expect(await f.runsOf(`?project=${alpha.id}`)).toEqual([run]);
  }, 60_000);
});
