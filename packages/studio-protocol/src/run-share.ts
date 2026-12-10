import { StudioProtocolError } from "./errors.js";
import { isJsonObject } from "./json.js";
import type { StudioTraceTree } from "./trace-tree.js";

/** The protocol name every run share body and reply carries. */
export const STUDIO_RUN_SHARE_PROTOCOL = "studio-run-share/1";
/** Bounds every producer and consumer shares: the days a link may live (1 to 90, default 30) and the list page. */
export const STUDIO_RUN_SHARE_LIMITS = { minDays: 1, maxDays: 90, defaultDays: 30, page: 200, defaultPage: 50 } as const;
/** The path prefix of a public share link: a path, not an absolute url. A client joins it and the token with the server address it uses; a browser that opens the result gets a readable page. */
export const STUDIO_RUN_SHARE_URL_PREFIX = "/studio/v1/shared/";
/** The route template of the one unauthenticated Studio route. */
export const STUDIO_SHARED_RUN_PATH = "/studio/v1/shared/{token}";
/** A share token: base64url of at least 256 random bits (43 or more characters). */
export const STUDIO_RUN_SHARE_TOKEN_PATTERN = "^[A-Za-z0-9_-]{43,128}$";
/** The headers every answer of the public read carries. */
export const STUDIO_SHARED_RUN_HEADERS = {
  "cache-control": "no-store", "referrer-policy": "no-referrer", "x-robots-tag": "noindex", "x-content-type-options": "nosniff"
} as const;

/** The body of a share request: how many days the link lives (1 to 90, default 30). */
export interface StudioRunShareRequest { readonly expiresInDays?: number }
/** A share as every answer but the first one shows it: no token, and url null. */
export interface StudioRunShare {
  readonly id: string;
  readonly runId: string;
  readonly url: null;
  readonly expiresAt: string;
  readonly createdAt: string;
  readonly actor: string;
}
/**
 * A share as the creating 201 shows it, once: the token and the link built from it.
 * `token` and `url` are both strings on the first answer and both null on an idempotent replay.
 */
export interface StudioRunShareIssued extends Omit<StudioRunShare, "url"> {
  /** The path `/studio/v1/shared/<token>` (no scheme or host; join it with the server address you use); null on an idempotent replay; the token is shown once. */
  readonly url: string | null;
  /** The share token; null on an idempotent replay; the token is shown once. */
  readonly token: string | null;
}
/** The 201 answer to a share. */
export interface StudioRunShareCreated { readonly protocol: typeof STUDIO_RUN_SHARE_PROTOCOL; readonly share: StudioRunShareIssued }
/** The answer to a share status read: the run's active share, or null. */
export interface StudioRunShareStatus { readonly protocol: typeof STUDIO_RUN_SHARE_PROTOCOL; readonly share: StudioRunShare | null }
/** A page of a run's active shares, newest first; `nextCursor` (opaque) is null on the last page. */
export interface StudioRunShareList { readonly protocol: typeof STUDIO_RUN_SHARE_PROTOCOL; readonly items: readonly StudioRunShare[]; readonly nextCursor: string | null }
/** The answer to an unshare. */
export interface StudioRunShareRevoked { readonly protocol: typeof STUDIO_RUN_SHARE_PROTOCOL; readonly runId: string; readonly revoked: true }
/**
 * The trace tree a public share shows: the shared run's tree without the identifiers of the run, its thread and its trace
 * (`runId`, `childRunId`, and every `traceId`, `threadId`, `sessionId` and `workflowRunId` inside the recorded values).
 */
export type StudioSharedRunTree = Omit<StudioTraceTree, "runId">;
/** The public read's answer (to a client that does not ask for a page): the frozen, redacted trace tree of the shared run. */
export interface StudioSharedRun {
  readonly protocol: typeof STUDIO_RUN_SHARE_PROTOCOL;
  readonly run: StudioSharedRunTree;
  readonly sharedAt: string;
  readonly expiresAt: string;
}

