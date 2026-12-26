// The Studio mount: everything no other mount answers goes to the Studio protocol server on its private
// loopback port, carrying that server's own token in place of the bearer token. Open without a token: the
// OpenAPI document and /docs always (they hold no project data, so `omega deploy --no-studio` still documents
// itself), and with `--studio` the page and its static assets too. Everything else needs the token. It is the
// last mount of the index: it matches every request.

import type { IncomingHttpHeaders } from "node:http";
import { extractTraceContext, formatTraceparent, injectTraceContext } from "@omega/core";
import { isStudioPublicPath, STUDIO_DOCS_PATH, STUDIO_OPENAPI_PATH } from "@omega/studio-protocol";
import { forwardRequest } from "../proxy.js";
import { answerWithPresetRead, presetReplyOperation } from "./preset-read.js";
import { STUDIO_CALLER_ABILITIES, STUDIO_CALLER_MAY_HEADER as CALLER_MAY_HEADER, type StudioCallerAbility } from "@omega/studio-protocol";
import type { ServePrincipal } from "../auth/actions.js";
import type { ServeMount, ServeMountContext, ServeMountRequest } from "./types.js";

const DOCUMENT_PATHS: readonly string[] = [STUDIO_OPENAPI_PATH, STUDIO_DOCS_PATH];

/** Keep only the principal id; unsafe/oversized ids use a bounded, non-identifying user label. */
export function receiptActor(principal: ServePrincipal): string;
export function receiptActor(principal: ServePrincipal | undefined): string | undefined;
export function receiptActor(principal: ServePrincipal | undefined): string | undefined {
  if (principal === undefined) return undefined;
  if (principal.kind === "token") return "token";
  // The platform's service identity (project authentication only) has its own actor, never the operator's "token" or a user's.
  if (principal.kind === "service") return "service";
  if (principal.kind === "dispatch") return `dispatch.v1.${Buffer.from(JSON.stringify(principal.id.slice(9))).toString("base64url")}`;
  const id = principal.id;
  // Printable ASCII avoids control characters, unsupported HTTP Unicode and whitespace trimmed in transit.
  return id.length > 0 && id.length <= 200 && id === id.trim() && !/[^\x20-\x7e]/.test(id) ? `user:${id}` : "user";
}

/** Puts the caller's valid W3C trace context on a mount's own upstream Studio request, re-formatted; an invalid one is dropped. */
export function forwardTraceContext(headers: Headers, inbound: IncomingHttpHeaders): void {
  headers.delete("traceparent"); headers.delete("tracestate");
  const { traceparent, tracestate } = extractTraceContext(inbound);
  if (traceparent === undefined) return;
  for (const [name, value] of Object.entries(injectTraceContext({}, { traceparent: formatTraceparent(traceparent), tracestate }))) headers.set(name, value);
}

/** The request line each ability the info answer reports is decided as (a handler sees it as the request). */
type AbilityProbe = { readonly method: string; readonly pathname: string }
  | { readonly operationId: string; readonly resource: "store"; readonly action: "update" | "delete" };
