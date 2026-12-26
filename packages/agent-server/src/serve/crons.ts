// Crons on a deployment's own API: one concern, the cron routes and the loop that fires them. The routes are a
// front-server mount above the Studio mount, so they pass the front's checks first (origin, the bearer token); the
// mount then asks the auth action table's handlers as it would for a run (a cron starts runs as the deployment):
// create is `runs:create` (on a thread, `threads:create_run`, as a run on that thread is), list, search and count `runs:search`, read
// `runs:read`, updates and manual runs `runs:update`, delete `runs:delete`. Changing a saved run request or running it
// now also requires the create permissions. A delegated schedule must reauthorize its owner for each start.
// The deployment's token is enough; there is no other role. A cron's view names the token that made it by a short
// digest of the token, never the token, and never shows the input its runs start with.
//
// Each firing starts its run through Studio's own run start, on Studio's loopback port with Studio's own token, as
// a background run with an Idempotency-Key named after the firing: it starts exactly as an API run would (presets,
// multitask strategy, --max-concurrent-runs, webhooks), and a second start of one firing returns the first run. The
// loop does not run in a check container (OMEGA_RUN_SOURCE=check), and stops when the server drains.
//
//   POST   /studio/v1/crons                      stateless runs, or newThread: true for a fresh thread per firing (201)
//   POST   /studio/v1/threads/{threadId}/crons   a cron whose firings run on the thread (201)
//   GET    /studio/v1/crons                      every cron, and the limit
//   POST   /studio/v1/crons/search               filter by entry, thread, pause state or metadata, sort and page; with the total
//   POST   /studio/v1/crons/count                how many crons match the same filter
//   GET    /studio/v1/crons/{cronId}             one cron
//   PATCH  /studio/v1/crons/{cronId}             change schedule, timezone, input, metadata or pause state
//   POST   /studio/v1/crons/{cronId}/run         start a background run now (202), without changing the schedule
//   DELETE /studio/v1/crons/{cronId}             delete

import { PRESET_DECISION_HEADER } from "./preset-decision.js";
import { createHash, randomUUID } from "node:crypto";
import { findProviderFileReference, PROVIDER_FILE_ID_NOT_ALLOWED_CODE, PROVIDER_FILE_ID_NOT_ALLOWED_MESSAGE } from "@omega/core";
import type { IncomingMessage } from "node:http";
import {
  defaultEntryOf, holdStudioScheduleStart, StudioCronScheduler, StudioCronStore, studioCronView, type StudioCronCreateInput, type StudioCronFire, type StudioCronSchedulerOptions, type StudioCronRow, type StudioCronStoreLike,
  type StudioDevStore, type StudioProject
} from "@omega/studio";
import {
  carriesMcpServers, parseStudioCronCreate, parseStudioCronSearch, parseStudioCronUpdate, parseStudioRunWebhook, studioCronRunRequest, STUDIO_CRON_LIMIT, STUDIO_CRON_REQUEST_FIELDS, studioCronCreatedBy, StudioCronError, studioCronNotFoundSentence,
  StudioProtocolError, type JsonObject, type JsonValue, type StudioCronCount, type StudioCronList, type StudioCronSearchPage
} from "@omega/studio-protocol";
import { decideServeRequest, SERVE_ALLOW_ALL, SERVE_IMPLICIT_ALLOW, serveCronScopeOf, serveCronStampOf, serveStampSatisfiesFilter, SERVE_UNSTAMPED_SCOPE_REASON, serveThreadScopeOf, type ServeAction, type ServeAuthHandlers, type ServeAuthRequest, type ServeResource, servePresetReadable } from "./auth/actions.js";
import type { ServeMount, ServeMountContext } from "./mounts/types.js";
import { receiptActor } from "./mounts/studio.js";
import { principalIdempotencyKey } from "./dispatch-principal-key.js";
import { originalIdempotencyKeys } from "./proxy.js";

const CRONS_PATH = "/studio/v1/crons";
/** What a cron route answers on a server whose run store URL has no cron store (a run store opened without one). */
export const SERVE_CRONS_RUN_STORE_URL_REFUSAL = "crons are not yet supported with --run-store-url";
const ONE_CRON = /^\/studio\/v1\/crons\/([^/]+)$/;
const RUN_CRON = /^\/studio\/v1\/crons\/([^/]+)\/run$/;
const SEARCH_CRONS = `${CRONS_PATH}/search`;
const COUNT_CRONS = `${CRONS_PATH}/count`;
const THREAD_CRONS = /^\/studio\/v1\/threads\/([^/]+)\/crons$/;
const MAX_BODY_BYTES = 200_000;

/** The run events contract's sentence for a run or cron create that names a webhook where no run events are sent. */
export const SERVE_CRON_WEBHOOK_UNAVAILABLE =
  "Run webhooks are not available on this deployment. They are delivered by Future AGI: deploy this agent on Future AGI to use them, or send the run again with \"webhook\": null.";

export interface ServeCronsOptions {
  readonly devStore: StudioDevStore;
  /** Enabled tenant from verified dispatch configuration; absent means delegated schedules cannot fire. */
  readonly dispatchTenant?: string | undefined;
  /** The project the server serves now (its entries and default entry). */
  readonly project: () => StudioProject;
  /** The bearer token's digest, `sha256:<64 hex digits>`; a cron's view shows its first 12 digits. */
  readonly tokenDigest: string;
  /** The auth action table's handlers (default: allow-all). */
  readonly auth?: ServeAuthHandlers | undefined;
  /** The server sends run events: a cron may name a webhook. */
  readonly runEvents: boolean;
  /** Studio's loopback address and its own token: where each firing's run starts. */
  readonly upstream: { readonly host: string; readonly port: number; readonly token: string };
  /** A check container (OMEGA_RUN_SOURCE=check): the routes answer, nothing fires. */
  readonly checkRun: boolean;
  /**
   * Who this server is across restarts (a deployed server: its name and revision). Each claim names this server and this
   * process, and a start settles at once the claims an earlier process of the same server left. Absent: no claim names a server,
   * and every unstarted claim waits out the ten-minute window.
   */
  readonly server?: string | undefined;
  /** The loop's clock (default Date.now) and how often it reads the crons (default 1 s). Tests set them. */
  readonly clock?: () => number;
  readonly tickMs?: number;
  /** Told about a firing the loop could not start. */
  readonly onError?: (error: unknown) => void; /** Told, in one sentence, about a cron whose times the loop skipped because they were more than a minute late. */ readonly onSkipped?: (message: string) => void;
  /** Revision overlap (flag on only): claims fenced by this runtime's admission (revision-staging.ts). */
  readonly revision?: StudioCronSchedulerOptions["revision"];
  /** A managed revision's runtime. On a run store URL every write of its crons is made in its revision gate, so a revision without its lease fires nothing. */
  readonly runtime?: NonNullable<StudioCronSchedulerOptions["revision"]>["runtime"] | undefined;
}

export interface ServeCrons {
  readonly mount: ServeMount;
  /** The SQLite file's cron store. With a run store URL the crons are in Postgres and this throws: read them through `records`. */
  readonly store: StudioCronStore;
  /** The cron store the mount and the loop use: the SQLite file's, or with a run store URL the one on its database. Every call may answer with a promise. */
  readonly records: StudioCronStoreLike;
  /** Starts the loop (not in a check container). */
  start(): void;
  /** Fires nothing more; resolves when the run starts already begun have settled. */
  stop(): Promise<void>;
}

/** A firing's idempotency key: scoped like the HTTP request of the same principal, key and scope (the creator's filter and threads stamp as the cron row kept them). */
export function firingKey(row: StudioCronRow, key: string): string {
  return row.createdBy.startsWith("dispatch:") && Object.hasOwn(row, "dispatchTenant") && row.dispatchTenant
    ? principalIdempotencyKey(row.createdBy, key, row.dispatchTenant, {
      filter: Object.hasOwn(row, "scope") ? row.scope ?? undefined : undefined, stamp: Object.hasOwn(row, "threadStamp") ? row.threadStamp ?? undefined : undefined
    }) : key;
}

