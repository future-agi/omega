// Public run share links (studio-run-share/1): one concern. Four token routes create, show, list and revoke a run's
// share; the fifth, the public read, is the only Studio route that answers with no token. A share is a frozen, redacted
// copy of one finished run's trace tree, found by the SHA-256 of a 256-bit token that is shown once, in the create answer.

import { createHash } from "node:crypto";
import { createId } from "@omega/core";
import {
  invalidShare, parseStudioRunShareListQuery, parseStudioRunShareQuery, parseStudioRunShareRequest, STUDIO_LOCAL_ACTOR, STUDIO_RUN_SHARE_LIMITS,
  STUDIO_RUN_SHARE_PROTOCOL, STUDIO_RUN_SHARE_TOKEN_PATTERN, STUDIO_RUN_SHARE_URL_PREFIX, STUDIO_SHARED_RUN_HEADERS, StudioProtocolError,
  type StudioRunShare
} from "@omega/studio-protocol";
import { ownField, regExpReplace, regExpTest } from "../own-fields.js";
import { studioRunTraceTree } from "../calls/routes.js";
import { decodePathSegment, drainRequest, parseJsonBody, readBody } from "../http/body.js";
import { studioReceiptActor } from "../receipts/receipt-actor.js";
import type { StudioRoute, StudioRouteContext, StudioServerState } from "../routes/route.js";
import { existing } from "../runs/evaluations.js";
import { FixedWindowLimit, RUN_SHARE_RATE, runShareEnabled } from "./mode.js";
import { newShareToken, shareTokenHash, studioRunShares, type StudioShareRow } from "./share-store.js";
import { renderBusyPage, renderGonePage, renderSharedPage, SHARED_PAGE_CSP } from "./page.js";
import { publicRun } from "./public-run.js";
import { redactedSnapshot, servedSnapshot } from "./snapshot.js";

/** The header omega serve's front sets when the deployment has auth handlers: they, not the run's actor, decide who may share. */
export const SERVE_AUTH_HANDLERS_HEADER = "x-omega-serve-auth";
/** The header omega serve's front sets to the address a public read came from (the private listener only sees the front). */
export const SERVE_SOURCE_ADDRESS_HEADER = "x-omega-source-address";
/** The exact path of the one unauthenticated route: `/studio/v1/shared/<one segment>`. */
export const STUDIO_SHARED_RUN_PATH_PATTERN = /^\/studio\/v1\/shared\/[^/]+$/;
/** Whether a request may skip the Studio token: a GET of exactly the public read path. */
export function isSharedRunRequest(method: string | undefined, pathname: string): boolean {
  return method === "GET" && regExpTest(STUDIO_SHARED_RUN_PATH_PATTERN, pathname);
}
/** The operations that answer 404 like an unknown route when share links are switched off. */
export const RUN_SHARE_PRIVATE_OPERATIONS: ReadonlySet<string> = new Set(["shareRun", "getRunShare", "listRunShares", "unshareRun"]);
/** A path with the token segment of a public read masked, for anything that records a path. */
export function redactSharedPath(pathname: string): string {
  return regExpReplace(pathname, /^(\/studio\/v1\/shared\/)[^/]+/, "$1[token]");
}

const TOKEN_SHAPE = new RegExp(STUDIO_RUN_SHARE_TOKEN_PATTERN);

const terminal = (status: string | undefined) => status === "succeeded" || status === "failed" || status === "refused" || status === "cancelled";
const handlersDecide = (context: StudioRouteContext) => context.state.identity?.mode === "serve" && context.req.headers[SERVE_AUTH_HANDLERS_HEADER] === "1";
const serving = (context: StudioRouteContext) => context.state.identity?.mode === "serve";

/** The caller's actor, or undefined under omega serve when the request identifies nobody. */
function identifiedActor(context: StudioRouteContext): string | undefined {
  const actor = studioReceiptActor(context);
  return serving(context) && (actor === STUDIO_LOCAL_ACTOR || actor === "user") ? undefined : actor;
}
function writer(context: StudioRouteContext): string {
  const actor = identifiedActor(context);
  if (actor === undefined) throw new StudioProtocolError("actor_required", "Sharing a run on omega serve needs a signed-in caller this server can name. This request has none.", 403);
  return actor;
}
/** A person (not the operator's token, the local label or an anonymous user) an actor string names. */
const named = (actor: string | undefined): actor is string => actor !== undefined && actor !== STUDIO_LOCAL_ACTOR && actor !== "token" && actor !== "user" && actor !== "service";

async function target(context: StudioRouteContext) {
  const found = await existing(context);
  return { ...found, shares: studioRunShares(found.store), status: found.indexed?.status ?? found.stored?.status };
}
/**
 * Without auth handlers (they decide when present) only the run's own actor may manage a run's share, and only the
 * sharer may revoke it. A run started by the operator's token or locally belongs to no one: any identified caller may share it.
 */
