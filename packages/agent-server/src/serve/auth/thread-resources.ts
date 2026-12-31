import { readStudioVerdict, threadScopeCovers, type StudioCronStoreLike, type StudioDevStore } from "@omega/studio";
import { findOperation } from "@omega/studio-protocol";
import { applyServeFilter, serveActionOf, serveRetainsFilter, SERVE_IMPLICIT_ALLOW, SERVE_UNSTAMPED_SCOPE_REASON, serveCronByIdOperation, serveHandlerOf, serveHasHandlers, serveIsStampingDecision, serveRunAnalyticsReadRequest, SERVE_RUN_ANALYTICS_KEY, serveStampSatisfiesFilter, type ServeAuthHandler, type ServeAuthHandlers, type ServeAuthRequest, type ServeResourceContext, serveValidDecision } from "./actions.js";

// Explicit existing-resource operations only; copy uses the source and chat uses the path thread.
const THREAD_OPERATIONS = new Set([
  "getThread", "getThreadState", "getThreadHistory", "queryThreadHistory", "getThreadTotals", "listThreadSubgraphCheckpoints", "getChat",
  "listThreadRuns",
  "updateThread", "deleteThread", "streamThread", "createThreadRun", "createThreadRunStream", "sendChatMessage",
  "editChatMessage", "retryChatReply", "copyThread", "updateThreadState", "seedThread"
]);
// An interrupt is owned through its run: the id in the path is looked up, never trusted as a run id.
const INTERRUPT_OPERATIONS = new Set(["getInterrupt", "resolveInterrupt", "getApproval", "decideApproval"]);
const RUN_OPERATIONS = new Set([
  "deleteRun", "evaluateRun", "listRunEvaluations", "addRunFeedback", "listRunFeedback", "deleteRunFeedback",
  "shareRun", "getRunShare", "listRunShares", "unshareRun",
  "getRun", "joinRun", "getRunState", "listRunCheckpoints", "getRunCheckpoint", "getRunCalls", "getRunTrace", "getRunTraceTree", "getRunTotals", "getRunFile",
  "streamRun", "cancelRun", "pauseRun", "steerRun", "continueRun", "resumeRun", "rerunRun", "forkRun", "getRunBreakpoints", "putRunBreakpoints", "getRunDrift", "getRunMemory", "createRunMemory", "deleteRunMemory", "updateRunMemory",
  "listRunStoreNamespaces", "searchRunStore", "getRunStoreItem", "putRunStoreItem", "deleteRunStoreItem",
  // The row Keep as a test would keep reads the run's input and answer.
  "previewDatasetRow"
]);

const VERDICT_NOT_FOUND = { allow: false, status: 404, reason: "Not found" } as const;
const ASKED_RUN_READS = new Set(["getRun", "getRunCalls", "getRunTrace", "getRunTraceTree", "getRunTotals"]);

// The store parses JSON, but old/corrupt rows can still contain scalars or non-finite numbers.
// Own entries and null-prototype copies keep metadata keys inert, including __proto__.
function snapshot(value: unknown): unknown {
  if (value === null || typeof value === "string" || typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value))) return value;
  if (Array.isArray(value)) return value.map(snapshot);
  if (typeof value !== "object" || value === null || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) throw new Error("Invalid metadata");
  return Object.assign(Object.create(null), Object.fromEntries(Object.entries(value).map(([key, item]) => [key, snapshot(item)])));
}

async function metadata(store: StudioDevStore, threadId: string): Promise<Readonly<Record<string, unknown>> | undefined> {
  // The records seam: Postgres with a run store URL, today's SQLite store without.
  const row = await store.records.threads.get(threadId);
  if (row === undefined) return undefined;
  if (!Object.hasOwn(row, "metadata") || row.metadata === null || typeof row.metadata !== "object" || Array.isArray(row.metadata)) throw new Error("Invalid metadata");
  return snapshot(row.metadata) as Readonly<Record<string, unknown>>;
}