const NO_CREATOR_POLICY = Object.freeze({ allow: false, status: 403, reason: "No creator policy authorized this schedule." } as const);
async function decideCreator(options: Pick<ServeCronsOptions, "auth">, request: ServeAuthRequest) {
  const auth = Object.hasOwn(options, "auth") ? options.auth : undefined;
  const decision = auth && await decideServeRequest(auth, request);
  return decision && decision !== SERVE_IMPLICIT_ALLOW && Object.hasOwn(decision, "allow") && (decision.allow === true || decision.allow === false)
    ? decision : NO_CREATOR_POLICY;
}

export function serveCrons(options: ServeCronsOptions): ServeCrons {
  const claimant = options.server === undefined ? undefined : { server: options.server, process: randomUUID() };
  // With a run store URL the crons, their firings and their claims are rows in its database, shared by every server on it.
  const shared = options.devStore.runStoreExternal ? options.devStore.cronRecords : undefined;
  const unavailable = options.devStore.runStoreExternal && shared === undefined;
  const postgres = shared === undefined ? undefined
    : shared({ ...(options.clock === undefined ? {} : { clock: options.clock }), runs: options.devStore.runs, firingKey, ...(claimant === undefined ? {} : { claimant }),
      ...(options.runtime === undefined ? {} : { runtime: options.runtime }) });
  const records: StudioCronStoreLike = postgres ?? new StudioCronStore(options.devStore.sqlite, options.clock, options.devStore.runs, firingKey, claimant); if (options.onSkipped !== undefined) tellSkipped(records, options.onSkipped);
  const scheduler = new StudioCronScheduler({
    store: records, fire: serveCronFire(options.upstream, records, options, options.devStore.presets),
    deleteThread: async (threadId) => {
      const { host, port, token } = options.upstream;
      const response = await fetch(`http://${host}:${port}/studio/v1/threads/${encodeURIComponent(threadId)}`, {
        method: "DELETE", headers: { authorization: `Bearer ${token}`, "x-omega-actor": "cron", "x-omega-cron-cleanup": "terminal" }, signal: AbortSignal.timeout(10_000)
      });
      await response.text();
      if (!response.ok && response.status !== 404) throw new Error(`Cron thread cleanup failed (HTTP ${response.status}).`);
    },
    ...(options.clock === undefined ? {} : { clock: options.clock }), ...(options.tickMs === undefined ? {} : { tickMs: options.tickMs }),
    ...(options.onError === undefined ? {} : { onError: options.onError }), ...(options.revision === undefined ? {} : { revision: options.revision })
  });
  return {
    mount: serveCronsMount(records, postgres, unavailable, options),
    get store(): StudioCronStore {
      if (!(records instanceof StudioCronStore)) throw new Error("This server's crons are in its run store URL's database: read them through `records`.");
      return records;
    },
    records,
    start: () => { if (!options.checkRun && !unavailable) scheduler.start(); },
    stop: () => scheduler.stop()
  };
}

/** Whether a path is one of the cron routes. */
export function isServeCronPath(pathname: string): boolean {
  return pathname === CRONS_PATH || ONE_CRON.test(pathname) || THREAD_CRONS.test(pathname) || RUN_CRON.test(pathname);
}

/** What a firing reads of the presets: whether one is stamped into a scope, and an entry's default. */
type CronPresets = { covered(id: string, scope: Readonly<Record<string, string>> | undefined): boolean; defaultOf?(entryId: string): string | null };

/**
 * Whether a firing's run may use the preset it resolves (preset-decision.ts). A scheduled firing has no caller: a preset the schedule
 * names was decided with its creator's read when it was created or updated, and the entry's default (which can change after) is
 * decided only when the deployment has no auth handlers. A run now is decided with its caller's read.
 */
type CronPresetReadable = (presetId: string, entryDefault: boolean) => Promise<boolean>;

/** Starts a firing's run on Studio's loopback port, as a background run carrying the firing's Idempotency-Key. */
export function serveCronFire(upstream: ServeCronsOptions["upstream"], store?: StudioCronStoreLike, delegation?: CronDelegation,
  presets?: CronPresets): StudioCronFire {
  return async (firing) => {
    const result = await startCronRun(upstream, firing.cron, firing.idempotencyKey,
      threadId => store?.recordCleanupThread(firing.cron.id, firing.scheduledAt, threadId), delegation, presets,
      async (_presetId, entryDefault) => !entryDefault || delegation?.auth === undefined, { scheduledAt: firing.scheduledAt });
    const runId = own(result.body, "id");
    return result.started && typeof runId === "string" ? { runId } : { skipped: cronRefusalCode(result.status, result.body) };
  };
}

