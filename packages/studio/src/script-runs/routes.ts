// The five orchestration-script run routes: record a run (PUT, create or update), append an event, list the runs, read
// one run with its events, and list its events. Each body is checked by the protocol's validators, which refuse any key
// they do not name, so script text, args and output cannot reach the store.
import {
  isStudioScriptRunId, parseStudioScriptRunEvent, parseStudioScriptRunListQuery, parseStudioScriptRunRecord, STUDIO_SCRIPT_RUN_LIMITS, StudioProtocolError,
  type StudioScriptRunDetail, type StudioScriptRunEventList, type StudioScriptRunListPage
} from "@omega/studio-protocol";
import { decodePathSegment, parseJsonBody, readBody } from "../http/body.js";
import type { StudioRoute, StudioRouteContext } from "../routes/route.js";
import { studioScriptRuns } from "./store.js";

const invalid = (field: string, message: string) => new StudioProtocolError("invalid_request", message, 400, { field });

/** The run id in the path: an orchestration-script run id, or 400 naming `runId`. */
function runIdOf(context: StudioRouteContext): string {
  const runId = decodePathSegment(context.params.runId ?? "", "run id");
  if (!isStudioScriptRunId(runId)) throw invalid("runId", "runId must be an orchestration-script run id: osr- and 16 characters a-z or 2-7");
  return runId;
}
function notFound(runId: string): StudioProtocolError {
  return new StudioProtocolError("not_found", `orchestration-script run ${runId} was not found`, 404);
}

async function record(context: StudioRouteContext): Promise<void> {
  const body = parseJsonBody(await readBody(context.req, context.state.maxBodyBytes));
  const runId = runIdOf(context);
  const parsed = parseStudioScriptRunRecord(body);
  if (!parsed.ok) throw invalid(parsed.field, parsed.message);
  const written = studioScriptRuns(context.state.devStore).record(runId, parsed.value);
  if (written.kind === "ended") {
    throw new StudioProtocolError("conflict", `orchestration-script run ${runId} has ended (${written.run.status}) and cannot be put back to running`, 409, { runId, status: written.run.status });
  }
  context.reply.json(200, written.run);
}

async function append(context: StudioRouteContext): Promise<void> {
  const body = parseJsonBody(await readBody(context.req, context.state.maxBodyBytes));
  const runId = runIdOf(context);
  const parsed = parseStudioScriptRunEvent(body);
  if (!parsed.ok) throw invalid(parsed.field, parsed.message);
  const appended = studioScriptRuns(context.state.devStore).append(runId, parsed.value);
  if (appended.kind === "missing") throw notFound(runId);
  if (appended.kind === "full") {
    throw new StudioProtocolError("conflict", `An orchestration-script run holds at most ${STUDIO_SCRIPT_RUN_LIMITS.events} events.`, 409, { runId, limit: STUDIO_SCRIPT_RUN_LIMITS.events });
  }
  context.reply.json(201, appended.event);
}

function list(context: StudioRouteContext): void {
  const query = parseStudioScriptRunListQuery(context.url.searchParams);
  if (!query.ok) throw invalid(query.field, query.message);
  const { runs, total } = studioScriptRuns(context.state.devStore).page(query.value);
  const next = query.value.offset + runs.length;
  const page: StudioScriptRunListPage = { runs, total, nextOffset: runs.length > 0 && next < total ? next : null };
  context.reply.json(200, page);
}

function detail(context: StudioRouteContext): void {
  const runId = runIdOf(context);
  const runs = studioScriptRuns(context.state.devStore);
  const run = runs.get(runId);
  if (run === undefined) throw notFound(runId);
  const body: StudioScriptRunDetail = { ...run, events: runs.events(runId) };
  context.reply.json(200, body);
}

function events(context: StudioRouteContext): void {
  const runId = runIdOf(context);
  const runs = studioScriptRuns(context.state.devStore);
  if (runs.get(runId) === undefined) throw notFound(runId);
  const body: StudioScriptRunEventList = { events: runs.events(runId) };
  context.reply.json(200, body);
}

// The server applies withStudioWriteReceipts to the two writes with the rest of its route table.
export const scriptRunRoutes: readonly StudioRoute[] = [
  { method: "PUT", path: "/studio/v1/script-runs/{runId}", group: "api", operationId: "recordScriptRun", handle: record },
  { method: "POST", path: "/studio/v1/script-runs/{runId}/events", group: "api", operationId: "appendScriptRunEvent", handle: append },
  { method: "GET", path: "/studio/v1/script-runs", group: "api", operationId: "listScriptRuns", handle: list },
  { method: "GET", path: "/studio/v1/script-runs/{runId}", group: "api", operationId: "getScriptRun", handle: detail },
  { method: "GET", path: "/studio/v1/script-runs/{runId}/events", group: "api", operationId: "listScriptRunEvents", handle: events }
];
