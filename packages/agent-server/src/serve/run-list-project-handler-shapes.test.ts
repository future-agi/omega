// Real serve front/proxy/Studio/worker/store; deterministic local fixture, never a live provider. A run list item names the
// tracing project its run was recorded into (project, or deletedProject {id, name} once the project is deleted) only when the
// caller's projects read decision covers that project, whatever handler shape decides the run read: separate runs and projects
// handlers, one `*` handler deciding both (with or without a runs filter), resource:action keys, a LangGraph-wrapped `*` handler,
// and the run an annotation queue claim answers.
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { StudioRunListItem, StudioRunListPage, StudioTracingProject } from "@omega/studio-protocol";
import { afterEach, describe, expect, it } from "vitest";
import { startAgentServer } from "./agent-server.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture/", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega/", import.meta.url));
const TOKEN = "synthetic-run-list-project-shapes-token-0000";
const NAME = "zz-hidden-shape-project-name-4419";
const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

// Every policy reads the caller's projects mode from x-fixture-projects: `own` covers the owner's projects (or every project),
// `other` filters to a scope that excludes them, `deny` refuses the projects read.
const AUTHENTICATE = `({ headers }) => ({ kind: 'user', id: 'alice', attributes: { projects: headers['x-fixture-projects'] || 'own', runs: headers['x-fixture-runs'] || 'open' } })`;
const PROJECTS_READ = `request => {
  const mode = request.principal.attributes?.projects, owner = request.principal.id;
  if (mode === 'other') return { allow: true, filter: { owner: 'someone-else' } };
  if (mode === 'deny') return { allow: false, status: 403, reason: 'no project reads' };
  return { allow: true, filter: { owner } };
}`;
const RUN_LISTS = `['listRuns', 'getRunStats', 'listThreadRuns']`;

const SHAPES = {
  // (1) Separate handlers keyed by resource; the runs read allows with no filter.
  separate: `
    const projectsRead = ${PROJECTS_READ};
    export const auth = {
      authenticate: ${AUTHENTICATE},
      auth: {
        threads: request => request.operationId === 'createThread' ? { allow: true, metadata: { owner: request.principal.id } } : { allow: true },
        runs: () => ({ allow: true }),
        projects: request => request.action === 'read' ? projectsRead(request)
          : request.operationId === 'createProject' ? { allow: true, metadata: { owner: request.principal.id } } : { allow: true }
      }
    };`,
  // (2) One '*' handler deciding runs and projects; the runs read allows with no filter.
  starOpen: `
    const projectsRead = ${PROJECTS_READ};
    export const auth = {
      authenticate: ${AUTHENTICATE},
      auth: { '*': request => {
        if (request.operationId === 'createThread' || request.operationId === 'createProject') return { allow: true, metadata: { owner: request.principal.id } };
        if (request.resource === 'projects' && request.action === 'read') return projectsRead(request);
        return { allow: true };
      } }
    };`,
  // (3) One '*' handler deciding both; the run lists allow with a filter.
  starFiltered: `
    const projectsRead = ${PROJECTS_READ};
    export const auth = {
      authenticate: ${AUTHENTICATE},
      auth: { '*': request => {
        const owner = request.principal.id;
        if (request.operationId === 'createThread' || request.operationId === 'createProject') return { allow: true, metadata: { owner } };
        if (request.resource === 'projects' && request.action === 'read') return projectsRead(request);
        if (${RUN_LISTS}.includes(request.operationId)) return { allow: true, filter: { owner } };
        return { allow: true };
      } }
    };`,
  // (4) resource:action keys; the run lists allow with no filter (x-fixture-runs: open) or the owner filter (owner).
  resourceAction: `
    const projectsRead = ${PROJECTS_READ};
    export const auth = {
      authenticate: ${AUTHENTICATE},
      auth: {
        'threads:create': request => ({ allow: true, metadata: { owner: request.principal.id } }),
        'runs:search': request => request.principal.attributes?.runs === 'owner' ? { allow: true, filter: { owner: request.principal.id } } : { allow: true },
        'projects:read': projectsRead,
        'projects:write': request => request.operationId === 'createProject' ? { allow: true, metadata: { owner: request.principal.id } } : { allow: true }
      }
    };`,
  // (4b) resource:action keys whose runs:search allow carries its filter as a non-enumerable own property: the owner (x-fixture-runs:
  // owner) or a scope that excludes the caller's threads (other). The filter scopes the run list as an enumerable one does.
  hiddenRunsFilter: `
    const projectsRead = ${PROJECTS_READ};
    export const auth = {
      authenticate: ${AUTHENTICATE},
      auth: {
        'threads:create': request => ({ allow: true, metadata: { owner: request.principal.id } }),
        'runs:search': request => Object.defineProperty({ allow: true }, 'filter', {
          value: { owner: request.principal.attributes?.runs === 'owner' ? request.principal.id : 'someone-else' }, enumerable: false
        }),
        'projects:read': projectsRead,
        'projects:write': request => request.operationId === 'createProject' ? { allow: true, metadata: { owner: request.principal.id } } : { allow: true }
      }
    };`,
  // (5) A '*' handler wrapped the way startLangGraphAuth wraps a LangGraph worker's answer: threads and projects are scoped to
  // their owner (a create stamps the owner), and the runs reads allow with no filter (x-fixture-runs: open) or the owner filter (owner).
  langGraph: `
    import { applyLangGraphFilter } from ${JSON.stringify(new URL("./auth/langgraph-auth.js", import.meta.url).href)};
    const projectsRead = ${PROJECTS_READ};
    const decide = request => {
      const owner = request.principal.id;
      if (request.operationId === 'createThread' || request.operationId === 'createProject') return { allow: true, metadata: { owner } };
      if (request.resource === 'projects' && request.action === 'read') return projectsRead(request);
      if (request.resource === 'runs') return request.principal.attributes?.runs === 'owner' ? { allow: true, filter: { owner } } : { allow: true };
      return request.resource === 'threads' || request.resource === 'projects' ? { allow: true, filter: { owner } } : { allow: true };
    };
    export const auth = {
      authenticate: ${AUTHENTICATE},
      auth: { '*': async request => applyLangGraphFilter(request, decide(request)) }
    };`
} as const;

