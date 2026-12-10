import type { JsonObject } from "@omega/core";
import { StudioProtocolError } from "@omega/studio-protocol";
import type { StudioRouteContext } from "../routes/route.js";

/** Server-owned key naming the metadata keys an authorization decision stamped; callers never write it. */
export const THREAD_STAMPED_KEY = "omega:stamped";
const KEY = /^[A-Za-z0-9_.:-]{1,64}$/;

/** The decision's stamp for a thread create or copy; a header it cannot validate refuses the request. */
export const studioThreadStamp = (context: Pick<StudioRouteContext, "req" | "state">) =>
  trustedRecord(context, "x-omega-thread-stamp", context.req.headers["x-omega-thread-stamp"], "The thread's authorization stamp is invalid; nothing was created");

/**
 * A state write (a seed, a state update) under omega serve, checked once its body is in: the front decided it with an owner filter
 * (`x-omega-thread-scope`), which on a then-missing id matched nothing. A thread that exists now must carry every filter entry as an own,
 * equal metadata value, as the front's filter on a found thread asks (applyServeFilter); one that does not is refused exactly as the
 * front refuses a hidden thread (404 `not_found`, "Not found"). A missing thread is left to the route's own 404. No scope, no check.
 */
export function assertThreadWriteInScope(context: Pick<StudioRouteContext, "req" | "state">, threadId: string, recordedMetadata?: JsonObject): void {
  const scope = studioThreadScope(context);
  if (scope === undefined) return;
  const metadata = recordedMetadata ?? context.state.devStore.threads.get(threadId)?.metadata;
  if (metadata === undefined) return;
  if (!Object.entries(scope).every(([key, value]) => Object.hasOwn(metadata, key) && metadata[key] === value)) {
    throw new StudioProtocolError("not_found", "Not found", 404);
  }
}

/** The decision's scope for a thread list; a header it cannot validate refuses the list. */
export const studioThreadScope = (context: Pick<StudioRouteContext, "req" | "state">) =>
  trustedRecord(context, "x-omega-thread-scope", context.req.headers["x-omega-thread-scope"], "The list's authorization scope is invalid; nothing was listed");

/** The scope the front's decision on a thread run gives the tracing project it names (and nothing else); a header it cannot validate refuses the run. */
export const studioProjectScope = (context: Pick<StudioRouteContext, "req" | "state">) =>
  trustedRecord(context, "x-omega-project-scope", context.req.headers["x-omega-project-scope"], "The run's project scope is invalid; nothing was started");

/**
 * The scope a run list names tracing projects within (the front's projects read decision, sent on a run list): undefined outside
 * omega serve, or in omega serve with no auth handlers and no header (the list's own scope decides); "none" for no project, and for
 * a request that reaches Studio with no header while auth handlers decide (no projects decision was asked for it); else the scope
 * (undefined for every project).
 */
export function studioRunProjectScope(context: Pick<StudioRouteContext, "req" | "state">): "none" | { readonly scope: Readonly<Record<string, string>> | undefined } | undefined {
  const identity = context.state.identity;
  if (identity?.mode !== "serve") return undefined;
  const header = context.req.headers["x-omega-project-scope"];
  if (header === undefined) return identity.authHandlers === true ? "none" : undefined;
  if (header === '{"omega:projects":"all"}') return { scope: undefined };
  if (header === '{"omega:projects":"none"}') return "none";
  const scope = trustedRecord(context, "x-omega-project-scope", header, "The list's project scope is invalid; nothing was listed");
  return scope === undefined ? undefined : { scope };
}

/**
 * Whether a thread run may create its missing thread (ifNotExists create): undefined outside omega serve (no decision
 * is needed); in serve, true only when the front's threads:create decision allowed it (`x-omega-thread-create: 1`).
 */
export function studioThreadCreateDecision({ req, state }: Pick<StudioRouteContext, "req" | "state">): boolean | undefined {
  if (state.identity?.mode !== "serve") return undefined;
  const raw = req.rawHeaders ?? [];
  const values: string[] = [];
  for (let index = 0; index < raw.length; index += 2) if (raw[index]!.toLowerCase() === "x-omega-thread-create") values.push(raw[index + 1]!);
  return values.length === 1 && values[0] === "1";
}

/**
 * The front's thread-read decision for a run start that names a checkpoint (`x-omega-checkpoint-read`): undefined outside
 * omega serve (no decision is needed); in serve `allowed` only for the one header value `1`, else the refusal's status
 * (404 for `404`, 403 for anything else, and for no header at all, so a front that did not decide never reads as allowed).
 */