/** An ability asked as several requests is allowed only when every one of them is. */
const ABILITY_PROBES: Readonly<Record<StudioCallerAbility, AbilityProbe | readonly AbilityProbe[]>> = {
  run: { method: "POST", pathname: "/studio/v1/threads/chat/runs" },
  "assistants:create": { method: "POST", pathname: "/studio/v1/entries/entry/presets" },
  "assistants:edit": { method: "POST", pathname: "/studio/v1/presets/preset/versions" },
  "assistants:delete": { method: "DELETE", pathname: "/studio/v1/presets/preset" },
  "prices:write": { method: "PUT", pathname: "/studio/v1/prices/model" },
  "deployment:stop": { method: "POST", pathname: "/studio/v1/deployment/stop" },
  "deployment:deploy": { method: "POST", pathname: "/studio/v1/deploy" },
  "threads:create": { method: "POST", pathname: "/studio/v1/threads" },
  "threads:delete": { method: "DELETE", pathname: "/studio/v1/threads/thread" },
  "runs:delete": { method: "DELETE", pathname: "/studio/v1/runs/run" },
  // Operator-only (actions.ts): an app user is refused before any handler is asked.
  "source:read": { method: "GET", pathname: "/studio/v1/entries/entry/nodes/node/source" },
  "threads:update": { method: "PATCH", pathname: "/studio/v1/threads/thread" },
  "runs:create": { method: "POST", pathname: "/studio/v1/runs/batch" },
  "crons:create": { method: "POST", pathname: "/studio/v1/crons" },
  // One schedule's Pause, Resume, Edit and Save are its update route (updateCron, runs:update), and Run now is decided as the same
  // runs:update (runCron, which the contract does not list, so it is asked here as the update it shares); its start is then asked per
  // schedule as the run it would start (runs:create or a thread's run), which the page checks against `runs:create` and `run`.
  "crons:update": { method: "PATCH", pathname: "/studio/v1/crons/cron" },
  "crons:delete": { method: "DELETE", pathname: "/studio/v1/crons/cron" },
  // Tracing projects and review queues: each is decided as the route the page calls for it (deleting a project or a queue is the delete action there).
  "projects:create": { method: "POST", pathname: "/studio/v1/projects" },
  "projects:update": { method: "PATCH", pathname: "/studio/v1/projects/project" },
  "projects:delete": { method: "DELETE", pathname: "/studio/v1/projects/project" },
  "queues:create": { method: "POST", pathname: "/studio/v1/annotation-queues" },
  "queues:delete": { method: "DELETE", pathname: "/studio/v1/annotation-queues/queue" },
  "queues:add": { method: "POST", pathname: "/studio/v1/annotation-queues/queue/items" },
  // Reviewing starts with a claim of the next run (then writes its review, the same write decision).
  "queues:review": { method: "POST", pathname: "/studio/v1/annotation-queues/queue/next" },
  // Evaluators, datasets and experiments: the routes the Evaluators and Tests sheets call. A new version of an evaluator is the same
  // create; every write to a dataset's tests (add, import, edit, remove) is one update decision on its dataset: the action table decides
  // addDatasetRow, addDatasetRows, updateDatasetRow and deleteDatasetRow all as datasets:update, so the one POST rows probe is the same
  // decision a row's Remove (DELETE rows/{rowId}) gets, and deleting a whole dataset is the separate datasets:delete below.
  "evaluators:create": { method: "POST", pathname: "/studio/v1/evaluators" },
  "evaluators:delete": { method: "DELETE", pathname: "/studio/v1/evaluators/evaluator" },
  "datasets:update": { method: "POST", pathname: "/studio/v1/datasets/dataset/rows" },
  "datasets:delete": { method: "DELETE", pathname: "/studio/v1/datasets/dataset" },
  "experiments:create": { method: "POST", pathname: "/studio/v1/experiments" },
  // A run's Share, its rating and its memories: the routes the share dialog, the feedback thumbs and the memory drawer call (shareRun is
  // runs:share then runs:read on the run; a rating and a memory add, edit or delete are each runs:update). The keyed store sheet's Add
  // and Save are the deployment store's item put and its Delete the item delete, which its own mount (memory-store.ts) asks as the
  // actions store:update and store:delete with no route of the contract, so the page's one write is asked here as both and reported
  // only when both are allowed.
  "shares:create": { method: "POST", pathname: "/studio/v1/runs/run/share" },
  "feedback:create": { method: "POST", pathname: "/studio/v1/runs/run/feedback" },
  "store:write": [
    { operationId: "putStoreItem", resource: "store", action: "update" },
    { operationId: "deleteStoreItem", resource: "store", action: "delete" }
  ],
  "memory:write": { method: "POST", pathname: "/studio/v1/runs/run/memory" },
  // Operator-only (actions.ts), like source:read.
  "calls:try": { method: "POST", pathname: "/studio/v1/runs/run/calls/call/try" },
  // Operator-only (actions.ts): putting an agent the entry carries on its team.
  "team:add": { method: "POST", pathname: "/studio/v1/entries/entry/team" }
};

/**
 * The abilities this caller's authorization decision allows, as the header's JSON. Each is asked as the request it names, through the
 * request's own authorization (context.authorize), the decision the route applies: a create's stamp and an allow's filter are checked
 * there as on the real request, so an allow the route would refuse is not reported. A throwing handler allows nothing.
 */
async function callerMayHeader(context: ServeMountContext): Promise<string> {
  const allowed = await Promise.all(STUDIO_CALLER_ABILITIES.map(async (ability) => {
    try {
      const entry = ABILITY_PROBES[ability];
      const probes: readonly AbilityProbe[] = Array.isArray(entry) ? entry : [entry as AbilityProbe];
      for (const probe of probes) {
        const refused = "pathname" in probe ? await context.authorize(probe.method, probe.pathname) : await context.authorizeAction(probe);
        if (refused !== undefined) return undefined;
      }
      return ability;
    } catch { return undefined; }
  }));
  return JSON.stringify(allowed.filter((ability) => ability !== undefined));
}

