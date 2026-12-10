import {
  invalidProject, parseStudioTracingProjectCreateRequest, parseStudioTracingProjectQuery, parseStudioTracingProjectUpdateRequest, STUDIO_PROJECT_PROTOCOL, StudioProtocolError,
  type StudioTracingProject
} from "@omega/studio-protocol";
import { decodePathSegment, drainRequest, parseJsonBody, readBody } from "../http/body.js";
import type { StudioRoute, StudioRouteContext } from "../routes/route.js";
import { identifiedActor } from "../runs/feedback.js";
import { studioThreadScope, studioThreadStamp } from "../threads/thread-stamp.js";
import { studioTracingProjects, type StoredTracingProject, type TracingProjectPosition } from "./store.js";

function writer(context: StudioRouteContext): string {
  const actor = identifiedActor(context);
  if (actor === undefined) throw new StudioProtocolError("actor_required", "Tracing project writes on omega serve need a signed-in caller this server can name. This request has none.", 403);
  return actor;
}
const noProject = (id: string) => new StudioProtocolError("project_not_found", `tracing project ${id} was not found`, 404);
/** Run counts cross every scope: a caller whose runs are filter-scoped is shown none (the scope the server trusts, never the caller's input). */
const countsHidden = (context: StudioRouteContext): boolean => {
  const scope = studioThreadScope(context);
  return scope !== undefined && Object.keys(scope).length > 0;
};
/**
 * The scope that decides which projects this caller reaches: its projects decision's filter. The front's fixed counts-only marker
 * (a caller whose runs are scoped but whose projects decision has no filter) hides counts and nothing else.
 */
const coverScope = (context: StudioRouteContext): Readonly<Record<string, string>> | undefined => {
  const scope = studioThreadScope(context);
  const keys = scope === undefined ? [] : Object.keys(scope);
  return keys.length === 1 && keys[0] === "counts" && scope!.counts === "hidden" ? undefined : scope;
};
/** A project by id for this caller: another scope's and an unstamped one answer exactly as a missing one does. */
function scopedProject(context: StudioRouteContext, id: string): StoredTracingProject {
  const project = studioTracingProjects(context.state.devStore).getCovered(id, coverScope(context));
  if (project === undefined) throw noProject(id);
  return project;
}
async function withCounts(context: StudioRouteContext, projects: readonly StoredTracingProject[]): Promise<StudioTracingProject[]> {
  const stats = countsHidden(context) ? undefined : await studioTracingProjects(context.state.devStore).stats(projects.map((project) => project.id));
  return projects.map((project) => {
    const found = stats === undefined ? undefined : stats.get(project.id) ?? { runCount: 0, lastRunAt: null };
    return { ...project, runCount: found?.runCount ?? null, lastRunAt: found?.lastRunAt ?? null };
  });
}
/** The cursor is the position the previous page ended at: base64url JSON [createdAt, position], opaque to callers. */
const encodeCursor = (position: TracingProjectPosition): string => Buffer.from(JSON.stringify([position.createdAt, position.position])).toString("base64url");
function decodeCursor(cursor: string): TracingProjectPosition {
  try {
    const value: unknown = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
    if (Array.isArray(value) && value.length === 2 && typeof value[0] === "string" && Number.isFinite(Date.parse(value[0])) && Number.isSafeInteger(value[1])) {
      return { createdAt: value[0], position: Number(value[1]) };
    }
  } catch { /* falls through to the refusal */ }
  throw invalidProject("$.cursor", "is not a cursor this server gave");
}
/** Every project route first removes the projects deleted more than the restore window ago, with their runs' tags (projects/store.ts). */
const sweep = (context: StudioRouteContext): Promise<number> => studioTracingProjects(context.state.devStore).sweep();
const projectIdOf = (context: StudioRouteContext) => decodePathSegment(context.params.projectId ?? "", "project id");

async function create(context: StudioRouteContext): Promise<void> {
  await sweep(context);
  const request = parseStudioTracingProjectCreateRequest(parseJsonBody(await readBody(context.req, context.state.maxBodyBytes)));
  const actor = writer(context);
  // The stamp is the front's decision (a header it cannot validate refuses the request), never the body's.
  const stamp = studioThreadStamp(context);
  const project = studioTracingProjects(context.state.devStore).create({ name: request.name, description: request.description ?? null, actor, stamp });
  const [counted] = await withCounts(context, [project]);
  context.reply.json(201, { protocol: STUDIO_PROJECT_PROTOCOL, project: counted });
}
async function list(context: StudioRouteContext): Promise<void> {
  await sweep(context);
  const query = parseStudioTracingProjectQuery(context.url.searchParams);
  const after = query.cursor === undefined ? undefined : decodeCursor(query.cursor);
  const page = studioTracingProjects(context.state.devStore).page({ limit: query.limit, scope: coverScope(context), ...(after === undefined ? {} : { after }) });
  context.reply.json(200, {
    protocol: STUDIO_PROJECT_PROTOCOL, items: await withCounts(context, page.items), nextCursor: page.more && page.last !== undefined ? encodeCursor(page.last) : null
  });
}
async function get(context: StudioRouteContext): Promise<void> {
  await sweep(context);
  const id = projectIdOf(context);
  context.reply.json(200, (await withCounts(context, [scopedProject(context, id)]))[0]);
}
async function update(context: StudioRouteContext): Promise<void> {
  await sweep(context);
  const request = parseStudioTracingProjectUpdateRequest(parseJsonBody(await readBody(context.req, context.state.maxBodyBytes)));
  writer(context);
  const id = projectIdOf(context);
  scopedProject(context, id); // an unknown id (or another scope's) answers 404 before anything is changed
  const project = studioTracingProjects(context.state.devStore).update(id, request);
  if (project === undefined) throw noProject(id);
  context.reply.json(200, (await withCounts(context, [project]))[0]);
}
async function remove(context: StudioRouteContext): Promise<void> {
  await sweep(context);
  writer(context);
  await drainRequest(context.req);
  const id = projectIdOf(context);
  scopedProject(context, id);
  const removed = studioTracingProjects(context.state.devStore).remove(id);
  if (removed === undefined) throw noProject(id);
  context.reply.json(200, { protocol: STUDIO_PROJECT_PROTOCOL, id, deleted: true, restoreUntil: removed.restoreUntil });
}
/** Brings back a project deleted in the last 10 minutes, in this caller's scope; any other id answers as a missing one. */
async function restore(context: StudioRouteContext): Promise<void> {
  await sweep(context);
  writer(context);
  await drainRequest(context.req);
  const id = projectIdOf(context);
  const project = studioTracingProjects(context.state.devStore).restore(id, coverScope(context));
  if (project === undefined) throw noProject(id);
  context.reply.json(200, (await withCounts(context, [project]))[0]);
}
// The server applies withStudioWriteReceipts to the writes with the rest of its route table.
export const projectRoutes: readonly StudioRoute[] = [
  { method: "POST", path: "/studio/v1/projects", group: "api", operationId: "createProject", handle: create },
  { method: "GET", path: "/studio/v1/projects", group: "api", operationId: "listProjects", handle: list },
  { method: "GET", path: "/studio/v1/projects/{projectId}", group: "api", operationId: "getProject", handle: get },
  { method: "PATCH", path: "/studio/v1/projects/{projectId}", group: "api", operationId: "updateProject", handle: update },
  { method: "DELETE", path: "/studio/v1/projects/{projectId}", group: "api", operationId: "deleteProject", handle: remove },
  { method: "POST", path: "/studio/v1/projects/{projectId}/restore", group: "api", operationId: "restoreProject", handle: restore }
];