/** The same dispatch for scheduled and manual starts. Only scheduled starts record a cleanup thread. */
async function startCronRun(upstream: ServeCronsOptions["upstream"], cron: StudioCronRow, idempotencyKey: string, onThread?: (id: string) => void | Promise<void>,
  delegation?: CronDelegation,
  presets?: CronPresets, readable: CronPresetReadable = async () => false, trigger: CronTrigger = {}): Promise<{
  readonly status: number; readonly body: Record<string, unknown> | undefined; readonly started: boolean;
}> {
  // A stored request is a run request: create and update refuse a command, and a row that holds one anyway is not fired, since a
  // firing is decided as a run start and never as a command (resumeRun, updateThreadState).
  if (Object.hasOwn(cron.request, "command")) return { status: 403, started: false, body: { error: { code: "forbidden" } } };
  const stored = Object.fromEntries(Object.entries(cron.request).filter(([key]) => key !== "newThread" && key !== "onRunCompleted"));
  // A stored request is checked as it becomes a run, before a newThread cron creates its thread: a value saved earlier cannot pass.
  if (findProviderFileReference(stored) !== undefined) {
    return { status: 400, started: false, body: { error: { code: PROVIDER_FILE_ID_NOT_ALLOWED_CODE, message: PROVIDER_FILE_ID_NOT_ALLOWED_MESSAGE } } };
  }
  // A stored request that carries MCP servers does not become a run, and no empty thread is made for it.
  if (carriesMcpServers(stored)) return { status: 400, started: false, body: { error: { code: "mcp_servers_not_allowed" } } };
  const request = studioCronRunRequest(stored);
  let threadId = cron.threadId, actor = "cron";
  // A scoped creator's schedule may only keep using a preset that is still stamped into the scope it was created under; a deleted
  // one is in none. The refusal carries a fixed code and nothing of the preset or the scope. The run request then carries the
  // scope, so the run's own preset lookup (the named one, or the entry default) resolves under it.
  const scope = Object.hasOwn(cron, "scope") ? cron.scope : undefined;
  // `preset: null` is the explicit "run the entry as written": nothing to check, and the scope header below still bounds the entry default.
  const presetRef = own(cron.request, "preset");
  const presetId = own(presetRef, "id");
  // The stored reference carries the incarnation of the preset its creator named (withPresetIncarnation): Studio refuses a preset
  // deleted and created again under the same id with 409 preset_replaced, which skips the firing. This check is by id and scope.
  // Naming the entry's own id with no version is the implicit assistant, not a preset (withStudioPreset runs the entry as written): nothing to check.
  const implicit = typeof presetId === "string" && presetId === cron.entryId && own(presetRef, "version") === undefined;
  if (scope !== undefined && presetRef !== undefined && presetRef !== null && !implicit && (typeof presetId !== "string" || presets === undefined || !presets.covered(presetId, scope))) {
    return { status: 403, started: false, body: { error: { code: "preset_not_covered" } } };
  }
  const scopeHeader = scope === undefined ? {} : { "x-omega-thread-scope": JSON.stringify(scope) };
  if (cron.createdBy.startsWith("dispatch:") || Object.hasOwn(cron, "dispatchTenant")) {
    const denied = { status: 403, started: false, body: { error: { code: "forbidden" } } };
    if (!cron.createdBy.startsWith("dispatch:") || !Object.hasOwn(cron, "dispatchTenant") || !delegation || !Object.hasOwn(delegation, "dispatchTenant") ||
        !delegation.dispatchTenant || delegation.dispatchTenant !== cron.dispatchTenant || own(cron.request, "newThread") === true) return denied;
    const principal = { kind: "dispatch" as const, id: cron.createdBy };
    const decision = await decideCreator(delegation, { principal, method: "POST", ...(threadId === null
      ? { operationId: "createRun", resource: "runs", action: "create", pathname: "/studio/v1/runs" } as const
      : { operationId: "createThreadRun", resource: "threads", action: "create_run", pathname: `/studio/v1/threads/${encodeURIComponent(threadId)}/runs` } as const) });
    if (decision.allow !== true) return denied;
    actor = receiptActor(principal);
  }
  if (own(cron.request, "newThread") === true) {
    const response = await fetch(`http://${upstream.host}:${upstream.port}/studio/v1/threads`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${upstream.token}`, "x-omega-actor": "cron", "content-type": "application/json", "idempotency-key": `${idempotencyKey}.thread`,
        // The creator's threads stamp, so a scoped creator's fresh thread is stamped for its scope (the cron's own owner stamp is separate).
        ...(cron.threadStamp === null ? {} : { "x-omega-thread-stamp": JSON.stringify(cron.threadStamp) })
      },
      body: JSON.stringify({ entryId: cron.entryId })
    });
    const body = parsed(await response.text());
    const id = own(body, "id");
    if (!response.ok || typeof id !== "string") return { status: response.status, body, started: false };
    threadId = id;
    await onThread?.(threadId);
  }
  const route = threadId === null ? "/studio/v1/runs" : `/studio/v1/threads/${encodeURIComponent(threadId)}/runs`;
  // The run carries the decision on the one preset it uses: the one the schedule names, else the entry's default, else none.
  const candidate = presetRef === undefined ? presets?.defaultOf?.(cron.entryId) ?? null : implicit || typeof presetId !== "string" ? null : presetId;
  const decision = JSON.stringify([{ id: candidate, readable: candidate === null ? true : await readable(candidate, presetRef === undefined) }]);
  // The run is stamped as this schedule's (startedBy), as the schedule is at this firing: Studio reads the stamp this process holds for the
  // request's Idempotency-Key, so it holds under omega dev too, where no x-omega-* header is read.
  const store = delegation !== undefined && Object.hasOwn(delegation, "devStore") ? delegation.devStore : undefined;
  const release = store === undefined ? undefined : holdStudioScheduleStart(store, idempotencyKey, {
    id: cron.id, entry: cron.entryId, cron: cron.schedule, timezone: cron.timezone, ...(trigger.scheduledAt === undefined ? {} : { scheduledAt: trigger.scheduledAt }),
    ...(trigger.runNow === true ? { runNow: true as const } : {})
  });
  const response = await fetch(`http://${upstream.host}:${upstream.port}${route}`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${upstream.token}`, "x-omega-actor": actor, "content-type": "application/json", prefer: "respond-async", "idempotency-key": idempotencyKey, ...scopeHeader,
      // The run a firing starts takes the cron's stream fields, which a run started directly may not name.
      "x-omega-cron-run": "1",
      [PRESET_DECISION_HEADER]: decision,
      // A delegated firing's key is its creator's serve-scoped key, so Studio admits it under the reserved prefix (dispatch creators only).
      ...(cron.createdBy.startsWith("dispatch:") ? { "x-omega-serve-scoped-key": "1" } : {})
    },
    body: JSON.stringify(request)
  }).finally(() => release?.());
  const body = parsed(await response.text());
  return { status: response.status, body, started: response.ok && typeof own(body, "id") === "string" };
}

/** What a dispatch is told of who it acts for; the server's own options also carry the dev store its runs are stamped in. */
type CronDelegation = Pick<ServeCronsOptions, "dispatchTenant" | "auth"> & { readonly devStore?: StudioDevStore };
/** Which start of the schedule this is: a scheduled firing (its time), or its Run now (no firing: it does not move the schedule). */
type CronTrigger = { readonly scheduledAt?: string; readonly runNow?: true };

/** The named fields of a view that it has, and always its id. */
function pick(view: Record<string, unknown>, fields: readonly string[]): Record<string, unknown> {
  return Object.fromEntries(["id", ...fields.filter(field => field !== "id")].filter(field => Object.hasOwn(view, field)).map(field => [field, view[field]]));
}

function own(value: unknown, field: string): unknown {
  return typeof value === "object" && value !== null && !Array.isArray(value) && Object.hasOwn(value, field)
    ? (value as Record<string, unknown>)[field] : undefined;
}

function cronRefusalCode(status: number, body: Record<string, unknown> | undefined): string {
  const code = own(own(body, "error"), "code");
  return typeof code === "string" && /^[a-z][a-z0-9_]{0,63}$/.test(code) ? code : `http_${status}`;
}

function manualCronKey(req: IncomingMessage, cronId: string): string {
  const key = Object.hasOwn(req.headers, "idempotency-key") ? req.headers["idempotency-key"] : undefined;
  if (key !== undefined && (typeof key !== "string" || !/^[\x20-\x7e]{1,255}$/.test(key))) {
    throw new StudioCronError("invalid_cron", "Idempotency-Key must contain 1 to 255 printable ASCII characters.", 400, { field: "Idempotency-Key" });
  }
  // A bounded key leaves room for .thread, keeps caller values private and cannot collide with scheduled firings.
  const digest = createHash("sha256").update(key ?? randomUUID()).digest("hex");
  return `omega-cron-run.${cronId}.${digest}`;
}

type CronOperation = {
  readonly operationId: string;
  /** What the run a firing starts is asked as: `runs`, or `threads` for a cron on a thread. */
  readonly resource: ServeResource;
  readonly action: ServeAction;
  /** For one cron's routes: the answer for an unknown cron, which a policy's 404 must match exactly. */
  readonly unknown?: () => StudioCronError;
  /** For one cron's routes: the cron id the path names, which an auth scope is checked against before anything runs. */
  readonly cronId?: string;
  run(context: ServeMountContext, scope?: Readonly<Record<string, string>>, owner?: CronOwnerDecision): Promise<void>;
};

/** What a `crons` decision adds: the owner stamp of a create, and the owner filter of every other route. */
interface CronOwnerDecision {
  readonly stamp?: Readonly<Record<string, string>> | undefined;
  readonly scope?: Readonly<Record<string, string>> | undefined;
}

const CRON_ACTIONS: Readonly<Record<string, ServeAction>> = {
  createCron: "create", createThreadCron: "create", getCron: "read", updateCron: "update", runCron: "update", deleteCron: "delete", listCrons: "search"
};