/** Whether a request may reach Studio without the token: a GET or HEAD of the document, or of the page with --studio. */
export function isOpenStudioRequest({ method, pathname, studioPage }: ServeMountRequest): boolean {
  if (method !== "GET" && method !== "HEAD") return false;
  return DOCUMENT_PATHS.includes(pathname) || (studioPage && isStudioPublicPath(pathname));
}

/**
 * Studio's page. No browser may keep it: Back would bring it out of the browser's cache as it was left, with the chats, the words in its
 * boxes and the key, also after a sign-out. The page has a guard of its own for a browser that keeps it all the same (key-links.ts).
 */
function isStudioPage(context: ServeMountContext): boolean {
  return context.pathname === "/" || context.pathname === "/index.html";
}

export const studioMount: ServeMount = {
  name: "studio",
  matches: () => true,
  access: (request) => (isOpenStudioRequest(request) ? "open" : "token"),
  handle: async (context) => {
    const principal = Object.hasOwn(context, "principal") ? context.principal : undefined;
    // A preset in the answer passes the one read decision; a caller it refuses gets ids and names only (preset-read.ts).
    const readable = Object.hasOwn(context, "presetReadable") ? context.presetReadable : undefined;
    const presetOperation = readable === undefined || !context.tokenAccepted ? undefined : presetReplyOperation(context.method, context.pathname);
    const callerMay = context.tokenAccepted && principal !== undefined && context.method === "GET" && context.pathname === "/studio/v1/info" ? await callerMayHeader(context) : null;
    return forwardRequest(context.req, context.res, {
    upstream: context.upstream, responseHeaders: { ...context.cors, ...(isStudioPage(context) ? { "cache-control": "no-store" } : {}) },
    ...(presetOperation === undefined ? {} : {
      headers: { "accept-encoding": "identity" },
      onAnswer: (answer: import("node:http").IncomingMessage) => answerWithPresetRead(context, presetOperation, answer, readable!)
    }),
    finishOnDisconnect: Object.hasOwn(context, "finishOnDisconnect") && context.finishOnDisconnect === true,
    ...(Object.hasOwn(context, "finishUntil") && context.finishUntil !== undefined ? { finishUntil: context.finishUntil } : {}),
    // Admitted with the token: Studio gets its own. An open request without it goes on without one.
    authorization: context.tokenAccepted ? `Bearer ${context.upstream.token}` : null,
    // Studio decides who may manage a share by the run's actor only when no auth handler does.
    headers: {
      "x-omega-serve-auth": Object.hasOwn(context, "authHandlers") && context.authHandlers === true ? "1" : null,
      // Only an info read of an admitted caller carries its decisions; every other request has the header removed.
      [CALLER_MAY_HEADER]: callerMay
    },
    ...(principal === undefined ? {} : { actor: receiptActor(principal) }),
    ...(Object.hasOwn(context, "threadStamp") && context.threadStamp !== undefined ? { threadStamp: JSON.stringify(context.threadStamp) } : {}),
    ...(Object.hasOwn(context, "commandRuns") && context.commandRuns !== undefined ? { commandRuns: context.commandRuns } : {}),
    ...(Object.hasOwn(context, "threadCreate") && context.threadCreate === true ? { threadCreate: true } : {}),
    ...(Object.hasOwn(context, "presetMove") && context.presetMove !== undefined ? { presetMove: context.presetMove } : {}),
    ...(Object.hasOwn(context, "presetTarget") && typeof context.presetTarget === "boolean" ? { presetTarget: context.presetTarget } : {}),
    ...(Object.hasOwn(context, "presetDecision") && context.presetDecision !== undefined ? { presetDecision: context.presetDecision } : {}),
    ...(Object.hasOwn(context, "checkpointRead") && context.checkpointRead !== undefined ? { checkpointRead: context.checkpointRead } : {}),
    ...(Object.hasOwn(context, "threadScope") && context.threadScope !== undefined ? { threadScope: JSON.stringify(context.threadScope) } : {}),
    ...(Object.hasOwn(context, "projectScope") && context.projectScope !== undefined ? { projectScope: JSON.stringify(context.projectScope) } : {}),
    ...(Object.hasOwn(context, "body") && context.body !== undefined ? { body: context.body } : {}),
    ...(Object.hasOwn(context, "onUpstreamResponse") && context.onUpstreamResponse !== undefined ? { onResponse: context.onUpstreamResponse } : {}),
    onUnavailable: (_response, error) => context.sendError(502, "server_unavailable", `The Studio server did not answer: ${error.message}`, context.cors)
    });
  }
};
