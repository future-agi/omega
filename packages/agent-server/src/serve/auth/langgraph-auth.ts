// A langgraph.json `auth.path` (`"auth": { "path": "./auth.py:auth" }`, a langgraph_sdk.Auth) for a Python LangGraph
// project. The installed bridge's omega_bridge/langgraph_auth.py runs it in a worker process speaking omega-auth/1
// (python-auth.ts), started with the Python bridge child's interpreter rule, flags and environment (one builder). The worker
// translates LangGraph's resources, actions and answers; this file applies the filters it returns. Every failure is a
// refusal: a handler that raises or times out, or a filter omega serve cannot apply, never allows the request.
import { existsSync } from "node:fs";
import path from "node:path";
import type { LangGraphAuthSelection } from "@omega/studio";
import { layoutHChildIdentity } from "../layout-h.js";
import { applyServeFilter, SERVE_ENTRY_FILTER_OPERATIONS, SERVE_ENTRY_FILTER_REASON, serveCronByIdOperation, serveFilterIsRecord, serveIsStampingDecision, serveRetainsFilter, serveHasFilter, serveStampSatisfiesFilter, serveThreadScopeOf, type ServeAuthDecision, type ServeAuthHandler, type ServeAuthRequest } from "./actions.js";
import { PYTHON_AUTH_UNAVAILABLE, authWorkerEnvironment, startPythonAuth, type PythonAuth, type PythonAuthHandOff } from "./python-auth.js";

/** The worker's environment: python-auth.ts authWorkerEnvironment of the server's environment and the project's langgraph.json env. */
export function langGraphAuthEnvironment(base: NodeJS.ProcessEnv, inline: Readonly<Record<string, string>>, layoutH: boolean): NodeJS.ProcessEnv {
  return authWorkerEnvironment(base, inline, layoutH);
}

/** The bridge child's interpreter: the project's `.venv` python when it exists, else `python3`. */
export function langGraphAuthInterpreter(root: string): string {
  const venv = path.join(root, ".venv", process.platform === "win32" ? "Scripts/python.exe" : "bin/python");
  return existsSync(venv) ? venv : "python3";
}

/**
 * Applies a worker allow's LangGraph filter. A thread or run target takes applyServeFilter (the persisted metadata must match
 * every entry, else 404 as LangGraph hides it; a missing one has nothing to hide). A collection operation omega serve
 * scopes (listThreads, listRuns, ...) takes the filter as its scope. An entry (an implicit assistant) has fixed, empty metadata, so
 * a filter matches none: an entry read or the entry list is the filtered 404 (SERVE_ENTRY_FILTER_REASON), which the LangGraph
 * mount reads as "hidden as an assistant, still runnable". Any other target cannot be filtered, so the call is refused rather than
 * allowed unfiltered: a stateless run create or a newThread cron's thread asks, whose filter has no thread to match and no stamp
 * that satisfies it, are refused the same way.
 */
export function applyLangGraphFilter(request: ServeAuthRequest, decision: ServeAuthDecision): ServeAuthDecision {
  if (!decision.allow || !serveHasFilter(decision)) return decision;
  // A create that stamps a new thread (or a stateless run whose kept pause is stamped) can apply a filter only through its own
  // stamp. A newThread cron's delegated thread asks have no thread to match yet, so only a create whose stamp satisfies the filter goes on.
  if (serveIsStampingDecision(request) && !serveStampSatisfiesFilter(decision)) throw new Error(PYTHON_AUTH_UNAVAILABLE);
  if (request.operationId === "createCron" && request.resource === "threads" && (request.action !== "create" || !serveStampSatisfiesFilter(decision))) throw new Error(PYTHON_AUTH_UNAVAILABLE);
  // An entry (an implicit assistant) carries no metadata, so a filter matches none: it hides the entry read, or every entry of a list.
  // A filter that is not a bounded record refuses as everywhere else.
  if (SERVE_ENTRY_FILTER_OPERATIONS.includes(request.operationId)) {
    // The refusal names the filter, so the run that names the entry can ask whether the caller's own stamp satisfies it.
    return serveFilterIsRecord(decision) ? { allow: false, status: 404, reason: SERVE_ENTRY_FILTER_REASON, entryFilter: decision.filter! } : { allow: false, status: 403, reason: "Resource authorization unavailable." };
  }
  const context = Object.hasOwn(request, "resourceContext") ? request.resourceContext : undefined;
  if (context !== undefined && (context.kind === "thread" || context.kind === "run") && !serveCronByIdOperation(request.operationId)) return applyServeFilter(context, decision, serveRetainsFilter(request.operationId));
  // A cron's own routes keep their filter for the cron mount to enforce (its thread may be gone). The thread asks made for them
  // are a thread's decision: a filter the cron's thread does not carry hides the cron here, and one that matches stays.
  if (context !== undefined && context.kind === "thread" && request.resource === "threads" && serveCronByIdOperation(request.operationId)) return applyServeFilter(context, decision, true);
  const scope = serveThreadScopeOf(request.operationId, decision);
  if (scope === undefined || scope === null) throw new Error(PYTHON_AUTH_UNAVAILABLE);
  return decision;
}

/** Starts the worker for a selection importedLangGraphAuth returned, in `root`. */
export async function startLangGraphAuth(root: string, selection: LangGraphAuthSelection,
  options: { readonly env?: NodeJS.ProcessEnv; readonly layoutH?: boolean; readonly handOff?: PythonAuthHandOff; readonly handshakeMs?: number; readonly callMs?: number; readonly closeMs?: number } = {}): Promise<PythonAuth> {
  // Under Layout H the worker's interpreter is chosen by the hand-off, so the host does not look for the project's interpreter here.
  const handedOff = options.layoutH ?? layoutHChildIdentity();
  const started = await startPythonAuth(root, path.join(root, selection.module), selection.export, {
    ...(options.layoutH === undefined ? {} : { layoutH: options.layoutH }),
    ...(options.handOff === undefined ? {} : { handOff: options.handOff }),
    ...(options.handshakeMs === undefined ? {} : { handshakeMs: options.handshakeMs }),
    ...(options.callMs === undefined ? {} : { callMs: options.callMs }),
    ...(options.closeMs === undefined ? {} : { closeMs: options.closeMs }),
    ...(options.env === undefined ? {} : { environment: options.env }),
    worker: {
      command: handedOff ? "" : langGraphAuthInterpreter(root),
      args: ["-I", "-B", selection.worker, selection.module, selection.export],
      declared: selection.inlineEnv ?? {}
    }
  });
  const any = started.auth["*"];
  const auth = any === undefined ? started.auth
    : Object.freeze({ "*": (async request => applyLangGraphFilter(request, await any(request))) satisfies ServeAuthHandler });
  return { authenticate: started.authenticate, auth, close: () => started.close() };
}