function serveCronsMount(store: StudioCronStoreLike, postgres: ReturnType<NonNullable<StudioDevStore["cronRecords"]>> | undefined, unavailable: boolean, options: ServeCronsOptions): ServeMount {
  const createdBy = studioCronCreatedBy(options.tokenDigest);
  /** A thread, read where the thread rows are: the run store URL's database, else the SQLite file. */
  const threadOf = async (id: string) => options.devStore.runStoreExternal ? await options.devStore.records.threads.get(id) : options.devStore.threads.get(id);
  const principalOf = (context: ServeMountContext) => Object.hasOwn(context, "principal") ? context.principal : undefined;
  const operationOf = (method: string, pathname: string): CronOperation | undefined => {
    if (pathname === CRONS_PATH) {
      if (method === "POST") return { operationId: "createCron", resource: "runs", action: "create", run: (context, scope, owner) => create(context, null, owner, scope) };
      if (method === "GET") return { operationId: "listCrons", resource: "runs", action: "search", run: (context, scope, owner) => list(context, scope, owner) };
      return undefined;
    }
    // Before one cron's routes: only POST searches or counts; other methods read these paths as cron ids. Both are
    // asked as listCrons, so a handler's list scope (or refusal) covers them and no policy written for the list opens them.
    if (method === "POST" && pathname === SEARCH_CRONS) return { operationId: "listCrons", resource: "runs", action: "search", run: (context, scope, owner) => search(context, scope, owner) };
    if (method === "POST" && pathname === COUNT_CRONS) return { operationId: "listCrons", resource: "runs", action: "search", run: (context, scope, owner) => count(context, scope, owner) };
    const thread = THREAD_CRONS.exec(pathname);
    if (thread !== null) {
      // Each firing starts a run on the thread, which is asked as threads:create_run (createThreadRun).
      return method === "POST"
        ? { operationId: "createThreadCron", resource: "threads", action: "create_run", run: (context, scope, owner) => create(context, segment(thread[1]!, "thread id"), owner, scope) }
        : undefined;
    }
    const runMatch = RUN_CRON.exec(pathname);
    if (runMatch !== null) {
      return method === "POST"
        ? { operationId: "runCron", resource: "runs", action: "update", unknown: () => cronNotFound(segment(runMatch[1]!, "cron id"), "cron_not_found"),
          cronId: segment(runMatch[1]!, "cron id"), run: context => runNow(context, segment(runMatch[1]!, "cron id")) }
        : undefined;
    }
    const id = segment(ONE_CRON.exec(pathname)?.[1] ?? "", "cron id");
    if (method === "GET") return { operationId: "getCron", resource: "runs", action: "read", unknown: () => cronNotFound(id), cronId: id, run: (context) => read(context, id) };
    if (method === "PATCH") {
      return { operationId: "updateCron", resource: "runs", action: "update", unknown: () => cronNotFound(id, "cron_not_found"), cronId: id, run: (context) => update(context, id) };
    }
    if (method === "DELETE") return { operationId: "deleteCron", resource: "runs", action: "delete", unknown: () => cronNotFound(id), cronId: id, run: (context, scope) => remove(context, id, scope) };
    return undefined;
  };

  const create = async (context: ServeMountContext, threadId: string | null, owner?: CronOwnerDecision, scope?: Readonly<Record<string, string>>): Promise<void> => {
    const principal = principalOf(context);
    if (principal === undefined) {
      context.req.resume();
      context.sendError(403, "forbidden", "This request has no authenticated principal.", context.cors);
      return;
    }
    const dispatch = principal.kind === "dispatch" ? principal : undefined;
    const buffered = Object.hasOwn(context, "body") ? context.body : undefined;
    if (buffered && buffered.length > MAX_BODY_BYTES) throw new StudioProtocolError("body_too_large", "Cron request is too large.", 413);
    const body = buffered === undefined ? await readJson(context.req) : parsed(buffered.toString("utf8")) as unknown as JsonValue;
    const parsedCron = parseStudioCronCreate(body);
    // Each firing posts this body to Studio with no scope, so a scoped caller may only name a preset stamped into its own
    // scope. Another scope's preset answers as a missing id does, before any entry or thread check.
    const presetId = parsedCron.run.preset?.id;
    // The implicit assistant (the entry's own id, no version) is not a preset; the entry the schedule will run is resolved as createRow does.
    const thread = threadId === null ? undefined : await threadOf(threadId);
    const wouldRun = thread?.entryId ?? parsedCron.run.entry ?? defaultEntryOf(options.project())?.id;
    const implicit = presetId !== undefined && presetId === wouldRun && parsedCron.run.preset?.version === undefined;
    if (scope !== undefined && presetId !== undefined && !implicit && !options.devStore.presets.covered(presetId, scope)) {
      throw new StudioProtocolError("preset_not_found", `No preset has the id ${JSON.stringify(presetId)}`, 404, { presetId });
    }
    // Do not delegate implicit thread creation or asynchronous cleanup. SQLite TEXT must round-trip the owner exactly.
    if (dispatch && (!Object.hasOwn(options, "dispatchTenant") || !options.dispatchTenant || parsedCron.newThread || Buffer.from(dispatch.id).toString() !== dispatch.id)) {
      context.sendError(403, "dispatch_credential_scope", "Cannot delegate this schedule.", context.cors); return;
    }
    let threadStamp: Readonly<Record<string, string>> | undefined;
    if (parsedCron.newThread) {
      if (threadId !== null) throw new StudioCronError("invalid_cron", "newThread cannot be combined with an existing thread.");
      // Creating the cron delegates thread actions to future firings; authorize them before storing it.
      for (const action of ["create", "create_run", ...(parsedCron.onRunCompleted === "delete" ? ["delete"] as const : [])] as const) {
        const decision = await decideServeRequest(options.auth ?? SERVE_ALLOW_ALL, {
          resource: "threads", action, operationId: "createCron", method: context.method, pathname: context.pathname,
          principal
        });
        if (!decision.allow) {
          context.sendError(decision.status, decision.status === 404 ? "not_found" : "forbidden", decision.reason, context.cors);
          return;
        }
        if (action === "create") {
          // Each firing creates a fresh thread, so the creator's scope must be stamped on it: the same rule as every stamping create.
          const stamp = serveCronStampOf(decision);
          if (!serveStampSatisfiesFilter(decision)) {
            context.sendError(403, "forbidden", SERVE_UNSTAMPED_SCOPE_REASON, context.cors);
            return;
          }
          if (stamp === null) {
            context.sendError(403, "forbidden", "The authorization metadata is invalid; nothing was created.", context.cors);
            return;
          }
          threadStamp = stamp;
        }
      }
    }
    // Naming a preset needs the caller's read on it. An unreadable preset answers exactly as an unknown one, and nothing is stored.
    const named = parsedCron.run.preset, pinned = withPresetIncarnation(parsedCron, named && !implicit ? options.devStore.presets.get(named.id)?.incarnation : undefined);
    if (named && !implicit && Object.hasOwn(options, "auth") && options.auth !== undefined &&
        (options.devStore.presets.get(named.id) === undefined || !await servePresetReadable(options.auth, principal, named.id))) {
      throw presetNotFound(named.id);
    }
    const stamp = owner !== undefined && Object.hasOwn(owner, "stamp") ? owner.stamp : undefined;
    let answer;
    if (postgres === undefined) {
      answer = options.devStore.writeKeys.atomic(context.req.headers, serveScoped(context.req), context.method, context.pathname, body, 201,
        () => ({ ...studioCronView(createRow(threadId, pinned, dispatch, stamp, threadStamp, scope)) }));
    } else {
      // The cron and its Idempotency-Key commit in one Postgres transaction: the managed owner's revision gate, else a plain one.
      try {
        answer = await postgres.keyed({ headers: context.req.headers, serveScoped: serveScoped(context.req), method: context.method, path: context.pathname, body }, 201,
          async (tx) => ({ ...studioCronView(await tx.create(createInput(threadId, pinned, dispatch, stamp, threadStamp, scope, thread))) }));
      } catch (error) {
        // The thread was deleted while this request was read: the cron's reference to it was refused.
        if (threadId !== null && await threadOf(threadId) === undefined) throw threadNotFound(threadId);
        throw error;
      }
    }
    context.sendJson(answer.status, answer.body, false, { ...context.cors, location: `${CRONS_PATH}/${encodeURIComponent(answer.body.id)}`,
      ...(answer.replayed ? { "idempotent-replayed": "true" } : {}) });
  };

  /** What a cron create stores, checked: the entry it runs, the request each firing sends and the owner stamps. Writes nothing. `thread` is the thread the cron is on, as read. */
  const createInput = (threadId: string | null, parsedCron: ReturnType<typeof parseStudioCronCreate>, dispatch: { readonly id: string } | undefined, stamp: Readonly<Record<string, string>> | undefined,
    threadStamp: Readonly<Record<string, string>> | undefined, scope: Readonly<Record<string, string>> | undefined, thread: { readonly id: string; readonly entryId: string | null } | undefined): StudioCronCreateInput => {
    // A webhook nothing here could deliver is refused before the cron exists, as a run's is.
    if (parseStudioRunWebhook(parsedCron.runBody) !== undefined && !options.runEvents) {
      throw new StudioProtocolError("webhook_unavailable", SERVE_CRON_WEBHOOK_UNAVAILABLE, 400);
    }
    if (threadId !== null && thread === undefined) throw threadNotFound(threadId);
    const project = options.project();
    const requested = parsedCron.run.entry;
    let entryId: string;
    if (thread !== undefined && thread.entryId !== null) {
      if (requested !== undefined && requested !== thread.entryId) {
        throw new StudioProtocolError("invalid_request", `Thread ${thread.id} runs entry ${thread.entryId}, not ${requested}`, 400, { threadId: thread.id, entryId: thread.entryId });
      }
      entryId = thread.entryId;
    } else {
      const fallback = requested ?? defaultEntryOf(project)?.id;
      if (fallback === undefined) throw new StudioProtocolError("invalid_request", "Name the entry to run: this project has no default runnable entry", 400);
      entryId = fallback;
    }
    const entry = project.entries.find((entry) => entry.id === entryId);
    if (entry === undefined) {
      throw new StudioProtocolError("entry_not_found", `No entry has the id ${JSON.stringify(entryId)}`, 404, { entryId });
    }
    // Keep the resolved entry for stateless crons and unbound threads: a later binding must not change the
    // framework whose admission default was chosen here. Studio refuses a firing if that binding disagrees.
    // Persist bridge admission explicitly: unattended firings reject busy threads unless the caller opts in to queueing.
    const runRequest: JsonObject = {
      ...(entry.kind === "bridge" ? { multitaskStrategy: "reject" } : {}),
      ...parsedCron.runBody, ...(thread === undefined || thread.entryId === null ? { entry: entryId } : {})
    };
    // Server-added defaults and entry pinning also count toward Studio's limit. Cron-only controls are not dispatched.
    if (Buffer.byteLength(JSON.stringify(runRequest), "utf8") > MAX_BODY_BYTES) {
      throw new StudioProtocolError("body_too_large", `request body is larger than ${MAX_BODY_BYTES} bytes`, 413);
    }
    const request: JsonObject = {
      ...runRequest,
      ...(parsedCron.newThread ? { newThread: true } : {}),
      ...(parsedCron.onRunCompleted === undefined ? {} : { onRunCompleted: parsedCron.onRunCompleted }),
      ...(parsedCron.endTime === undefined ? {} : { endTime: parsedCron.endTime }),
      ...(parsedCron.config === undefined ? {} : { config: parsedCron.config }),
      ...(parsedCron.context === undefined ? {} : { context: parsedCron.context })
    };
    return { threadId, entryId, schedule: parsedCron.schedule, request, ...(parsedCron.paused === true ? { paused: true } : {}), createdBy: dispatch?.id ?? createdBy,
      ...(dispatch ? { dispatchTenant: options.dispatchTenant! } : {}), ...(stamp === undefined ? {} : { owner: stamp }), ...(threadStamp === undefined ? {} : { threadStamp }), ...(scope === undefined ? {} : { scope }) };
  };

  /** The SQLite file's create: one synchronous write, made inside the key's transaction. */
  const createRow = (threadId: string | null, parsedCron: ReturnType<typeof parseStudioCronCreate>, dispatch: { readonly id: string } | undefined, stamp?: Readonly<Record<string, string>>, threadStamp?: Readonly<Record<string, string>>, scope?: Readonly<Record<string, string>>): StudioCronRow => {
    const thread = threadId === null ? undefined : options.devStore.threads.get(threadId);
    const input = createInput(threadId, parsedCron, dispatch, stamp, threadStamp, scope, thread);
    try {
      return (store as StudioCronStore).create(input);
    } catch (error) {
      // The thread was deleted while this request was read.
      if (threadId !== null && options.devStore.threads.get(threadId) === undefined) throw threadNotFound(threadId);
      throw error;
    }
  };

  const inScope = async (row: StudioCronRow, scope: Readonly<Record<string, string>>): Promise<boolean> => {
      if (row.threadId === null || !Object.hasOwn(options, "devStore")) return false;
      const thread = await threadOf(row.threadId);
      if (thread === undefined || !Object.hasOwn(thread, "metadata")) return false;
      const metadata = thread.metadata;
      if (metadata === null || typeof metadata !== "object" || Array.isArray(metadata)) return false;
      const stamped = Object.hasOwn(metadata, "omega:stamped") ? metadata["omega:stamped"] : undefined;
      // Match listThreads: every scope key must be server-stamped and have the exact value.
      return Array.isArray(stamped) && stamped.every(key => typeof key === "string") &&
        Object.entries(scope).every(([key, value]) => stamped.includes(key) && Object.hasOwn(metadata, key) && metadata[key] === value);
  };
  /** The crons filter of a decision, read as an own field. */
  const filterOf = (owner: CronOwnerDecision | undefined) => owner !== undefined && Object.hasOwn(owner, "scope") ? owner.scope : undefined;
  /** The crons filter: every key and value is in the cron's own owner stamp (legacy and unstamped crons match none). */
  const ownedBy = (row: StudioCronRow, filter: Readonly<Record<string, string>>): boolean => {
    const stamp = row.owner;
    return stamp !== null && Object.entries(filter).every(([key, value]) => Object.hasOwn(stamp, key) && stamp[key] === value);
  };
  const sameTenant = (row: StudioCronRow) => Object.hasOwn(row, "dispatchTenant") && Object.hasOwn(options, "dispatchTenant") && !!options.dispatchTenant && row.dispatchTenant === options.dispatchTenant;
  /** Every cron the caller may list: an auth scope narrows to stamped threads; a dispatch caller sees only its tenant's crons it created unless a scope widens it. */
  const visible = async (scope?: Readonly<Record<string, string>>, principal?: ReturnType<typeof principalOf>, owner?: CronOwnerDecision): Promise<StudioCronRow[]> => {
    const filter = filterOf(owner);
    const all = await store.list();
    const owned = filter === undefined ? all : all.filter(row => ownedBy(row, filter));
    const rows = owned;
    let scoped = rows;
    if (scope !== undefined) {
      const inside = await Promise.all(rows.map(row => inScope(row, scope)));
      scoped = rows.filter((_row, index) => inside[index]);
    }
    return principal?.kind === "dispatch" ? scoped.filter(row => sameTenant(row) && (scope !== undefined || row.createdBy === principal.id)) : scoped;
  };
  // A dispatch caller sees metadata only, never a cron's request or inputs.
  const dispatchView = (row: StudioCronRow) => ({ id: row.id, schedule: row.schedule, nextRunAt: row.paused ? null : row.nextRunAt, lastRunAt: row.lastRunAt, status: row.paused ? "paused" : "active" });
  const list = async (context: ServeMountContext, scope?: Readonly<Record<string, string>>, owner?: CronOwnerDecision): Promise<void> => {
    context.req.resume();
    const principal = principalOf(context);
    if (principal?.kind === "dispatch") {
      context.sendJson(200, { crons: (await visible(scope, principal, owner)).map(dispatchView), limit: STUDIO_CRON_LIMIT }, false, context.cors); return;
    }
    const page: StudioCronList = { crons: (await visible(scope, undefined, owner)).map(studioCronView), limit: STUDIO_CRON_LIMIT };
    context.sendJson(200, page, false, context.cors);
  };

  const metadataMatches = (row: { request: JsonObject }, wanted: JsonObject | undefined): boolean => {
    if (wanted === undefined) return true;
    const saved = Object.hasOwn(row.request, "metadata") ? row.request.metadata : undefined;
    const have = saved !== null && typeof saved === "object" && !Array.isArray(saved) ? saved : undefined;
    return Object.keys(wanted).every(key => have !== undefined && Object.hasOwn(have, key) && JSON.stringify(have[key]) === JSON.stringify(wanted[key]));
  };
  // Scope, then filter, then sort and page: totals and counts never include a cron the caller could not list.
  const assistantMatches = (row: StudioCronRow, wanted: string | undefined): boolean => {
    if (wanted === undefined || row.entryId === wanted) return true;
    const preset = Object.hasOwn(row.request, "preset") ? row.request.preset : undefined;
    return own(preset, "id") === wanted;
  };
  const matching = async (scope: Readonly<Record<string, string>> | undefined, filter: { assistantId?: string; entry?: string; threadId?: string; paused?: boolean; metadata?: JsonObject }, principal?: ReturnType<typeof principalOf>, owner?: CronOwnerDecision) =>
    (await visible(scope, principal, owner)).filter(row => assistantMatches(row, filter.assistantId) && (filter.entry === undefined || row.entryId === filter.entry) &&
      (filter.threadId === undefined || row.threadId === filter.threadId) && (filter.paused === undefined || row.paused === filter.paused) && metadataMatches(row, filter.metadata));

  const search = async (context: ServeMountContext, scope?: Readonly<Record<string, string>>, owner?: CronOwnerDecision): Promise<void> => {
    const query = parseStudioCronSearch(await readJson(context.req, "search"), "search");
    const principal = principalOf(context);
    const rows = await matching(scope, query, principal, owner);
    const sign = query.sortOrder === "asc" ? 1 : -1;
    // Sort by the value the view shows: a paused cron shows no next run.
    const key = (row: StudioCronRow) => query.sortBy === "createdAt" ? row.createdAt : row.paused ? null : row.nextRunAt;
    rows.sort((a, b) => {
      const [x, y] = [key(a), key(b)];
      // A paused cron has no next run: last in either order. Equal keys keep creation order, then id.
      if (x === null || y === null) return x === y ? 0 : x === null ? 1 : -1;
      return sign * (x < y ? -1 : x > y ? 1 : a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
    });
    const shown = rows.slice(query.offset, query.offset + query.limit);
    const select = query.select;
    if (principal?.kind === "dispatch") {
      const views = shown.map(dispatchView) as Array<Record<string, unknown>>;
      const unreadable = select?.find(field => !["id", "schedule", "nextRunAt", "lastRunAt"].includes(field));
      if (select !== undefined && unreadable !== undefined) {
        context.sendError(403, "forbidden", `select names ${unreadable}, a field a dispatch credential cannot read.`, context.cors); return;
      }
      context.sendJson(200, { crons: select === undefined ? views : views.map(view => pick(view, select)), total: rows.length }, false, context.cors); return;
    }
    // metadata and updatedAt are in a view only when a select names them; the view does not carry the run input.
    const shownView = (row: StudioCronRow): Record<string, unknown> => select === undefined ? { ...studioCronView(row) }
      : pick({ ...studioCronView(row), metadata: Object.hasOwn(row.request, "metadata") && own(row.request, "metadata") !== null && typeof row.request.metadata === "object" && !Array.isArray(row.request.metadata) ? row.request.metadata : {}, updatedAt: row.updatedAt }, select);
    const page = { crons: shown.map(shownView) as unknown as StudioCronSearchPage["crons"], total: rows.length } satisfies StudioCronSearchPage;
    context.sendJson(200, page, false, context.cors);
  };

  const count = async (context: ServeMountContext, scope?: Readonly<Record<string, string>>, owner?: CronOwnerDecision): Promise<void> => {
    const result: StudioCronCount = { count: (await matching(scope, parseStudioCronSearch(await readJson(context.req, "search"), "count"), principalOf(context), owner)).length };
    context.sendJson(200, result, false, context.cors);
  };

  const read = async (context: ServeMountContext, id: string): Promise<void> => {
    context.req.resume();
    const row = await store.get(id);
    if (row === undefined) throw cronNotFound(id);
    context.sendJson(200, studioCronView(row), false, context.cors);
  };

  // A cron delegates future runs to the deployment. Mutating that request or starting it now must ask the same
  // resource/actions as create; retain the current operation and path so each decision resolves its existing thread.
  const authorizeStart = async (context: ServeMountContext, row: StudioCronRow, operationId: "updateCron" | "runCron", deletes?: boolean): Promise<boolean> => {
    // Read as an own field: a principal Object.prototype holds never authorizes anything.
    const principal = principalOf(context);
    if (principal === undefined) {
      context.sendError(403, "forbidden", "This request has no authenticated principal.", context.cors);
      return false;
    }
    const actions: Array<readonly [ServeResource, ServeAction]> = row.threadId === null ? [["runs", "create"]] : [["threads", "create_run"]];
    if (own(row.request, "newThread") === true) {
      actions.push(["threads", "create"], ["threads", "create_run"]);
      // An update asks for deletion by the value it sets; a start, or an update that leaves the value, by the saved one.
      if (deletes ?? own(row.request, "onRunCompleted") === "delete") actions.push(["threads", "delete"]);
    }
    for (const [resource, action] of actions) {
      const decision = await decideServeRequest(options.auth ?? SERVE_ALLOW_ALL, {
        resource, action, operationId, method: context.method, pathname: context.pathname, principal
      });
      // A 404 hides the cron: answer exactly as for an unknown cron, never with the policy's own text.
      if (!decision.allow && decision.status === 404) throw cronNotFound(row.id, "cron_not_found");
      if (!decision.allow) {
        context.sendError(decision.status, "forbidden", decision.reason, context.cors);
        return false;
      }
    }
    return true;
  };

  const update = async (context: ServeMountContext, id: string): Promise<void> => {
    // Existence first, so an unknown id answers 404 whatever the body is, exactly as a cron outside the caller's scope does.
    const existing = await store.get(id);
    if (existing === undefined) throw cronNotFound(id, "cron_not_found");
    const patch = parseStudioCronUpdate(await readJson(context.req, "update"));
    if (STUDIO_CRON_REQUEST_FIELDS.some((field) => Object.hasOwn(patch, field))) {
      if (!await authorizeStart(context, existing, "updateCron", Object.hasOwn(patch, "onRunCompleted") ? patch.onRunCompleted === "delete" : undefined)) return;
      // The store validates the merged run with create's parser before its atomic write. Webhook availability is
      // deployment-specific; an update obeys the current deployment's create rules for the webhook it leaves in place or sets.
      const effective = Object.hasOwn(patch, "webhook") ? { ...existing.request, webhook: patch.webhook ?? null } : existing.request;
      if (parseStudioRunWebhook(effective) !== undefined && !options.runEvents) {
        throw new StudioCronError("invalid_cron", SERVE_CRON_WEBHOOK_UNAVAILABLE);
      }
    }
    const row = await store.update(id, patch);
    if (row === undefined) throw cronNotFound(id, "cron_not_found");
    // The creator's scope is immutable after create: an update never reads or rewrites it, so no PATCH can re-stamp a schedule.
    context.sendJson(200, studioCronView(row), false, context.cors);
  };

  /** Whether the caller may read a preset. No handlers: yes. Handlers and no principal: no (fail closed). */
  const canReadPreset = async (context: ServeMountContext, presetId: string): Promise<boolean> => {
    if (options.auth === undefined) return true;
    const principal = principalOf(context);
    return principal !== undefined && await servePresetReadable(options.auth, principal, presetId);
  };
  /** The preset a started run of this cron used: the one it names, else the entry's default; null when it runs the entry as written. */
  const presetUsedBy = (row: StudioCronRow, view: Record<string, unknown> | undefined): string | null => {
    const request: Readonly<Record<string, unknown>> = row.request;
    const ref = Object.hasOwn(request, "preset") ? request.preset : undefined;
    const fromView = own(own(view, "preset"), "id");
    if (typeof fromView === "string") return fromView;
    if (ref === undefined) return options.devStore.presets.defaultOf(row.entryId);
    const id = own(ref, "id");
    if (typeof id !== "string" || (id === row.entryId && own(ref, "version") === undefined)) return null;
    return id;
  };

  const runNow = async (context: ServeMountContext, id: string): Promise<void> => {
    // Existence first, as in update: an unknown id answers 404 whatever the body or the idempotency key is.
    const known = await store.get(id);
    if (known === undefined) throw cronNotFound(id, "cron_not_found");
    // A schedule naming a preset its caller cannot read answers as an unknown schedule, before the body or key is looked at.
    // The unknown-id answer comes first, then the read check, so the timing of the two differs; the status and body do not.
    const namedRef = own((await store.get(id))?.request, "preset"), namedId = own(namedRef, "id");
    // The implicit assistant (the entry's own id, no version) is not a preset, so it needs no read on one.
    const implicitRef = namedId === (await store.get(id))?.entryId && own(namedRef, "version") === undefined;
    if (typeof namedId === "string" && !implicitRef && !await canReadPreset(context, namedId)) throw cronNotFound(id, "cron_not_found");
    const body = await readJson(context.req, "run");
    if (body === null || typeof body !== "object" || Array.isArray(body) || Object.keys(body).length !== 0) {
      throw new StudioCronError("invalid_cron", "cron run takes an empty body or an empty JSON object.");
    }
    const idempotencyKey = manualCronKey(context.req, id);
    const row = await store.get(id);
    if (row === undefined) throw cronNotFound(id, "cron_not_found");
    if (!await authorizeStart(context, row, "runCron")) return;
    // Thread cleanup on completion is tied to scheduled firing records, which a manual run never writes; refuse rather
    // than leave a fresh thread the cron promised to delete.
    const request: Readonly<Record<string, unknown>> = row.request;
    if (row.threadId === null && Object.hasOwn(request, "newThread") && request.newThread === true
      && Object.hasOwn(request, "onRunCompleted") && request.onRunCompleted === "delete") {
      context.sendError(409, "cron_run_unavailable",
        "Run now is not available for a cron that deletes each run's thread when the run completes.", context.cors);
      return;
    }
    // No claim/settle/cleanup record: a manual run never moves the schedule or changes firing history.
    const result = await startCronRun(options.upstream, row, firingKey(row, idempotencyKey), undefined, options, options.devStore.presets,
      presetId => canReadPreset(context, presetId), { runNow: true });
    if (!result.started) {
      // Run-start refusals can mention supplied input or metadata. Keep status/code, never those values.
      context.sendError(result.status >= 400 ? result.status : 502, cronRefusalCode(result.status, result.body), "The cron run could not be started.", context.cors);
      return;
    }
    // The run view carries the preset it used (metadata, model source, context): the entry's default included. A caller
    // who cannot read that preset gets only the run's id and status; a reader gets the whole view.
    const used = presetUsedBy(row, result.body);
    const view = result.body;
    const shown = view !== undefined && used !== null && !await canReadPreset(context, used)
      ? Object.fromEntries(["id", "status", "threadId", "createdAt"].filter(key => typeof own(view, key) === "string").map(key => [key, view[key]])) : view;
    context.sendJson(202, shown, false, context.cors);
  };

  const remove = async (context: ServeMountContext, id: string, scope?: Readonly<Record<string, string>>): Promise<void> => {
    // The contract declares no DELETE body: never wait on one (a keyed delete's fingerprint is its method and path).
    context.req.resume();
    const principal = principalOf(context);
    let refused = false;
    if (principal?.kind === "dispatch") {
      const row = await store.get(id);
      // Another creator's or tenant's schedule is refused now. A missing one is refused too, unless this credential's own
      // tenant- and subject-scoped key replays the answer its earlier keyed delete stored.
      if (row && (!sameTenant(row) || (scope ? !await inScope(row, scope) : row.createdBy !== principal.id))) {
        context.sendError(403, "dispatch_credential_scope", "This credential cannot delete that schedule.", context.cors); return;
      }
      refused = row === undefined;
    }
    let answer;
    try {
      if (postgres === undefined) {
        answer = options.devStore.writeKeys.atomic(context.req.headers, serveScoped(context.req), context.method, context.pathname, {}, 200, () => {
          if (refused) throw new DispatchDeleteRefused();
          if (!(store as StudioCronStore).delete(id)) throw cronNotFound(id);
          return { id, deleted: true };
        });
      } else {
        // The delete and its Idempotency-Key commit in one Postgres transaction: the managed owner's revision gate, else a plain one.
        answer = await postgres.keyed({ headers: context.req.headers, serveScoped: serveScoped(context.req), method: context.method, path: context.pathname, body: {} }, 200, async (tx) => {
          if (refused) throw new DispatchDeleteRefused();
          if (!await tx.delete(id)) throw cronNotFound(id);
          return { id, deleted: true };
        });
      }
    } catch (error) {
      // Raised inside the key's transaction, so a refused delete reserves nothing.
      if (!(error instanceof DispatchDeleteRefused)) throw error;
      context.sendError(403, "dispatch_credential_scope", "This credential cannot delete that schedule.", context.cors); return;
    }
    context.sendJson(answer.status, answer.body, false, { ...context.cors, ...(answer.replayed ? { "idempotent-replayed": "true" } : {}) });
  };

  /**
   * The `crons` decision, asked IN ADDITION to the runs/threads one, and only when a `crons` or `crons:<action>` handler exists
   * (a `*` handler already answered once). It can only narrow: a refusal refuses, a create allow may stamp an owner, any other
   * allow may filter. Returns null once it has answered the request itself.
   */
  const cronsDecision = async (context: ServeMountContext, operation: CronOperation, principal: NonNullable<ReturnType<typeof principalOf>>, request: ServeAuthRequest): Promise<CronOwnerDecision | undefined | null> => {
    const action = CRON_ACTIONS[operation.operationId]!;
    const handlers = options.auth ?? SERVE_ALLOW_ALL;
    if (handlers[`crons:${action}`] === undefined && handlers.crons === undefined) return undefined;
    const decision = await decideServeRequest(handlers, { ...request, resource: "crons", action });
    if (!decision.allow) {
      context.req.resume();
      if (decision.status === 404 && operation.unknown !== undefined) throw operation.unknown();
      context.sendError(decision.status, decision.status === 404 ? "not_found" : "forbidden", decision.reason, context.cors);
      return null;
    }
    if (action === "create") {
      const stamp = serveCronStampOf(decision);
      if (stamp === null) {
        context.req.resume();
        context.sendError(403, "forbidden", "The authorization metadata is invalid; nothing was created.", context.cors);
        return null;
      }
      return { stamp };
    }
    const scope = serveCronScopeOf(decision);
    if (scope === null) {
      context.req.resume();
      context.sendError(403, "forbidden", "The authorization scope is invalid; nothing was listed or changed.", context.cors);
      return null;
    }
    return { scope };
  };

  return {
    name: "crons",
    matches: ({ pathname }) => isServeCronPath(pathname),
    access: () => "token",
    handle: async (context) => {
      try {
        const operation = operationOf(context.method, context.pathname);
        if (operation === undefined) {
          context.req.resume();
          context.sendError(405, "method_not_allowed", "method not allowed", context.cors);
          return;
        }
        const principal = principalOf(context);
        if (principal === undefined) {
          context.req.resume();
          context.sendError(403, "forbidden", "This request has no authenticated principal.", context.cors);
          return;
        }
        const request = { resource: operation.resource, action: operation.action, operationId: operation.operationId,
          method: context.method, pathname: context.pathname, principal };
        const decision = principal.kind === "dispatch" && (operation.operationId === "createCron" || operation.operationId === "createThreadCron")
          ? await decideCreator(options, request) : await decideServeRequest(options.auth ?? SERVE_ALLOW_ALL, request);
        if (!decision.allow) {
          context.req.resume();
          // On one cron's routes a 404 must not tell a hidden cron from an unknown one: same code, same sentence.
          if (decision.status === 404 && operation.unknown !== undefined) throw operation.unknown();
          const code = decision === NO_CREATOR_POLICY ? "dispatch_credential_scope" : decision.status === 404 ? "not_found" : "forbidden";
          context.sendError(decision.status, code, decision.reason, context.cors);
          return;
        }
        const scope = serveThreadScopeOf(principal.kind === "dispatch" && operation.operationId === "deleteCron" ? "listCrons" : operation.operationId, decision);
        if (scope === null) {
          context.req.resume();
          context.sendError(403, "forbidden", "The list's authorization scope is invalid; nothing was listed.", context.cors);
          return;
        }
        // Dispatch credentials are exempt on purpose: they name only create, list and delete, and delete applies its own
        // tenant and creator check with this scope; get, update and run never reach this handler with one.
        // A scope on one cron's routes is never dropped: a cron outside it, or one whose owner cannot be proved (stateless,
        // no thread), answers as an unknown id. This runs before any body read, mutation, run start or key reservation.
        if (scope !== undefined && principal.kind !== "dispatch" && operation.cronId !== undefined && operation.unknown !== undefined) {
          const row = await store.get(operation.cronId);
          if (row !== undefined && !await inScope(row, scope)) {
            context.req.resume();
            throw operation.unknown();
          }
        }
        // The crons resource, asked in addition: an out-of-scope or unstamped (legacy) cron answers as an unknown id at this
        // same dispatch point, so one check covers the thread scope above and the owner filter, in the same order, with the
        // same 404, before any body read, mutation, run start or key reservation.
        // A run store URL whose run store has no cron store (opened without one) cannot hold crons: refused in one value-free sentence.
        if (unavailable) {
          context.req.resume();
          context.sendError(501, "not_supported", SERVE_CRONS_RUN_STORE_URL_REFUSAL, context.cors);
          return;
        }
        const owner = await cronsDecision(context, operation, principal, request);
        if (owner === null) return;
        const filter = filterOf(owner);
        if (filter !== undefined && operation.cronId !== undefined && operation.unknown !== undefined) {
          const row = await store.get(operation.cronId);
          if (row !== undefined && !ownedBy(row, filter)) {
            context.req.resume();
            throw operation.unknown();
          }
        }
        // The front scoped this keyed write's key by the principal alone (this mount decides, not the front), so what both decisions gave
        // joins the key here: the thread-level filter and stamp, and the crons owner decision (a create's stamp, or the filter of any
        // other write), each as a part of its own. This is still before any body read, mutation, run start or key reservation
        // (operation.run does those). With no scope, no stamp and no owner decision the key is unchanged.
        if (serveScoped(context.req) && principal.kind !== "token" && principal.kind !== "service") {
          const original = originalIdempotencyKeys.get(context.req)!;
          context.req.headers["idempotency-key"] = principalIdempotencyKey(principal.id, original, principal.kind === "dispatch" ? options.dispatchTenant : undefined,
            { filter: scope, stamp: serveCronStampOf(decision) ?? undefined,
              ownerStamp: owner !== undefined && Object.hasOwn(owner, "stamp") ? owner.stamp ?? undefined : undefined, ownerFilter: filter });
        }
        await operation.run(context, scope, owner);
      } catch (error) {
        context.req.resume();
        if (context.res.headersSent || context.res.destroyed) return;
        if (error instanceof StudioCronError || error instanceof StudioProtocolError) context.sendJson(error.status, error.toJSON(), false, context.cors);
        else context.sendError(500, "server_error", "The cron request failed on this server.", context.cors);
      }
    }
  };
}

function cronNotFound(id: string, code: "not_found" | "cron_not_found" = "not_found"): StudioCronError {
  return new StudioCronError(code, studioCronNotFoundSentence(id), 404, { cronId: id });
}

/** The answer for a preset that does not exist, and for one the caller may not read. */
function presetNotFound(presetId: string): StudioProtocolError {
  return new StudioProtocolError("preset_not_found", `No preset has the id ${JSON.stringify(presetId)}`, 404, { presetId });
}

function threadNotFound(threadId: string): StudioProtocolError {
  return new StudioProtocolError("thread_not_found", `No thread has the id ${JSON.stringify(threadId)}`, 404, { threadId });
}

function segment(raw: string, label: string): string {
  let value: string;
  try { value = decodeURIComponent(raw); } catch { throw new StudioProtocolError("invalid_request", `${label} is not a valid path segment`, 400); }
  if (value === "") throw new StudioProtocolError("invalid_request", `${label} is not a valid path segment`, 400);
  return value;
}

/** A dispatch delete of a schedule that no longer exists, when no earlier keyed answer replays. */
class DispatchDeleteRefused extends Error {}

/** Serve's front scoped this request's caller key for its authenticated user (the key Studio admits under the reserved prefix). */
function serveScoped(req: IncomingMessage): boolean {
  return originalIdempotencyKeys.get(req)?.startsWith("p.v1.") === false;
}

async function readJson(req: IncomingMessage, mode: "create" | "update" | "run" | "delete" | "search" = "create"): Promise<JsonValue> {
  const chunks: Buffer[] = [];
  let size = 0;
  // Keep the socket open when a size refusal stops reading; the mount drains the remainder before replying.
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    size += buffer.length;
    if (size > MAX_BODY_BYTES) {
      if (mode === "update" || mode === "run") throw new StudioCronError("invalid_cron", `cron request body must not exceed ${MAX_BODY_BYTES} bytes.`);
      throw new StudioProtocolError("body_too_large", `request body is larger than ${MAX_BODY_BYTES} bytes`, 413);
    }
    chunks.push(buffer);
  }
  if ((mode === "run" || mode === "delete" || mode === "search") && size === 0) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch {
    if (mode === "search") throw new StudioProtocolError("invalid_request", "cron search must be a JSON object.", 400, { field: "body" });
    throw new StudioCronError("invalid_cron", "cron request must be a JSON object.");
  }
}

