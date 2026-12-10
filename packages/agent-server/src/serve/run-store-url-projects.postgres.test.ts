// Tracing projects on a run store URL (Postgres) answer exactly as on the SQLite store (studio projects/projects.test.ts and
// projects-scope.test.ts here): a run started into a project is recorded beside the run in Postgres, counted and filtered; an unknown
// project is the 404; under a scope another scope's project is an empty page and a scoped caller's counts are null; deleting a
// project leaves its runs untagged under every read, keeps their Postgres tags for its restore window and the purge after it removes
// them; a purge whose Postgres step fails keeps the project's row taken and its runs' tags, and the next purge removes both. Stateless runs and runs
// on a thread made just before. Real serve front, proxy, Studio and worker; a deterministic local fixture. Runs only when
// OMEGA_TEST_POSTGRES_URL names a database; without it every case is reported skipped.
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { StudioRunListPage, StudioTracingProject, StudioTracingProjectList } from "@omega/studio-protocol";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startAgentServer, type AgentServerOptions } from "./agent-server.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture/", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega/", import.meta.url));
const TOKEN = "synthetic-run-store-url-projects-token-000000000000";
const url = process.env.OMEGA_TEST_POSTGRES_URL;
const SCHEMA = "omega_studio";
const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

type Admin = { connect(): Promise<void>; query(text: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>; end(): Promise<void> };
async function admin(text: string, values: unknown[] = []): Promise<Record<string, unknown>[]> {
  const { Client } = createRequire(new URL("../../../studio/package.json", import.meta.url))("pg") as { Client: new (config: object) => Admin };
  const client = new Client({ connectionString: url! });
  await client.connect();
  try { return (await client.query(text, values)).rows; } finally { await client.end(); }
}
async function dropSchema(): Promise<void> {
  const testing = await import("@omega/studio/testing") as Record<string, unknown>;
  await (testing.dropPostgresStudioRunStoreSchema as (url: string, schema: string) => Promise<void>)(url!, SCHEMA);
}
const tagOf = async (runId: string) => (await admin(`SELECT project_id FROM "${SCHEMA}".studio_run_projects WHERE run_id = $1`, [runId]))[0]?.project_id;
/** Well past a deleted project's 10 minute restore window (PROJECT_RESTORE_MS in studio projects/store.ts). */
const PAST_WINDOW_MS = 60 * 60_000;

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
  const dir = await mkdtemp(path.join(SCRATCH, "run-store-url-projects-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await cp(FIXTURE, dir, { recursive: true });
  await writeFile(path.join(dir, "auth.mjs"), source);
  await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({
    entries: [{ id: "greet", kind: "workflow", module: "./entries/greet.ts", export: "workflow" }], auth: { path: "./auth.mjs:auth" }
  }));
  const storePath = path.join(dir, "runs.sqlite");
  const server = await startAgentServer({
    projectPath: dir, port: 0, token: TOKEN, storePath, runStoreUrl: url!, env: { ...process.env, OMEGA_RUN_SOURCE: "check" }
  } as AgentServerOptions);
  cleanups.push(() => server.close());
  const call = (method: string, pathname: string, user: string, body?: unknown) => fetch(server.url + pathname, {
    method, headers: { authorization: `Bearer ${TOKEN}`, "x-fixture-user": user, "x-omega-actor": user,
      ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(30_000)
  });
  const run = async (user: string, project?: string) => {
    const response = await call("POST", "/studio/v1/runs", user, { entry: "greet", input: "Ada", ...(project === undefined ? {} : { project }) });
    const result = await response.json();
    expect(response.status, JSON.stringify(result)).toBe(200);
    return result as { id: string };
  };
  const thread = async (user: string) => {
    const response = await call("POST", "/studio/v1/threads", user, {});
    expect(response.status).toBe(201);
    return (await response.json()).id as string;
  };
  const threadRun = async (user: string, threadId: string, project?: string) => {
    const response = await call("POST", `/studio/v1/threads/${threadId}/runs`, user, { entry: "greet", input: "Ada", ...(project === undefined ? {} : { project }) });
    const result = await response.json();
    expect(response.status, JSON.stringify(result)).toBe(200);
    return result as { id: string };
  };
  const project = async (user: string, name: string) => {
    const response = await call("POST", "/studio/v1/projects", user, { name });
    expect(response.status).toBe(201);
    return ((await response.json()) as { project: StudioTracingProject }).project;
  };
  const page = async (user: string, query: string) => {
    const response = await call("GET", `/studio/v1/runs${query}`, user);
    expect(response.status, query).toBe(200);
    return await response.json() as StudioRunListPage;
  };
  const getProject = async (user: string, id: string) => (await (await call("GET", `/studio/v1/projects/${id}`, user)).json()) as StudioTracingProject;
  /** The project's row on the SQLite file (deleted or not), or undefined once the purge has removed it. */
  const projectRow = (id: string) => {
    const db = new DatabaseSync(storePath, { readOnly: true, timeout: 10_000 });
    try { return db.prepare("SELECT name, deleted_at, purged_at FROM studio_projects WHERE id = ?").get(id) as Record<string, unknown> | undefined; } finally { db.close(); }
  };
  /** Moves a deleted project's delete back past its restore window: the next project route's sweep purges it. */
  const pastWindow = (id: string) => {
    const db = new DatabaseSync(storePath, { timeout: 10_000 });
    try {
      const moved = db.prepare("UPDATE studio_projects SET deleted_at = ? WHERE id = ? AND deleted_at IS NOT NULL").run(new Date(Date.now() - PAST_WINDOW_MS).toISOString(), id);
      expect(Number(moved.changes)).toBe(1);
    } finally { db.close(); }
  };
  /** A project route that sweeps first and reads no run store: a restore, which answers 404 for a project purged or taken. */
  const sweep = async (user: string, id: string) => (await call("POST", `/studio/v1/projects/${id}/restore`, user)).status;
  return { call, run, thread, threadRun, project, page, getProject, projectRow, pastWindow, sweep };
}

describe.skipIf(url === undefined || url === "")("tracing projects on a Postgres run store (OMEGA_TEST_POSTGRES_URL)", () => {
  beforeEach(dropSchema);

  it("a run started into a project by id or by name is tagged, counted with the newest run's time, filtered, and named on its list item", async () => {
    const f = await fixture(OPEN);
    const support = await f.project("alice", "support");
    const byId = await f.run("alice", support.id);
    const byName = await f.run("alice", "support");
    const plain = await f.run("alice");
    expect(await tagOf(byId.id)).toBe(support.id);
    expect(await tagOf(plain.id)).toBeUndefined();
    expect((await f.page("alice", `?project=${support.id}`)).runs.map((item) => item.id).sort()).toEqual([byId.id, byName.id].sort());
    expect(await f.page("alice", `?project=${support.id}&status=failed`)).toMatchObject({ runs: [], total: 0 });
    const listed = (await f.page("alice", "")).runs;
    expect(listed.find((item) => item.id === byId.id)?.project).toBe(support.id);
    expect(listed.find((item) => item.id === plain.id)?.project).toBeNull();
    const counted = await f.getProject("alice", support.id);
    expect(counted.runCount).toBe(2);
    // The newest tagged run's created_at as its run row holds it, which is what a project's lastRunAt is the MAX of (on SQLite too).
    // The run list's createdAt is written by another step and can differ from it by a millisecond.
    const newest = (await admin(`SELECT MAX(created_at COLLATE "C") AS last FROM "${SCHEMA}".studio_runs WHERE id = ANY($1::text[])`, [[byId.id, byName.id]]))[0]?.last;
    expect(counted.lastRunAt, JSON.stringify({ counted, newest })).toBe(newest);
    // Against what the run list shows: the same clock and run, so within the write step (1 s) of its newest tagged item.
    const shown = listed.filter((item) => item.id === byId.id || item.id === byName.id).map((item) => Date.parse(item.createdAt)).sort((a, b) => a - b);
    expect(Math.abs(Date.parse(counted.lastRunAt!) - shown.at(-1)!), JSON.stringify({ lastRunAt: counted.lastRunAt, shown })).toBeLessThanOrEqual(1000);
    expect(Date.parse(counted.lastRunAt!) + 1000).toBeGreaterThanOrEqual(shown[0]!);
    const all = await (await f.call("GET", "/studio/v1/projects", "alice")).json() as StudioTracingProjectList;
    expect(all.items.find((item) => item.id === support.id)).toMatchObject({ runCount: 2, lastRunAt: newest });
    // An unknown id and a name are not a project here: an empty page.
    expect(await f.page("alice", "?project=absent")).toEqual({ runs: [], total: 0, nextOffset: null });
    expect(await f.page("alice", "?project=support")).toMatchObject({ runs: [], total: 0 });
  }, 120_000);

  it("an unknown project is the 404 with nothing started", async () => {
    const f = await fixture(OPEN);
    await f.run("alice", (await f.project("alice", "alpha")).id);
    const before = (await f.page("alice", "")).total;
    const unknown = await f.call("POST", "/studio/v1/runs", "alice", { entry: "greet", input: "Ada", project: "absent" });
    expect(unknown.status).toBe(404);
    expect(await unknown.json()).toMatchObject({ error: { code: "project_not_found" } });
    expect((await f.page("alice", "")).total).toBe(before);
  }, 120_000);

  it("a rerun keeps its run's project: both runs are under the project's filter and the rerun's list item names it", async () => {
    const f = await fixture(OPEN);
    const alpha = await f.project("alice", "alpha");
    const original = await f.run("alice", alpha.id);
    const rerun = await f.call("POST", `/studio/v1/runs/${original.id}/rerun`, "alice", {});
    const again = (await rerun.json() as { id: string }).id;
    expect(rerun.status, again).toBe(200);
    expect((await f.page("alice", `?project=${alpha.id}`)).runs.map((item) => item.id).sort()).toEqual([original.id, again].sort());
    expect((await f.page("alice", "")).runs.find((item) => item.id === again)?.project).toBe(alpha.id);
  }, 120_000);

  it("a rerun of a run whose tag names a project with no row starts untagged: the leftover tag is never copied", async () => {
    const f = await fixture(OPEN);
    const original = await f.run("alice");
    // A delete racing a run start can leave a tag for a project that is gone (as in the case below).
    await admin(`INSERT INTO "${SCHEMA}".studio_run_projects (run_id, project_id) VALUES ($1, 'project_gone')`, [original.id]);
    const rerun = await f.call("POST", `/studio/v1/runs/${original.id}/rerun`, "alice", {});
    const again = (await rerun.json() as { id: string }).id;
    expect(rerun.status, again).toBe(200);
    expect((await f.page("alice", "")).runs.find((item) => item.id === again)?.project).toBeNull();
    expect(await tagOf(again)).toBeUndefined();
  }, 120_000);

  it("under a filter scope a caller sees only their own thread runs under ?project=, another scope's project is an empty page, and the counts are null", async () => {
    const f = await fixture(SCOPED);
    const mine = await f.project("alice", "support-a"), theirs = await f.project("bob", "support-b");
    // Each caller's thread is stamped for its owner (createThread); a run on it is inside that owner's runs scope.
    const aliceThread = await f.thread("alice"), bobThread = await f.thread("bob");
    const own = await f.threadRun("alice", aliceThread, mine.id);
    const other = await f.threadRun("bob", bobThread, "support-b");
    expect([await tagOf(own.id), await tagOf(other.id)]).toEqual([mine.id, theirs.id]);
    const page = await f.page("alice", `?project=${mine.id}`);
    expect(page).toMatchObject({ total: 1, nextOffset: null });
    expect(page.runs.map((item) => item.id)).toEqual([own.id]);
    expect((await f.page("bob", `?project=${theirs.id}`)).runs.map((item) => item.id)).toEqual([other.id]);
    expect(await f.page("alice", `?project=${theirs.id}`)).toMatchObject({ runs: [], total: 0 });
    expect(await f.getProject("alice", mine.id)).toMatchObject({ name: "support-a", runCount: null, lastRunAt: null });
    const all = await (await f.call("GET", "/studio/v1/projects", "alice")).json() as StudioTracingProjectList;
    expect(all.items.find((item) => item.id === mine.id)).toMatchObject({ runCount: null, lastRunAt: null });
    expect(JSON.stringify([await f.page("alice", ""), all])).not.toContain(other.id);
  }, 120_000);

  it("deleting a project keeps its runs, which lose the tag; the purge after the restore window removes the tag; the name is free again and its new project starts empty", async () => {
    const f = await fixture(OPEN);
    const alpha = await f.project("alice", "alpha");
    const tagged = await f.run("alice", alpha.id);
    const deleted = await f.call("DELETE", `/studio/v1/projects/${alpha.id}`, "alice");
    expect(deleted.status).toBe(200);
    expect(await deleted.json()).toEqual({ protocol: "studio-project/1", id: alpha.id, deleted: true, restoreUntil: expect.any(String) });
    expect((await f.call("GET", `/studio/v1/projects/${alpha.id}`, "alice")).status).toBe(404);
    const listed = (await f.page("alice", "")).runs.find((item) => item.id === tagged.id);
    expect(listed?.project).toBeNull();
    expect(await f.page("alice", `?project=${alpha.id}`)).toMatchObject({ runs: [], total: 0 });
    // Within the restore window the Postgres mapping is kept for a restore; once the window has passed the purge removes it.
    expect(await tagOf(tagged.id)).toBe(alpha.id);
    f.pastWindow(alpha.id);
    expect(await f.sweep("alice", alpha.id)).toBe(404);
    expect(await tagOf(tagged.id)).toBeUndefined();
    expect(f.projectRow(alpha.id)).toBeUndefined();
    expect((await f.page("alice", "")).runs.find((item) => item.id === tagged.id)?.project).toBeNull();
    expect(await f.page("alice", `?project=${alpha.id}`)).toMatchObject({ runs: [], total: 0 });
    const again = await f.project("alice", "alpha");
    expect(again.id).not.toBe(alpha.id);
    expect((await f.getProject("alice", again.id)).runCount).toBe(0);
  }, 120_000);

  it("a tag whose run never got a row is not counted and never listed, and the project's purge removes it with the rest", async () => {
    const f = await fixture(OPEN);
    const alpha = await f.project("alice", "alpha");
    const live = await f.run("alice", alpha.id);
    // A queued run abandoned before its row was written leaves its tag behind.
    await admin(`INSERT INTO "${SCHEMA}".studio_run_projects (run_id, project_id) VALUES ('workflow_run_never_written', $1)`, [alpha.id]);
    const page = await f.page("alice", `?project=${alpha.id}`);
    expect(page.runs.map((item) => item.id)).toEqual([live.id]);
    expect(page.total).toBe(1);
    // The live run's created_at as Postgres holds it: the value a project's lastRunAt is the MAX of.
    const createdAt = (await admin(`SELECT created_at FROM "${SCHEMA}".studio_runs WHERE id = $1`, [live.id]))[0]?.created_at;
    const counted = await f.getProject("alice", alpha.id);
    expect(counted.runCount, JSON.stringify({ counted, createdAt })).toBe(1);
    expect(counted.lastRunAt, JSON.stringify({ counted, createdAt })).toBe(createdAt);
    expect((await f.call("DELETE", `/studio/v1/projects/${alpha.id}`, "alice")).status).toBe(200);
    const tagged = async () => (await admin(`SELECT run_id FROM "${SCHEMA}".studio_run_projects WHERE project_id = $1`, [alpha.id])).map((row) => row.run_id);
    // The delete keeps both tags for a restore and no read lists them; the purge after the window removes both.
    expect((await tagged()).sort()).toEqual([live.id, "workflow_run_never_written"].sort());
    expect(await f.page("alice", `?project=${alpha.id}`)).toMatchObject({ runs: [], total: 0 });
    f.pastWindow(alpha.id);
    expect(await f.sweep("alice", alpha.id)).toBe(404);
    expect(await tagged()).toEqual([]);
    expect(f.projectRow(alpha.id)).toBeUndefined();
  }, 120_000);

  it("a tag left behind for a project that has no row names no project on the run's list item, and that id's filter is an empty page", async () => {
    const f = await fixture(OPEN);
    const live = await f.run("alice");
    // A delete racing a run start can leave a tag for a project that is gone: no foreign key ties the two stores.
    await admin(`INSERT INTO "${SCHEMA}".studio_run_projects (run_id, project_id) VALUES ($1, 'project_gone')`, [live.id]);
    expect((await f.page("alice", "")).runs.find((item) => item.id === live.id)?.project).toBeNull();
    expect(await f.page("alice", "?project=project_gone")).toEqual({ runs: [], total: 0, nextOffset: null });
  }, 120_000);

  it("a delete leaves Postgres alone and a restore brings the runs back; a purge whose Postgres step fails keeps the project's row and its runs' tags for the next purge", async () => {
    const f = await fixture(OPEN);
    const alpha = await f.project("alice", "alpha");
    const tagged = await f.run("alice", alpha.id);
    await admin(`ALTER TABLE "${SCHEMA}".studio_run_projects RENAME TO studio_run_projects_held`);
    try {
      // The delete only marks the project: with the run tags' table out of reach it still answers, and keeps every tag.
      const deleted = await f.call("DELETE", `/studio/v1/projects/${alpha.id}`, "alice");
      const text = await deleted.text();
      expect(deleted.status, text).toBe(200);
      expect(text).not.toContain(url!);
    } finally {
      await admin(`ALTER TABLE "${SCHEMA}".studio_run_projects_held RENAME TO studio_run_projects`);
    }
    expect(await tagOf(tagged.id)).toBe(alpha.id);
    expect((await f.call("POST", `/studio/v1/projects/${alpha.id}/restore`, "alice")).status).toBe(200);
    expect((await f.call("GET", `/studio/v1/projects/${alpha.id}`, "alice")).status).toBe(200);
    expect((await f.page("alice", `?project=${alpha.id}`)).runs.map((item) => item.id)).toEqual([tagged.id]);
    expect((await f.getProject("alice", alpha.id)).runCount).toBe(1);

    expect((await f.call("DELETE", `/studio/v1/projects/${alpha.id}`, "alice")).status).toBe(200);
    f.pastWindow(alpha.id);
    await admin(`ALTER TABLE "${SCHEMA}".studio_run_projects RENAME TO studio_run_projects_held`);
    try {
      // The purge's Postgres step fails: the row stays, taken (no name, no restore), and so does every tag of its runs.
      const failed = await f.call("POST", `/studio/v1/projects/${alpha.id}/restore`, "alice");
      const text = await failed.text();
      expect(failed.status, text).toBe(404);
      expect(text).not.toContain(url!);
    } finally {
      await admin(`ALTER TABLE "${SCHEMA}".studio_run_projects_held RENAME TO studio_run_projects`);
    }
    expect(f.projectRow(alpha.id)).toMatchObject({ name: "", purged_at: expect.any(String) });
    expect(await tagOf(tagged.id)).toBe(alpha.id);
    expect((await f.page("alice", "")).runs.find((item) => item.id === tagged.id)?.project).toBeNull();
    expect(await f.page("alice", `?project=${alpha.id}`)).toMatchObject({ runs: [], total: 0 });
    // The next purge finishes it: the tag goes, then the row.
    expect(await f.sweep("alice", alpha.id)).toBe(404);
    expect(await tagOf(tagged.id)).toBeUndefined();
    expect(f.projectRow(alpha.id)).toBeUndefined();
  }, 120_000);
});
