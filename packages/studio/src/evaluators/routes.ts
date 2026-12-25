import { parseStudioEvaluatorCreateRequest, parseStudioEvaluatorName, STUDIO_EVALUATORS_PROTOCOL, StudioEvaluatorError, type StudioEvaluatorCreateRequest } from "@omega/studio-protocol";
import { matchesPattern } from "../experiments/pattern-check.js";
import { drainRequest, readBody } from "../http/body.js";
import type { StudioRoute, StudioRouteContext } from "../routes/route.js";
import { studioThreadScope, studioThreadStamp } from "../threads/thread-stamp.js";
import { studioEvaluators } from "./store.js";

const invalid = (path: string, message: string) => new StudioEvaluatorError("invalid_evaluator", path, message);
const digits = RegExp.prototype.exec.bind(/^(0|[1-9][0-9]*)(?![\s\S])/);
function integer(value: string, path: string, minimum = 0): number {
  const number = Number(value);
  if (digits(value) === null || !Number.isSafeInteger(number) || number < minimum) throw invalid(path, `must be a safe integer at least ${minimum}`);
  return number;
}
function parameter(context: StudioRouteContext, key: string): string {
  const raw = Object.hasOwn(context.params, key) ? context.params[key] ?? "" : "";
  try { return decodeURIComponent(raw); } catch { throw invalid(`$.${key}`, "must be a valid encoded path segment"); }
}
const nameOf = (context: StudioRouteContext) => parseStudioEvaluatorName(parameter(context, "evaluatorName"));
const storeOf = (context: StudioRouteContext) => studioEvaluators(context.state.devStore);
function guarded(handle: StudioRoute["handle"]): StudioRoute["handle"] {
  return async (context) => {
    try { await handle(context); } catch (error) {
      if (!(error instanceof StudioEvaluatorError)) throw error;
      context.reply.json(error.status, error.toJSON());
    }
  };
}
/** Has the process that runs a pattern read it before it is stored; the parser reads only a short one. */
async function checkPattern({ judge }: StudioEvaluatorCreateRequest): Promise<void> {
  const params = judge.kind === "output.regex" ? judge.params ?? {} : {};
  const pattern = Object.hasOwn(params, "pattern") ? params.pattern : undefined;
  const flags = Object.hasOwn(params, "flags") ? params.flags : undefined;
  if (typeof pattern !== "string") return;
  try { await matchesPattern(pattern, typeof flags === "string" ? flags : undefined, ""); }
  catch { throw invalid("$.judge.params.pattern", "must be a valid regular expression"); }
}
async function create(context: StudioRouteContext): Promise<void> {
  const access = { scope: studioThreadScope(context), stamp: studioThreadStamp(context) };
  const raw = await readBody(context.req, context.state.maxBodyBytes);
  let body: unknown;
  try { body = JSON.parse(raw); } catch { throw invalid("$", "must be valid JSON"); }
  const request = parseStudioEvaluatorCreateRequest(body);
  await checkPattern(request);
  const result = storeOf(context).create(request, access);
  context.reply.json(result.created ? 201 : 200, result.evaluator);
}
function list(context: StudioRouteContext): void {
  const scope = studioThreadScope(context);
  const query = context.url.searchParams;
  query.forEach((_value, key) => {
    if (!["limit", "offset"].includes(key) || query.getAll(key).length !== 1) throw invalid(`$.${key}`, "unknown or repeated query parameter");
  });
  context.reply.json(200, storeOf(context).list(integer(query.get("limit") ?? "100", "$.limit"), integer(query.get("offset") ?? "0", "$.offset"), scope));
}
async function remove(context: StudioRouteContext): Promise<void> {
  await drainRequest(context.req);
  const scope = studioThreadScope(context);
  const evaluator = nameOf(context), versions = storeOf(context).delete(evaluator, scope);
  context.reply.json(200, { protocol: STUDIO_EVALUATORS_PROTOCOL, evaluator, versions });
}

// The server applies withStudioWriteReceipts to these writes together with the rest of its route table.
export const evaluatorRoutes: readonly StudioRoute[] = [
  { method: "POST", path: "/studio/v1/evaluators", group: "api", operationId: "createEvaluator", handle: guarded(create) },
  { method: "GET", path: "/studio/v1/evaluators", group: "api", operationId: "listEvaluators", handle: guarded(list) },
  { method: "GET", path: "/studio/v1/evaluators/{evaluatorName}", group: "api", operationId: "getEvaluator",
    handle: guarded((context) => context.reply.json(200, storeOf(context).get(nameOf(context), undefined, studioThreadScope(context)))) },
  { method: "GET", path: "/studio/v1/evaluators/{evaluatorName}/versions/{version}", group: "api", operationId: "getEvaluatorVersion",
    handle: guarded((context) => context.reply.json(200, storeOf(context).get(nameOf(context), integer(parameter(context, "version"), "$.version", 1), studioThreadScope(context)))) },
  { method: "DELETE", path: "/studio/v1/evaluators/{evaluatorName}", group: "api", operationId: "deleteEvaluator", handle: guarded(remove) }
];