function parsed(text: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
  } catch { return undefined; }
}

/**
 * The parsed create with the incarnation of the preset its run names, read when the schedule is created (before the read check),
 * written into the stored run request's preset reference. Each firing sends it, so a preset deleted and created again under the
 * same id is another preset: Studio answers 409 preset_replaced and the firing is skipped. A reference that gives its own
 * incarnation keeps it (Studio checks it); with no incarnation (an unknown id, the implicit assistant, `preset: null`, no preset)
 * the request is stored as given.
 */
function withPresetIncarnation(parsedCron: ReturnType<typeof parseStudioCronCreate>, incarnation: string | undefined): ReturnType<typeof parseStudioCronCreate> {
  const ref = Object.hasOwn(parsedCron.runBody, "preset") ? parsedCron.runBody.preset : undefined;
  if (incarnation === undefined || ref === null || typeof ref !== "object" || Array.isArray(ref) || Object.hasOwn(ref, "incarnation")) return parsedCron;
  const preset = parsedCron.run.preset;
  return {
    ...parsedCron, runBody: { ...parsedCron.runBody, preset: { ...ref, incarnation } },
    run: { ...parsedCron.run, ...(preset ? { preset: { ...preset, incarnation } } : {}) }
  };
}

/**
 * Tells `onSkipped` of each cron whose times the loop skips. The options of the loop are part of the API of @omega/studio, so
 * the skip is seen where the loop writes it, in the store; the row read after it names the latest time missed and the next one.
 */