type Call = (method: string, pathname: string, headers?: Record<string, string>, body?: unknown) => Promise<Response>;

async function fixture(policy: string): Promise<Call> {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "run-list-project-shapes-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await cp(FIXTURE, dir, { recursive: true });
  await writeFile(path.join(dir, "auth.mjs"), policy);
  await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({
    entries: [{ id: "greet", kind: "workflow", module: "./entries/greet.ts", export: "workflow" }], auth: { path: "./auth.mjs:auth" }
  }));
  const server = await startAgentServer({ projectPath: dir, port: 0, token: TOKEN, storePath: path.join(dir, "runs.sqlite"), env: { ...process.env, OMEGA_RUN_SOURCE: "check" } });
  cleanups.push(() => server.close());
  return (method, pathname, headers = {}, body) => fetch(server.url + pathname, {
    method, headers: { authorization: `Bearer ${TOKEN}`, "x-omega-actor": "alice", ...headers, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(15_000)
  });
}

const as = (projects: string, runs?: string): Record<string, string> => ({ "x-fixture-projects": projects, ...(runs === undefined ? {} : { "x-fixture-runs": runs }) });

/** A thread, a tracing project named NAME, and one run of the thread recorded into it, all made by a covered caller. */
async function seed(call: Call) {
  const thread = await call("POST", "/studio/v1/threads", as("own"), {});
  expect(thread.status, await thread.clone().text()).toBe(201);
  const threadId = (await thread.json() as { id: string }).id;
  const made = await call("POST", "/studio/v1/projects", as("own"), { name: NAME });
  expect(made.status).toBe(201);
  const project = (await made.json() as { project: StudioTracingProject }).project;
  const started = await call("POST", `/studio/v1/threads/${threadId}/runs`, as("own"), { entry: "greet", input: "Ada", project: project.id });
  const run = await started.json() as { id: string; traceId: string };
  expect(started.status, JSON.stringify(run)).toBe(200);
  return { threadId, project, run };
}

async function deleteProject(call: Call, projectId: string) {
  const deleted = await call("DELETE", `/studio/v1/projects/${projectId}`, as("own"));
  expect(deleted.status, await deleted.text()).toBe(200);
}

/** Each run list (every run, the thread's runs, ?traceId=), plus the run read and stats, for one caller. */
async function readLists(call: Call, headers: Record<string, string>, threadId: string, run: { id: string; traceId: string }) {
  const lists = ["/studio/v1/runs", `/studio/v1/threads/${threadId}/runs`, `/studio/v1/runs?traceId=${encodeURIComponent(run.traceId)}`];
  const reads: Array<{ route: string; status: number; text: string; item?: StudioRunListItem }> = [];
  for (const route of [...lists, `/studio/v1/runs/${run.id}`, "/studio/v1/runs/stats"]) {
    const response = await call("GET", route, headers);
    const text = await response.text();
    const item = lists.includes(route) && response.status === 200 ? (JSON.parse(text) as StudioRunListPage).runs.find((entry) => entry.id === run.id) : undefined;
    reads.push({ route, status: response.status, text, ...(item === undefined ? {} : { item }) });
  }
  return { reads, lists };
}

async function expectCovered(call: Call, headers: Record<string, string>, threadId: string, run: { id: string; traceId: string }, named: Record<string, unknown>) {
  const { reads, lists } = await readLists(call, headers, threadId, run);
  for (const read of reads.filter((entry) => lists.includes(entry.route))) {
    expect(read.status, `${JSON.stringify(headers)} ${read.route} ${read.text}`).toBe(200);
    expect(read.item, `${JSON.stringify(headers)} ${read.route}`).toMatchObject(named);
  }
}

