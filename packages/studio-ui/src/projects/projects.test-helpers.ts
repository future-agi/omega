// A fake Studio server for the tracing-projects screens: an in-memory project list and run list behind the real client.
import { vi } from "vitest";
import { StudioClient, type StudioRunListItem, type StudioTracingProject } from "@omega/studio-protocol/client";

export const project = (id: string, name: string, extra: Partial<StudioTracingProject> = {}): StudioTracingProject => ({
  protocol: "studio-project/1", id, name, description: null, createdAt: "2026-11-19T10:00:00.000Z", actor: "alice", runCount: 0, lastRunAt: null, ...extra
});
export const runItem = (id: string, status: StudioRunListItem["status"], projectId: string | null, extra: Partial<StudioRunListItem> = {}): StudioRunListItem => ({
  id, workflowId: "wf-support", traceId: `trace-${id}`, status, createdAt: "2026-11-19T10:00:00.000Z", updatedAt: "2026-11-19T10:00:02.000Z",
  lastCheckpointId: null, threadId: `thread-${id}`, entryId: "support-agent", project: projectId, ...extra
});
/** A run's `deletedProject`, as the server marks a run of a deleted project (its `project` is null then). */
export const goneFrom = (id: string, name: string): Partial<StudioRunListItem> => ({ deletedProject: { id, name } }) as Partial<StudioRunListItem>;

export interface Fixture {
  projects: StudioTracingProject[];
  runs: StudioRunListItem[];
  /** Makes the next call to `method path` answer with this error. */
  failures: Map<string, { status: number; code: string; message: string }>;
  calls: { method: string; url: URL; body: unknown }[];
  /** Makes every project list call wait for this promise first. */
  hold: Promise<void> | undefined;
  nextId: number;
  /** Projects deleted and still restorable: their runs keep the tag and list with `deletedProject`, as the server does. */
  deleted: StudioTracingProject[];
}
export const fixture: Fixture = { projects: [], runs: [], failures: new Map(), calls: [], hold: undefined, nextId: 1, deleted: [] };
/** The server's purge of a deleted project once its 10-minute restore window has passed: the project's row and its runs' tags are removed,
 * so those runs list with project null and no deletedProject, as runs with no project. */