async function resolve(store: StudioDevStore, request: ServeAuthRequest, crons?: () => StudioCronStoreLike): Promise<ServeResourceContext> {
  if (!Object.hasOwn(request, "operationId") || !Object.hasOwn(request, "method") || !Object.hasOwn(request, "pathname")) throw new Error("Invalid request");
  if (request.operationId === "createThreadCron") {
    // Cron routes are not in the Studio operation matcher. Resolve their run target through the usual path.
    const match = /^\/studio\/v1\/threads\/([^/]+)\/crons$/.exec(request.pathname);
    if (request.method !== "POST" || !match) throw new Error("Invalid path");
    return await resolve(store, { ...request, operationId: "createThreadRun", pathname: `/studio/v1/threads/${match[1]}/runs` });
  }
  if (["getCron", "updateCron", "deleteCron", "runCron"].includes(request.operationId)) {
    // Cron routes are a separate mount, outside the Studio operation matcher.
    const run = request.operationId === "runCron";
    const method = run ? "POST" : request.operationId === "getCron" ? "GET" : request.operationId === "updateCron" ? "PATCH" : "DELETE";
    const segments = request.pathname.split("/");
    if (request.method !== method || segments.length !== (run ? 6 : 5) || segments.slice(0, 4).join("/") !== "/studio/v1/crons" ||
      segments[4] === "" || (run && segments[5] !== "run")) throw new Error("Invalid path");
    const row = await crons?.().get(decodeURIComponent(segments[4]!));
    if (row === undefined) return { kind: "unsupported" };
    if (!Object.hasOwn(row, "threadId")) throw new Error("Invalid cron link");
    if (row.threadId === null) return { kind: "unsupported" };
    if (typeof row.threadId !== "string") throw new Error("Invalid cron link");
    const found = await metadata(store, row.threadId);
    return found === undefined ? { kind: "thread", state: "missing", threadId: row.threadId }
      : { kind: "thread", state: "found", threadId: row.threadId, metadata: found };
  }
  if (INTERRUPT_OPERATIONS.has(request.operationId)) {
    const operation = findOperation(request.method.toLowerCase(), request.pathname);
    if (operation === undefined || !Object.hasOwn(operation, "operationId") || operation.operationId !== request.operationId) throw new Error("Invalid path");
    const segments = request.pathname.split("/");
    if ((segments[3] !== "interrupts" && segments[3] !== "approvals") || segments[4] === undefined || segments[4] === "") throw new Error("Invalid path");
    // A chat script approval (osa-...) belongs to a chat session, not to a stored run: it is decided by the action table alone.
    if (segments[3] === "approvals" && /^osa-[a-z2-7]{16}$/.test(decodeURIComponent(segments[4]))) return { kind: "unsupported" };
    return await runContext(store, await interruptRunOf(store, decodeURIComponent(segments[4])) ?? "");
  }
  const thread = THREAD_OPERATIONS.has(request.operationId);
  if (!thread && !RUN_OPERATIONS.has(request.operationId)) return { kind: "unsupported" };
  // Use the same operation matcher as front authorization, not a broad resource/action heuristic.
  const operation = findOperation(request.method.toLowerCase(), request.pathname);
  if (operation === undefined || !Object.hasOwn(operation, "operationId") || operation.operationId !== request.operationId) throw new Error("Invalid path");
  const segments = request.pathname.split("/");
  if (segments[3] !== (thread ? "threads" : "runs")) throw new Error("Invalid path");
  // Decode every parameter once (including checkpoint ids); malformed encoding never reaches upstream.
  const id = segments.slice(4).map(segment => decodeURIComponent(segment))[0];
  if (id === undefined || id === "") throw new Error("Invalid path");
  if (thread) {
    const found = await metadata(store, id);
    return found === undefined ? { kind: "thread", state: "missing", threadId: id }
      : { kind: "thread", state: "found", threadId: id, metadata: found };
  }
  return await runContext(store, id, request.operationId === "deleteRun");
}