export function studioCheckpointReadDecision({ req, state }: Pick<StudioRouteContext, "req" | "state">): "allowed" | 403 | 404 | undefined {
  if (state.identity?.mode !== "serve") return undefined;
  const raw = req.rawHeaders ?? [];
  const values: string[] = [];
  for (let index = 0; index < raw.length; index += 2) if (raw[index]!.toLowerCase() === "x-omega-checkpoint-read") values.push(raw[index + 1]!);
  if (values.length !== 1) return 403;
  return values[0] === "1" ? "allowed" : values[0] === "404" ? 404 : 403;
}

/** Serve's private, token-gated listener receives these headers only from the authenticated front proxy; one it cannot
 * validate refuses the request, so a stamp or scope is never silently lost. */
function trustedRecord({ req, state }: Pick<StudioRouteContext, "req" | "state">, name: string, header: string | string[] | undefined, message: string): Readonly<Record<string, string>> | undefined {
  if (state.identity?.mode !== "serve") return undefined;
  const raw = req.rawHeaders ?? [];
  let count = 0;
  for (let index = 0; index < raw.length; index += 2) if (raw[index]!.toLowerCase() === name) count += 1;
  if (count === 0) return undefined;
  const refuse = () => new StudioProtocolError("invalid_request", message, 403);
  if (count !== 1 || typeof header !== "string" || header.length > 4096) throw refuse();
  let value: unknown;
  try { value = JSON.parse(header); } catch { throw refuse(); }
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw refuse();
  const entries = Object.entries(value);
  // An empty read scope is an explicit unrestricted allow from the front, not a missing decision.
  if ((entries.length === 0 && name !== "x-omega-thread-scope") || entries.length > 8) throw refuse();
  for (const [key, item] of entries) {
    if (!KEY.test(key) || key.startsWith("omega:") || typeof item !== "string" || item.length > 256 || /[^\x20-\x7e]/.test(item)) throw refuse();
  }
  return Object.assign(Object.create(null), value) as Record<string, string>;
}

/**
 * Caller metadata without the reserved key, then the stamp over it; the stamped key list is the server's. On a copy,
 * `inherited` names the source's stamped keys: kept protected without a new stamp, dropped when a new stamp replaces them.
 */
export function stampedMetadata(metadata: JsonObject, stamp: Readonly<Record<string, string>> | undefined, inherited: readonly string[] = []): JsonObject {
  const { [THREAD_STAMPED_KEY]: _reserved, ...rest } = metadata;
  if (stamp === undefined) return inherited.length === 0 ? rest : { ...rest, [THREAD_STAMPED_KEY]: [...inherited] };
  for (const key of inherited) delete rest[key];
  return { ...rest, ...stamp, [THREAD_STAMPED_KEY]: Object.keys(stamp).sort() };
}

/** The stamped keys a stored thread protects (empty when it was never stamped). */
export function stampedKeysOf(metadata: JsonObject): readonly string[] {
  const keys = Object.hasOwn(metadata, THREAD_STAMPED_KEY) ? metadata[THREAD_STAMPED_KEY] : undefined;
  return Array.isArray(keys) && keys.every(key => typeof key === "string") ? keys as string[] : [];
}

/** A scope matches only equal, server-stamped own values; a missing thread cannot satisfy a scope. */
export function threadScopeCovers(metadata: JsonObject | undefined, scope: Readonly<Record<string, string>> | undefined): boolean {
  if (scope === undefined) return true;
  if (metadata === undefined) return false;
  const keys = stampedKeysOf(metadata);
  return Object.entries(scope).every(([key, value]) => keys.includes(key) && Object.hasOwn(metadata, key) && metadata[key] === value);
}

/** An update replaces metadata; a stamped thread's stamped values and key list are re-applied over it. */
export function protectedUpdate(stored: JsonObject, update: JsonObject): JsonObject {
  const keys = stampedKeysOf(stored);
  const kept = Object.fromEntries(keys.filter(key => Object.hasOwn(stored, key)).map(key => [key, stored[key]!]));
  const { [THREAD_STAMPED_KEY]: _reserved, ...rest } = update;
  return keys.length === 0 ? rest : { ...rest, ...kept, [THREAD_STAMPED_KEY]: [...keys] };
}
