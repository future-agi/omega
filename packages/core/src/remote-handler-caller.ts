// The per-request caller check of the four fleet HTTP handlers (the ledger, the model pool, the capability plane
// and the registry), and what an admitted caller's principal binds: one concern. Internal: the handlers and
// capabilityRequestAuthorized use it, and the package index does not export it.

import { createHash, timingSafeEqual } from "node:crypto";
import { readOption, tokenProblem, UnreadableOptionError, type HandlerSettings } from "./remote-handler-options.js";

/** What the check sees of a request. Header names are matched case-insensitively. */
export interface HandlerRequest {
  readonly method: string;
  readonly path: string;
  readonly headers?: Readonly<Record<string, string | undefined>>;
}

/**
 * An admitted caller: frozen, with no prototype. `principal` is its own property when `authorize` returned
 * `{ principal }`; read it with {@link callerPrincipal}.
 */
export interface HandlerCaller {
  readonly principal?: string;
  /** The tenant `authorize` admitted the caller as; read it with {@link callerTenantId}. */
  readonly tenantId?: string;
}

/**
 * The caller admitted without a principal (a token alone, `authorize` returning `true`, or the opt-in): one frozen
 * object with no prototype, so no read of its `principal` reaches `Object.prototype`.
 */
const NO_PRINCIPAL: HandlerCaller = Object.freeze(Object.create(null) as HandlerCaller);

/** The caller admitted as `principal`: frozen, with no prototype, and `principal` as its own property. */
function callerAs(principal: string | undefined, tenantId?: string): HandlerCaller {
  const caller = Object.create(null) as { principal?: string; tenantId?: string };
  if (principal !== undefined) caller.principal = principal;
  if (tenantId !== undefined) caller.tenantId = tenantId;
  return Object.freeze(caller);
}

/** The tenant `caller` was admitted as, read as its own property only; undefined for a caller without one. */
export function callerTenantId(caller: HandlerCaller): string | undefined {
  return Object.hasOwn(caller, "tenantId") ? caller.tenantId : undefined;
}

/** The principal `caller` was admitted as, read as its own property only; undefined for a caller without one. */
export function callerPrincipal(caller: HandlerCaller): string | undefined {
  return Object.hasOwn(caller, "principal") ? caller.principal : undefined;
}

/** The bearer token in the request's first string `Authorization` header (any case), without surrounding whitespace. */
function bearerToken(headers: HandlerRequest["headers"]): string | undefined {
  if (headers === undefined || headers === null) return undefined;
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== "authorization" || typeof value !== "string") continue;
    return /^Bearer\s+(.+)$/i.exec(value.trim())?.[1];
  }
  return undefined;
}

function sameSecret(presented: string, expected: string): boolean {
  // Hash first so the comparison is constant-time whatever the lengths.
  const a = createHash("sha256").update(presented).digest();
  const b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b);
}

/**
 * What an `authorize` verdict admits: `true`, or an object with a non-empty string `principal`, `tenantId`, or both.
 * An object whose `principal` or `tenantId` is present but not a non-empty string, or that has neither, refuses.
 */
function admitted(verdict: unknown): HandlerCaller | undefined {
  if (verdict === true) return NO_PRINCIPAL;
  if (typeof verdict !== "object" || verdict === null) return undefined;
  const principal = readOption(verdict, "principal"); // never from Object.prototype; a throw refuses (handlerCaller)
  const tenantId = readOption(verdict, "tenantId");
  const valid = (value: unknown): value is string | undefined => value === undefined || (typeof value === "string" && value.length > 0);
  if (!valid(principal) || !valid(tenantId) || (principal === undefined && tenantId === undefined)) return undefined;
  return callerAs(principal, tenantId);
}

/**
 * The caller `settings` admits for `req`, or undefined when it is refused. The token is checked first, then
 * `authorize` (already bound to the options object). An `authorize` that throws or rejects refuses the caller, and
 * its error never reaches the caller. Without `token` and `authorize`, only `dangerouslyAllowUnauthenticated: true`
 * admits. Settings with an option that could not be read admit no one.
 */
export async function handlerCaller(req: HandlerRequest, settings: HandlerSettings): Promise<HandlerCaller | undefined> {
  if (settings.unreadable !== undefined) return undefined;
  const { token, authorize } = settings;
  if (token === undefined && authorize === undefined) {
    return settings.dangerouslyAllowUnauthenticated === true ? NO_PRINCIPAL : undefined;
  }
  if (token !== undefined) {
    if (typeof token !== "string" || tokenProblem(token) !== undefined) return undefined;
    const presented = bearerToken(req.headers);
    if (presented === undefined || !sameSecret(presented, token)) return undefined;
  }
  if (authorize === undefined) return NO_PRINCIPAL;
  if (typeof authorize !== "function") return undefined;
  try {
    return admitted(await (authorize as (req: HandlerRequest) => unknown)(req));
  } catch {
    return undefined; // a check that fails refuses the caller, and its error never reaches the caller
  }
}