/** The run's context; an empty or unknown id is a missing run, which an ownership policy refuses. */
async function runContext(store: StudioDevStore, id: string, deletion = false): Promise<ServeResourceContext> {
  let link: { readonly threadId: string | null } | undefined = id === "" ? undefined : await store.records.threads.linkOf(id);
  // studio_run_deletions is local SQLite and is not written with a run store URL (run delete refuses there).
  if (link === undefined && deletion && !store.runStoreExternal && store.sqlite.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'studio_run_deletions'").get()) {
    const saved = store.sqlite.prepare("SELECT thread_id FROM studio_run_deletions WHERE run_id = ? AND expires_at > ?").get(id, new Date().toISOString());
    if (saved !== undefined && Object.hasOwn(saved, "thread_id") && typeof saved.thread_id === "string") link = { threadId: saved.thread_id };
  }
  if (link === undefined) return { kind: "run", state: "missing", runId: id };
  if (!Object.hasOwn(link, "threadId")) throw new Error("Invalid run link");
  if (link.threadId === null) return { kind: "run", state: "unbound", runId: id };
  if (typeof link.threadId !== "string") throw new Error("Invalid run link");
  const found = await metadata(store, link.threadId);
  return found === undefined ? { kind: "run", state: "orphan", runId: id, threadId: link.threadId }
    : { kind: "run", state: "linked", runId: id, threadId: link.threadId, metadata: found };
}

/**
 * The run an interrupt belongs to: its stored row, else (Studio stores rows lazily) the run its id was built from,
 * `${runId}:${kind}:${key}`, only when that run is known here. Undefined: unknown, refused like a missing run.
 */
async function interruptRunOf(store: StudioDevStore, id: string): Promise<string | undefined> {
  // With a run store URL whose interrupt rows are the shared Postgres ones (the local file holds none): the stored row decides first
  // there too. A URL store without shared rows keeps them in the local file, read below.
  const shared = store.runStoreExternal ? store.records.interrupts : undefined;
  if (shared !== undefined) {
    let found: Awaited<ReturnType<typeof shared.get>>;
    try { found = await shared.get(id); } catch { throw new Error("Interrupt lookup failed"); }
    if (found !== undefined) {
      if (typeof found.runId !== "string" || found.runId === "") throw new Error("Invalid interrupt row");
      return found.runId;
    }
    return await runFromInterruptId(store, id);
  }
  let row: unknown;
  try { row = store.sqlite.prepare("SELECT run_id FROM studio_interrupts WHERE id = ?").get(id); } catch { throw new Error("Interrupt lookup failed"); }
  if (row !== undefined && row !== null) {
    if (typeof row !== "object" || !Object.hasOwn(row, "run_id")) throw new Error("Invalid interrupt row");
    const runId: unknown = (row as Record<string, unknown>).run_id;
    if (typeof runId !== "string" || runId === "") throw new Error("Invalid interrupt row");
    return runId;
  }
  return await runFromInterruptId(store, id);
}

/** A row not stored yet (Studio stores rows lazily): the run its id was built from, `${runId}:${kind}:${key}`, only when that run is known. */
async function runFromInterruptId(store: StudioDevStore, id: string): Promise<string | undefined> {
  const separator = id.indexOf(":");
  if (separator <= 0) return undefined;
  const runId = id.slice(0, separator);
  return await store.records.threads.linkOf(runId) === undefined ? undefined : runId;
}

/** The thread an interrupt's run is on; undefined for an unknown interrupt, a run on no thread, or an unreadable row. */
export async function interruptThreadOf(store: StudioDevStore, interruptId: string): Promise<string | undefined> {
  try {
    const runId = interruptId === "" ? undefined : await interruptRunOf(store, interruptId);
    const threadId = runId === undefined ? undefined : (await store.records.threads.linkOf(runId))?.threadId;
    return typeof threadId === "string" && threadId !== "" ? threadId : undefined;
  } catch { return undefined; }
}

/** The thread a run is on, read through the records seam (Postgres with a run store URL); undefined for none or an unreadable store. */
export async function runThreadOf(store: StudioDevStore, runId: string): Promise<string | undefined> {
  try {
    const threadId = runId === "" ? undefined : (await store.records.threads.linkOf(runId))?.threadId;
    return typeof threadId === "string" && threadId !== "" ? threadId : undefined;
  } catch { return undefined; }
}