async function permit(context: StudioRouteContext, runId: string, live: StudioShareRow | undefined, caller: string | undefined, write: boolean): Promise<void> {
  if (!serving(context) || handlersDecide(context)) return;
  if (!write && caller === undefined) return;
  const refuse = () => { throw new StudioProtocolError("share_not_permitted", "Only the person who started this run or shared it can manage its share link.", 403); };
  if (live !== undefined && named(live.actor)) { if (caller !== live.actor) refuse(); return; }
  const started = await context.state.controls.receipts.latest((receipt) => receipt.runId === runId && receipt.action === "run.start");
  if (started !== undefined && named(started.actor) && caller !== started.actor) refuse();
}
const shown = (row: StudioShareRow): StudioRunShare => ({ id: row.id, runId: row.runId, url: null, expiresAt: row.expiresAt, createdAt: row.createdAt, actor: row.actor });

function encodeCursor(position: { createdAt: string; position: number }): string {
  return Buffer.from(JSON.stringify([position.createdAt, position.position])).toString("base64url");
}
function decodeCursor(cursor: string): { createdAt: string; position: number } {
  try {
    const value: unknown = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
    if (Array.isArray(value) && value.length === 2 && typeof value[0] === "string" && Number.isFinite(Date.parse(value[0])) && Number.isSafeInteger(value[1])) {
      return { createdAt: value[0], position: Number(value[1]) };
    }
  } catch { /* falls through to the refusal */ }
  throw invalidShare("$.cursor", "is not a cursor this server gave");
}

async function share(context: StudioRouteContext): Promise<void> {
  const request = parseStudioRunShareRequest(parseJsonBody(await readBody(context.req, context.state.maxBodyBytes)));
  const { rotate } = parseStudioRunShareQuery(context.url.searchParams);
  const actor = writer(context);
  const { runId, store, shares, status, active } = await target(context);
  const now = new Date();
  const live = shares.live(runId, now.toISOString());
  await permit(context, runId, live, actor, true);
  if (active || !terminal(status)) throw new StudioProtocolError("run_not_terminal", "Only a finished run can be shared: wait for it to end first.", 409, { status: status ?? null });
  if (live !== undefined && !rotate) throw new StudioProtocolError("share_exists", "This run already has a live share link. Revoke it, or share again with rotate=true to replace it.", 409);
  const days = request.expiresInDays ?? STUDIO_RUN_SHARE_LIMITS.defaultDays;
  let snapshot: string;
  try { snapshot = redactedSnapshot(await studioRunTraceTree(context.state, runId, true), context.state.secrets); }
  catch (error) {
    if (error instanceof StudioProtocolError) throw error;
    throw new StudioProtocolError("run_failed", "The run could not be prepared for sharing. Nothing was shared.", 500);
  }
  const token = newShareToken();
  const row = {
    id: createId("share"), runId, threadId: store.threads.linkOf(runId)?.threadId ?? null, tokenSha256: shareTokenHash(token),
    createdAt: now.toISOString(), expiresAt: new Date(now.getTime() + days * 86_400_000).toISOString(), actor, snapshot
  };
  if (shares.create(row, rotate) === "exists") throw new StudioProtocolError("share_exists", "This run already has a live share link. Revoke it, or share again with rotate=true to replace it.", 409);
  context.reply.json(201, {
    protocol: STUDIO_RUN_SHARE_PROTOCOL,
    share: { id: row.id, runId, url: `${STUDIO_RUN_SHARE_URL_PREFIX}${token}`, token, expiresAt: row.expiresAt, createdAt: row.createdAt, actor }
  });
}

async function status(context: StudioRouteContext): Promise<void> {
  await drainRequest(context.req);
  const { runId, shares } = await target(context);
  const live = shares.live(runId, new Date().toISOString());
  await permit(context, runId, live, identifiedActor(context), false);
  context.reply.json(200, { protocol: STUDIO_RUN_SHARE_PROTOCOL, share: live === undefined ? null : shown(live) });
}

async function list(context: StudioRouteContext): Promise<void> {
  await drainRequest(context.req);
  const query = parseStudioRunShareListQuery(context.url.searchParams);
  const after = query.cursor === undefined ? undefined : decodeCursor(query.cursor);
  const { runId, shares } = await target(context);
  const now = new Date().toISOString();
  await permit(context, runId, shares.live(runId, now), identifiedActor(context), false);
  const page = shares.page(runId, now, { limit: query.limit, ...(after === undefined ? {} : { after }) });
  const last = page.items.at(-1);
  context.reply.json(200, {
    protocol: STUDIO_RUN_SHARE_PROTOCOL, items: page.items.map(shown),
    nextCursor: page.more && last !== undefined ? encodeCursor({ createdAt: last.createdAt, position: last.rowid }) : null
  });
}