function tellSkipped(records: StudioCronStoreLike, onSkipped: (message: string) => void): void {
  const skipMissed = records.skipMissed.bind(records);
  const say = (before: StudioCronRow, after: StudioCronRow | undefined): void => {
    if (after !== undefined) onSkipped(cronSkippedLine(before, after));
  };
  Object.assign(records, {
    skipMissed(...args: Parameters<typeof skipMissed>): boolean | Promise<boolean> {
      const [row] = args;
      const skipped = skipMissed(...args);
      // Whatever goes wrong with the line, the skip is written and the loop goes on.
      if (typeof skipped === "boolean") {
        try { if (skipped) say(row, records.get(row.id) as StudioCronRow | undefined); } catch { /* no line */ }
        return skipped;
      }
      return skipped.then(async (done) => {
        try { if (done) say(row, await records.get(row.id)); } catch { /* no line */ }
        return done;
      });
    }
  });
}

/** Which cron did not run, when, and when it runs next. */
function cronSkippedLine(before: StudioCronRow, after: StudioCronRow): string {
  const first = before.nextRunAt, latest = after.lastSkippedAt ?? first;
  return `cron ${before.id} (${before.entryId ?? "default entry"}) did not run ${first === latest ? `at ${first}` : `from ${first} to ${latest}`}: ` +
    `the server was stopped or busy for more than a minute. ${after.nextRunAt === null ? "It has no next run." : `Next run: ${after.nextRunAt}.`} ` +
    `To run it now: POST ${CRONS_PATH}/${before.id}/run`;
}