/** A2A ListTasks under a list scope: whether the run's thread carries the scope's server-stamped values. */
export async function a2aTaskInScopeOf(store: StudioDevStore, runId: string, scope: Readonly<Record<string, string>>): Promise<boolean> {
  const threadId = (await store.records.threads.linkOf(runId))?.threadId;
  return threadScopeCovers(threadId == null ? undefined : (await store.records.threads.get(threadId))?.metadata, scope);
}

/** Bind once to the server's opened store; resolve afresh on every handler invocation. */
export function bindThreadResourceAuth(original: ServeAuthHandlers | undefined, store: StudioDevStore, crons?: () => StudioCronStoreLike): ServeAuthHandlers | undefined {
  if (original === undefined) return undefined;
  // A table with no handler (authentication alone) decides as the allow-all table, and stays one: the front reads it as a
  // deployment with no handlers (run analytics, serveHasHandlers), as it reads the unbound table.
  if (!serveHasHandlers(original)) return Object.freeze({});
  // The getRunAnalytics handler is read once, here: the bound key the front reads as the opt-in and the handler that decides are one.
  let analyticsHandler: ServeAuthHandler | undefined;
  try { analyticsHandler = original[SERVE_RUN_ANALYTICS_KEY] ?? undefined; } catch { analyticsHandler = undefined; }
  const decide: ServeAuthHandler = async request => {
    if (!Object.hasOwn(request, "resource") || !Object.hasOwn(request, "action")) return { allow: false, status: 403, reason: "Resource authorization unavailable." };
    if (request.operationId === "getVerdict") return await verdictReadable(request) ? SERVE_IMPLICIT_ALLOW : VERDICT_NOT_FOUND;
    let hiddenAskedRun: string | undefined;
    // A child is read through the policy of the indexed asking run. Rebase the path as well as the resource
    // context: a rule keyed to the asking run's id must not be bypassed through an asked-run URL.
    if (((request.method === "GET" && ASKED_RUN_READS.has(request.operationId)) || (request.method === "POST" && request.operationId === "steerRun")) && store.askedRuns !== undefined) {
      const [, , , , wireId, suffix] = request.pathname.split("/");
      let id: string | undefined;
      try { id = wireId === undefined ? undefined : decodeURIComponent(wireId); } catch { /* resolve rejects it */ }
      if (id?.startsWith("run_")) {
        const parentId = await store.askedRuns.parentOf(id);
        if (parentId !== undefined) {
          hiddenAskedRun = id;
          try {
            const resourceContext = await runContext(store, parentId);
            if (resourceContext.kind === "run" && resourceContext.state !== "missing" && resourceContext.state !== "orphan") {
              const pathname = `/studio/v1/runs/${encodeURIComponent(parentId)}`;
              const allowed = async (operationId: string, path: string) => {
                const parentAction = operationId === "getRun" ? { method: "GET", ...serveActionOf("getRun")! } : {};
                const asking = Object.assign(Object.create(null), request, parentAction, { operationId, pathname: path, resourceContext }) as ServeAuthRequest;
                const decideParent = serveHandlerOf(original, asking);
                return decideParent === undefined || applyServeFilter(resourceContext, serveValidDecision(await decideParent(asking))).allow;
              };
              // The child exposes the parent backlink, so even its subroutes require the parent's own read.
              if (await allowed("getRun", pathname) && (suffix === undefined || await allowed(request.operationId, `${pathname}/${suffix}`))) return SERVE_IMPLICIT_ALLOW;
            }
          } catch { /* resolve the outward decision as a missing run */ }
        }
      }
    }
    // Evaluate a hidden child as a missing run without passing its parent's context back to the policy.
    // An explicit denial for that request applies as written; an allow cannot expose the child.
    const hidden = hiddenAskedRun === undefined ? undefined
      : { allow: false, status: 404, reason: `run ${hiddenAskedRun} was not found` } as const;
    // Deliberately retain decideServeRequest's inherited/non-enumerable lookup and precedence.
    // Built-in refusals run in decideServeRequest before this wrapper is invoked.
    const handler = analyticsHandler !== undefined && serveRunAnalyticsReadRequest(request) ? analyticsHandler : serveHandlerOf(original, request);
    if (handler === undefined) return hidden ?? SERVE_IMPLICIT_ALLOW;
    let resourceContext: ServeResourceContext;
    try {
      resourceContext = hiddenAskedRun === undefined ? await resolve(store, request, crons)
        : { kind: "run", state: "missing", runId: hiddenAskedRun };
    }
    catch { return { allow: false, status: 403, reason: "Resource authorization unavailable." }; }
    // Never merge metadata into the request or catch a malformed/throwing policy as an allow.
    const decision = serveValidDecision(await handler(Object.assign(Object.create(null), request, { resourceContext }) as ServeAuthRequest));
    // A create that stamps a new thread must stamp it for its filter; a copy's filter is dropped below, so this is checked first.
    if (serveIsStampingDecision(request) && !serveStampSatisfiesFilter(decision)) return { allow: false, status: 403, reason: SERVE_UNSTAMPED_SCOPE_REASON };
    // A filter on a by-id operation is matched here for every handler; a decision already reduced (no filter) passes untouched.
    // A cron's own routes keep the filter: the cron mount enforces it as scope (even when the cron's thread is gone).
    const scoped = serveCronByIdOperation(request.operationId) ? decision : applyServeFilter(resourceContext, decision, serveRetainsFilter(request.operationId));
    return scoped.allow && hidden !== undefined ? hidden : scoped;
  };
  /**
   * Whether the caller may read a verdict: its two runs, each decided as that run's own read is (its path, context and filter). Every
   * refusal, a policy that throws and an unknown id give one answer, so it never says that a verdict exists or what is in it.
   */
  const verdictReadable = async (request: ServeAuthRequest): Promise<boolean> => {
    try {
      const segments = request.pathname.split("/");
      const verdict = segments.length !== 5 || segments[3] !== "verdicts" ? undefined : readStudioVerdict(store, decodeURIComponent(segments[4]!));
      if (verdict === undefined) return false;
      for (const runId of [verdict.candidateRunId, verdict.baselineRunId]) {
        // A filter lets a run without a link through to the run route's own 404, which nobody asks here.
        if (await store.records.threads.linkOf(runId) === undefined) return false;
        const read = Object.assign(Object.create(null), request, { method: "GET", ...serveActionOf("getRun")!, operationId: "getRun", pathname: `/studio/v1/runs/${encodeURIComponent(runId)}` }) as ServeAuthRequest;
        if (!(await decide(read)).allow) return false;
      }
      // Last, the verdict's own operation, on the candidate's run: a policy may refuse it by name.
      const resourceContext = await runContext(store, verdict.candidateRunId);
      const asked = Object.assign(Object.create(null), request, { resourceContext }) as ServeAuthRequest;
      const handler = serveHandlerOf(original, asked);
      return handler === undefined || applyServeFilter(resourceContext, serveValidDecision(await handler(asked))).allow;
    } catch { return false; }
  };
  // The cron mount asks a `crons` decision only where the project wrote a `crons` or `crons:<action>` handler, so those keys stay visible.
  const cronKeys = Object.keys(original).filter(key => key === "crons" || key.startsWith("crons:"));
  // `*` does not cover price writes, so a prices:write (or prices) handler of the original must be reachable by its own key.
  let priced: boolean;
  try { priced = (original["prices:write"] ?? original.prices) !== undefined; } catch { priced = true; }
  // The front refuses run analytics without a runs:read filter unless the table opts in with a getRunAnalytics handler, so that key
  // stays visible; decide's own lookup asks it. A table that throws on the lookup has not opted in (the front then refuses).
  const analytics = analyticsHandler !== undefined;
  return { "*": decide, ...Object.fromEntries(cronKeys.map(key => [key, decide])), ...(priced ? { "prices:write": decide } : {}),
    ...(analytics ? { [SERVE_RUN_ANALYTICS_KEY]: decide } : {}) };
}