/**
 * The prefix that marks an id as `principal`'s: the principal, with each `%` written `%25` and each `/` written
 * `%2F`, then `/`. The part before the first `/` names one principal only, so no two principals' ids can be equal.
 */
export function principalIdPrefix(principal: string): string {
  return `${principal.replace(/%/g, "%25").replace(/\//g, "%2F")}/`;
}

/**
 * The principal prefix `id` starts with, or undefined when it has none: the part before its first `/`, with that `/`,
 * when that part is not empty and each `%` in it begins `%25` or `%2F`, as {@link principalIdPrefix} writes them. A
 * plain id with a `/` in it, such as `tools/csv`, so starts with the prefix of the principal `tools`; one whose part
 * before the first `/` is empty or holds any other `%`, such as `/x` or `50%/x`, has none.
 */
export function idPrincipalPrefix(id: string): string | undefined {
  const slash = id.indexOf("/");
  if (slash <= 0) return undefined;
  const head = id.slice(0, slash);
  return /^(?:[^%]|%25|%2F)+$/.test(head) ? `${head}/` : undefined;
}

/**
 * The 403 text for a publish by `principal` whose `field` (`capability.id`, `id`) starts with another principal's
 * prefix. It names the caller's own prefix and says what to send instead.
 */
export function principalPrefixRefusal(field: string, principal: string): string {
  return `forbidden: ${field} starts with another principal's prefix: ids may contain '/' only under your own prefix '${principalIdPrefix(principal)}'; use a plain id without '/'`;
}

/**
 * What {@link bindToPrincipal} decided: the record to write, whose `id` (when it has one) is the canonical id the
 * store keeps it under, or which part of it refuses the publish (403). `idPrefix` is set when the record has no `id`:
 * the store assigns one, and puts `idPrefix` (the principal's prefix) in front of it.
 */
export type PrincipalBinding =
  | { readonly record: Record<string, unknown>; readonly idPrefix?: string }
  | { readonly refused: "field" | "id" | "prefix" };

/**
 * `record` bound to the caller `principal`: a copy whose `field` is `principal` and whose `id` is the principal's own.
 * The publish is refused (the handler answers 403 and writes nothing) for `"field"` when `record` is not an object or
 * its `field` holds any value but `principal`, for `"id"` when its `id` is not a string (or is missing, when `id` is
 * `"required"`), and for `"prefix"` when its `id` starts with another principal's prefix ({@link idPrincipalPrefix}).
 * An absent `field` is set to the principal. An `id` that starts with {@link principalIdPrefix} is kept, and one with
 * no prefix gets it, so one principal can never publish over another's record by `id`. An absent optional `id` stays
 * absent, and the binding carries the prefix for the store to put in front of the id it assigns; the copy then has no
 * `id` key at all, so reading the body's `id` again (an accessor, a Proxy) can never put one there. The copy has no
 * prototype and no own `"__proto__"` key (a JSON body can carry one), so a store reads none of its fields, the `id`
 * included, through `Object.prototype` or through a prototype the body names. A field that cannot be read (see
 * `readOption`) refuses.
 */
export function bindToPrincipal(
  record: unknown,
  field: string,
  principal: string,
  id: "required" | "optional"
): PrincipalBinding {
  if (typeof record !== "object" || record === null || Array.isArray(record)) return { refused: "field" };
  const given = readRecordField(record, field);
  if (given !== undefined && given !== principal) return { refused: "field" };
  const givenId = readRecordField(record, "id");
  const prefix = principalIdPrefix(principal);
  if (givenId === undefined && id === "optional") {
    const copy = boundCopy(record, { [field]: principal });
    delete copy["id"]; // read once above as absent; the store assigns it, under the prefix
    return { record: copy, idPrefix: prefix };
  }
  if (typeof givenId !== "string") return { refused: "id" };
  if (givenId.startsWith(prefix)) return { record: boundCopy(record, { [field]: principal, id: givenId }) };
  if (idPrincipalPrefix(givenId) !== undefined) return { refused: "prefix" };
  return { record: boundCopy(record, { [field]: principal, id: `${prefix}${givenId}` }) };
}

/** A field of a published record, read as an option is; one that cannot be read is a value no principal equals. */
const UNREADABLE = Symbol("unreadable");
function readRecordField(record: object, key: string): unknown {
  try {
    return readOption(record, key);
  } catch (error) {
    if (error instanceof UnreadableOptionError) return UNREADABLE;
    throw error;
  }
}

/** `record`'s own enumerable fields, except `"__proto__"`, with `bound` over them, in an object with no prototype. */
function boundCopy(record: object, bound: Record<string, unknown>): Record<string, unknown> {
  const copy = Object.create(null) as Record<string, unknown>;
  for (const [key, value] of Object.entries(record)) if (key !== "__proto__") copy[key] = value;
  return Object.assign(copy, bound);
}