/** Builds the 400 invalid_request error for a bad share field at the given path. */
export function invalidShare(path: string, message: string): StudioProtocolError {
  return new StudioProtocolError("invalid_request", `${path}: ${message}`, 400, { path });
}
const own = (body: Record<string, unknown>, name: string): unknown => Object.hasOwn(body, name) ? body[name] : undefined;
const text = (value: unknown): value is string => typeof value === "string" && value.length > 0;
const stamp = (value: unknown): value is string => text(value) && Number.isFinite(Date.parse(value));
function fields(value: unknown, required: string[], optional: string[] = []): Record<string, unknown> {
  if (!isJsonObject(value)) throw invalidShare("$", "expected an object");
  const unknown = Object.keys(value).find((name) => !required.includes(name) && !optional.includes(name));
  if (unknown !== undefined) throw invalidShare(`$.${unknown}`, "unknown field");
  const missing = required.find((name) => !Object.hasOwn(value, name));
  if (missing !== undefined) throw invalidShare(`$.${missing}`, "is required");
  return value;
}
/** Checks a client's share body. */
export function parseStudioRunShareRequest(value: unknown): StudioRunShareRequest {
  const body = fields(value, [], ["expiresInDays"]);
  const days = own(body, "expiresInDays");
  if (days === undefined) return {};
  if (typeof days !== "number" || !Number.isInteger(days) || days < STUDIO_RUN_SHARE_LIMITS.minDays || days > STUDIO_RUN_SHARE_LIMITS.maxDays) {
    throw invalidShare("$.expiresInDays", `must be a whole number from ${STUDIO_RUN_SHARE_LIMITS.minDays} to ${STUDIO_RUN_SHARE_LIMITS.maxDays}`);
  }
  return { expiresInDays: days };
}
/** The share route's query: `rotate=true` revokes the live share and issues a new one. */
export function parseStudioRunShareQuery(params: URLSearchParams): { rotate: boolean } {
  const all = params.getAll("rotate");
  if (all.length > 1 || (all.length === 1 && all[0] !== "true" && all[0] !== "false")) throw invalidShare("$.rotate", "must be true or false, given once");
  return { rotate: all[0] === "true" };
}
/** The list's query: `limit` 1 to 200 (default 50), `cursor` an opaque string the server gave. */
export function parseStudioRunShareListQuery(params: URLSearchParams): { limit: number; cursor?: string } {
  const one = (name: string): string | undefined => {
    const all = params.getAll(name);
    if (all.length > 1) throw invalidShare(`$.${name}`, "must be given once");
    return all[0];
  };
  const [limit, cursor] = [one("limit"), one("cursor")];
  const size = limit === undefined ? STUDIO_RUN_SHARE_LIMITS.defaultPage : /^[0-9]{1,4}$/.test(limit) ? Number(limit) : 0;
  if (size < 1 || size > STUDIO_RUN_SHARE_LIMITS.page) throw invalidShare("$.limit", `must be a whole number from 1 to ${STUDIO_RUN_SHARE_LIMITS.page}`);
  if (cursor === "") throw invalidShare("$.cursor", "must not be empty");
  return { limit: size, ...(cursor === undefined ? {} : { cursor }) };
}
function shareFields(body: Record<string, unknown>) {
  const [id, runId, expiresAt, createdAt, actor] = [own(body, "id"), own(body, "runId"), own(body, "expiresAt"), own(body, "createdAt"), own(body, "actor")];
  if (!text(id) || !text(runId) || !stamp(expiresAt) || !stamp(createdAt) || !text(actor)) throw invalidShare("$", "invalid run share");
  return { id, runId, expiresAt, createdAt, actor };
}
/** Checks a share as a status or list answer shows it: no token, url null. */
export function parseStudioRunShare(value: unknown): StudioRunShare {
  const body = fields(value, ["id", "runId", "url", "expiresAt", "createdAt", "actor"]);
  if (own(body, "url") !== null) throw invalidShare("$.url", "must be null");
  return { ...shareFields(body), url: null };
}
/** Checks the 201 answer to a share: its token and url, or both null on an idempotent replay. */
export function parseStudioRunShareCreated(value: unknown): StudioRunShareCreated {
  const body = fields(value, ["protocol", "share"]);
  if (own(body, "protocol") !== STUDIO_RUN_SHARE_PROTOCOL) throw invalidShare("$", "invalid run share answer");
  const share = fields(own(body, "share"), ["id", "runId", "url", "token", "expiresAt", "createdAt", "actor"]);
  const [url, token] = [own(share, "url"), own(share, "token")];
  if (text(url) && text(token)) return { protocol: STUDIO_RUN_SHARE_PROTOCOL, share: { ...shareFields(share), url, token } };
  if (url === null && token === null) return { protocol: STUDIO_RUN_SHARE_PROTOCOL, share: { ...shareFields(share), url: null, token: null } };
  throw invalidShare("$.share", "needs a url and a token, or neither on a replay");
}
/** Checks the answer to a share status read. */
export function parseStudioRunShareStatus(value: unknown): StudioRunShareStatus {
  const body = fields(value, ["protocol", "share"]);
  const share = own(body, "share");
  if (own(body, "protocol") !== STUDIO_RUN_SHARE_PROTOCOL) throw invalidShare("$", "invalid run share status");
  return { protocol: STUDIO_RUN_SHARE_PROTOCOL, share: share === null ? null : parseStudioRunShare(share) };
}
/** Checks a page of shares. */
export function parseStudioRunShareList(value: unknown): StudioRunShareList {
  const body = fields(value, ["protocol", "items", "nextCursor"]);
  const [items, next] = [own(body, "items"), own(body, "nextCursor")];
  if (own(body, "protocol") !== STUDIO_RUN_SHARE_PROTOCOL || !Array.isArray(items) || !(next === null || text(next))) throw invalidShare("$", "invalid run share list");
  return { protocol: STUDIO_RUN_SHARE_PROTOCOL, items: items.map(parseStudioRunShare), nextCursor: next };
}
/** Checks the answer to an unshare. */
export function parseStudioRunShareRevoked(value: unknown): StudioRunShareRevoked {
  const body = fields(value, ["protocol", "runId", "revoked"]);
  const runId = own(body, "runId");
  if (own(body, "protocol") !== STUDIO_RUN_SHARE_PROTOCOL || !text(runId) || own(body, "revoked") !== true) throw invalidShare("$", "invalid run share revocation");
  return { protocol: STUDIO_RUN_SHARE_PROTOCOL, runId, revoked: true };
}