async function expectUnnamed(call: Call, headers: Record<string, string>, threadId: string, run: { id: string; traceId: string }, project: StudioTracingProject) {
  const label = JSON.stringify(headers);
  const { reads, lists } = await readLists(call, headers, threadId, run);
  for (const read of reads) {
    if (lists.includes(read.route)) {
      expect(read.status, `${label} ${read.route} ${read.text}`).toBe(200);
      expect(read.item, `${label} ${read.route}`).toBeDefined();
      expect.soft(read.item!.project, `${label} ${read.route}`).toBeNull();
      expect.soft(read.item, `${label} ${read.route}`).not.toHaveProperty("deletedProject");
    }
    expect.soft(read.text, `${label} ${read.route}`).not.toContain(project.id);
    expect.soft(read.text, `${label} ${read.route}`).not.toContain(NAME);
  }
}

/** The run lists name the live project, then the deleted one, for a covered caller, and nothing about it for the others. */
async function provesNaming(policy: string, runModes: ReadonlyArray<string | undefined> = [undefined]) {
  const call = await fixture(policy);
  const { threadId, project, run } = await seed(call);
  for (const runs of runModes) {
    await expectCovered(call, as("own", runs), threadId, run, { project: project.id });
    for (const mode of ["other", "deny"]) await expectUnnamed(call, as(mode, runs), threadId, run, project);
  }
  await deleteProject(call, project.id);
  for (const runs of runModes) {
    await expectCovered(call, as("own", runs), threadId, run, { project: null, deletedProject: { id: project.id, name: NAME } });
    for (const mode of ["other", "deny"]) await expectUnnamed(call, as(mode, runs), threadId, run, project);
  }
}

describe("a run list names a tracing project only inside the caller's projects decision, for every handler shape", () => {
  it("separate runs and projects handlers", async () => { await provesNaming(SHAPES.separate); }, 120_000);

  it("one '*' handler deciding both, whose runs read allows with no filter", async () => { await provesNaming(SHAPES.starOpen); }, 120_000);

  it("one '*' handler deciding both, whose run lists allow with a filter", async () => { await provesNaming(SHAPES.starFiltered); }, 120_000);

  it("resource:action keys (runs:search open or owner-filtered, projects:read, projects:write)", async () => { await provesNaming(SHAPES.resourceAction, ["open", "owner"]); }, 120_000);

  it("a runs:search allow whose filter is a non-enumerable own property scopes the run list as an enumerable filter does", async () => {
    const call = await fixture(SHAPES.hiddenRunsFilter);
    const { project, run } = await seed(call);
    const listed = async (runs: string) => {
      const response = await call("GET", "/studio/v1/runs", as("own", runs));
      const text = await response.text();
      expect(response.status, `${runs} ${text}`).toBe(200);
      return { text, item: (JSON.parse(text) as StudioRunListPage).runs.find((entry) => entry.id === run.id) };
    };
    expect((await listed("owner")).item).toMatchObject({ project: project.id });
    const other = await listed("other");
    expect(other.item, other.text).toBeUndefined();
    expect.soft(other.text).not.toContain(project.id);
    expect.soft(other.text).not.toContain(NAME);
  }, 120_000);

  it("LangGraph auth: a '*' handler through applyLangGraphFilter, runs open or owner-filtered, projects filtered", async () => {
    await provesNaming(SHAPES.langGraph, ["open", "owner"]);
  }, 120_000);

  it("the run an annotation queue claim answers, under one '*' handler whose runs and queue decisions allow with no filter", async () => {
    const call = await fixture(SHAPES.starOpen);
    const { project, run } = await seed(call);
    const claim = async (mode: string, phase: string) => {
      const made = await call("POST", "/studio/v1/annotation-queues", as("own"), { name: `Review ${phase} ${mode}` });
      const madeText = await made.text();
      expect(made.status, madeText).toBe(201);
      const queueId = (JSON.parse(madeText) as { queue: { id: string } }).queue.id;
      const added = await call("POST", `/studio/v1/annotation-queues/${queueId}/items`, as("own"), { runIds: [run.id] });
      expect(added.status, await added.text()).toBe(200);
      const claimed = await call("POST", `/studio/v1/annotation-queues/${queueId}/next`, as(mode));
      const text = await claimed.text();
      expect(claimed.status, `${phase} ${mode} ${text}`).toBe(200);
      const answer = JSON.parse(text) as { item: { runId: string }; run: StudioRunListItem };
      expect(answer.item.runId).toBe(run.id);
      expect(answer.run.id).toBe(run.id);
      return { text, item: answer.run };
    };
    const unnamed = async (phase: string) => {
      for (const mode of ["other", "deny"]) {
        const { text, item } = await claim(mode, phase);
        expect.soft(item.project, `${phase} ${mode}`).toBeNull();
        expect.soft(item, `${phase} ${mode}`).not.toHaveProperty("deletedProject");
        expect.soft(text, `${phase} ${mode}`).not.toContain(project.id);
        expect.soft(text, `${phase} ${mode}`).not.toContain(NAME);
      }
    };
    expect((await claim("own", "live")).item).toMatchObject({ project: project.id });
    await unnamed("live");
    await deleteProject(call, project.id);
    expect((await claim("own", "deleted")).item).toMatchObject({ project: null, deletedProject: { id: project.id, name: NAME } });
    await unnamed("deleted");
  }, 120_000);
});