export const purgeProject = (id: string) => {
  fixture.deleted = fixture.deleted.filter((item) => item.id !== id);
  fixture.runs = fixture.runs.map((run) => run.project === id ? { ...run, project: null } : run);
};
export const resetFixture = () => { fixture.projects = []; fixture.runs = []; fixture.failures = new Map(); fixture.calls = []; fixture.hold = undefined; fixture.nextId = 1; fixture.deleted = []; };
/** A run as the server lists it: a tag that points at a deleted project reads as no project, with that project's id and name beside it. */
const listed = (run: StudioRunListItem): StudioRunListItem => {
  const gone = run.project === null ? undefined : fixture.deleted.find((item) => item.id === run.project);
  return gone === undefined ? run : { ...run, project: null, deletedProject: { id: gone.id, name: gone.name } } as StudioRunListItem;
};
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const fakeFetch = async (input: string, init?: RequestInit): Promise<Response> => {
  const url = new URL(input), method = (init?.method ?? "GET").toUpperCase();
  const body = typeof init?.body === "string" ? JSON.parse(init.body) as unknown : undefined;
  fixture.calls.push({ method, url, body });
  const failure = fixture.failures.get(`${method} ${url.pathname}`);
  if (failure !== undefined) { fixture.failures.delete(`${method} ${url.pathname}`); return json(failure.status, { error: { code: failure.code, message: failure.message } }); }
  if (fixture.hold !== undefined && url.pathname === "/studio/v1/projects") await fixture.hold;
  if (method === "GET" && url.pathname === "/studio/v1/projects") return json(200, { protocol: "studio-project/1", items: fixture.projects, nextCursor: null });
  if (method === "POST" && url.pathname === "/studio/v1/projects") {
    const request = body as { name: string; description?: string | null };
    if (fixture.projects.some((item) => item.name === request.name)) return json(409, { error: { code: "project_exists", message: `A tracing project named ${request.name} already exists.` } });
    const made = project(`proj_${fixture.nextId++}`, request.name, { description: request.description ?? null });
    fixture.projects = [made, ...fixture.projects];
    return json(201, { protocol: "studio-project/1", project: made });
  }
  const restore = /^\/studio\/v1\/projects\/([^/]+)\/restore$/.exec(url.pathname);
  if (method === "POST" && restore !== null) {
    const id = decodeURIComponent(restore[1]!), gone = fixture.deleted.find((item) => item.id === id);
    if (gone === undefined) return json(404, { error: { code: "project_not_found", message: `tracing project ${id} was not found` } });
    if (fixture.projects.some((item) => item.name === gone.name)) return json(409, { error: { code: "project_exists", message: `A tracing project named ${gone.name} already exists.` } });
    fixture.deleted = fixture.deleted.filter((item) => item.id !== id);
    fixture.projects = [gone, ...fixture.projects];
    return json(200, gone);
  }
  const one = /^\/studio\/v1\/projects\/([^/]+)$/.exec(url.pathname);
  if (one !== null) {
    const id = decodeURIComponent(one[1]!), found = fixture.projects.find((item) => item.id === id);
    if (found === undefined) return json(404, { error: { code: "project_not_found", message: `tracing project ${id} was not found` } });
    if (method === "GET") return json(200, found);
    if (method === "PATCH") {
      const update = body as { name?: string; description?: string | null };
      if (update.name !== undefined && fixture.projects.some((item) => item.id !== id && item.name === update.name)) {
        return json(409, { error: { code: "project_exists", message: `A tracing project named ${update.name} already exists.` } });
      }
      const changed = { ...found, ...(update.name === undefined ? {} : { name: update.name }), ...(update.description === undefined ? {} : { description: update.description }) };
      fixture.projects = fixture.projects.map((item) => item.id === id ? changed : item);
      return json(200, changed);
    }
    if (method === "DELETE") {
      fixture.projects = fixture.projects.filter((item) => item.id !== id); fixture.deleted = [found, ...fixture.deleted];
      return json(200, { protocol: "studio-project/1", id, deleted: true });
    }
  }
  if (method === "GET" && url.pathname === "/studio/v1/runs") {
    const wanted = url.searchParams.get("project"), trace = url.searchParams.get("traceId"), status = url.searchParams.get("status");
    const offset = Number(url.searchParams.get("offset") ?? "0"), limit = Number(url.searchParams.get("limit") ?? "50");
    const all = fixture.runs.map(listed).filter((run) => (wanted === null || run.project === wanted) && (trace === null || run.traceId === trace) && (status === null || run.status === status));
    const runs = all.slice(offset, offset + limit);
    return json(200, { runs, total: all.length, nextOffset: offset + limit < all.length ? offset + limit : null });
  }
  const getRun = /^\/studio\/v1\/runs\/([^/]+)$/.exec(url.pathname);
  if (method === "GET" && getRun !== null) {
    const found = fixture.runs.map(listed).find((run) => run.id === decodeURIComponent(getRun[1]!));
    return found === undefined ? json(404, { error: { code: "not_found", message: "no such run" } }) : json(200, { ...found, startedAt: found.createdAt, endedAt: found.updatedAt, output: null, supersteps: 0, steps: [] });
  }
  return json(404, { error: { code: "not_found", message: "Not in this fixture" } });
};
export const api = new StudioClient({ baseUrl: "http://studio.test", token: "fixture-only", fetch: fakeFetch });
export const connectionState = { ready: true, epoch: 0 };
export const fakeConnection = { call: <T,>(work: (client: StudioClient) => Promise<T>) => work(api), get info() { return { store: { deletesRuns: true } }; } };
/** What the screens' `useConnection` returns. */
export const useFakeConnection = () => ({ connection: fakeConnection, epoch: connectionState.epoch, gate: { kind: connectionState.ready ? "ready" : "unreachable" } });
export const fresh = () => { vi.clearAllMocks(); resetFixture(); connectionState.ready = true; connectionState.epoch = 0; };