async function unshare(context: StudioRouteContext): Promise<void> {
  await drainRequest(context.req);
  const actor = writer(context);
  const { runId, shares } = await target(context);
  const now = new Date().toISOString();
  await permit(context, runId, shares.live(runId, now), actor, true);
  if (shares.revokeRun(runId, now) === 0) throw new StudioProtocolError("not_found", `run ${runId} has no active share`, 404);
  context.reply.json(200, { protocol: STUDIO_RUN_SHARE_PROTOCOL, runId, revoked: true });
}

// Per server state: the public read's counters live as long as the server does.
const limits = new WeakMap<StudioServerState, { source: FixedWindowLimit; token: FixedWindowLimit }>();
function limitsOf(state: StudioServerState) {
  let found = limits.get(state);
  if (found === undefined) {
    found = { source: new FixedWindowLimit(RUN_SHARE_RATE.perSource), token: new FixedWindowLimit(RUN_SHARE_RATE.perToken) };
    limits.set(state, found);
  }
  return found;
}
function sourceOf(context: StudioRouteContext): string {
  const given = serving(context) ? context.req.headers[SERVE_SOURCE_ADDRESS_HEADER] : undefined;
  return typeof given === "string" && given.length <= 64 ? given : context.req.socket?.remoteAddress ?? "unknown";
}

/**
 * The public read. Every refusal but the rate limit is one identical 404: an unknown, malformed, expired or revoked token,
 * a snapshot that cannot be redacted, and a switched-off feature. The route is loopback only under omega dev because
 * Studio itself refuses any other bind address; under omega serve the front server's listener answers for it.
 */
async function readShared(context: StudioRouteContext): Promise<void> {
  await drainRequest(context.req);
  // A browser (Accept names text/html and not JSON) gets the readable page; every other client the JSON answer.
  const accept = String(context.req.headers.accept ?? "");
  const page = regExpTest(/text\/html/i, accept) && !regExpTest(/application\/json/i, accept);
  const headers = { ...STUDIO_SHARED_RUN_HEADERS, vary: "Accept" };
  const send = (statusCode: number, body: unknown) => context.reply.json(statusCode, body, headers);
  const sendPage = (statusCode: number, html: string) => context.reply.html(statusCode, html, { ...headers, "content-security-policy": SHARED_PAGE_CSP, "x-frame-options": "DENY" });
  const missing = () => page ? sendPage(404, renderGonePage()) : send(404, { error: { code: "not_found", message: "not found" } });
  if (!runShareEnabled()) return missing();
  const counters = limitsOf(context.state);
  const limited = () => page ? sendPage(429, renderBusyPage()) : send(429, { error: { code: "rate_limited", message: "Too many requests" } });
  if (!counters.source.hit(createHash("sha256").update(sourceOf(context)).digest("hex"))) return limited();
  let token: string;
  try { token = decodePathSegment(ownField(context.params, "token") ?? "", "token"); } catch { return missing(); }
  if (!TOKEN_SHAPE.test(token)) return missing();
  if (!counters.token.hit(shareTokenHash(token))) return limited();
  const open = studioRunShares(context.state.devStore).open(token, new Date().toISOString());
  if (open === undefined) return missing();
  let run: unknown;
  try { run = publicRun(servedSnapshot(open.snapshot, context.state.secrets)); } catch { return missing(); }
  if (page) {
    let html: string;
    try { html = renderSharedPage({ run, sharedAt: open.row.createdAt, expiresAt: open.row.expiresAt }); } catch { return missing(); }
    return sendPage(200, html);
  }
  send(200, { protocol: STUDIO_RUN_SHARE_PROTOCOL, run, sharedAt: open.row.createdAt, expiresAt: open.row.expiresAt });
}

// The server applies withStudioWriteReceipts to the two writes with the rest of its route table.
export const runShareRoutes: readonly StudioRoute[] = [
  { method: "POST", path: "/studio/v1/runs/{runId}/share", group: "api", operationId: "shareRun", handle: share },
  { method: "GET", path: "/studio/v1/runs/{runId}/share", group: "api", operationId: "getRunShare", handle: status },
  { method: "GET", path: "/studio/v1/runs/{runId}/shares", group: "api", operationId: "listRunShares", handle: list },
  { method: "DELETE", path: "/studio/v1/runs/{runId}/share", group: "api", operationId: "unshareRun", handle: unshare },
  { method: "GET", path: "/studio/v1/shared/{token}", group: "api", operationId: "readSharedRun", handle: readShared }
];
