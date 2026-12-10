import { canonicalJson } from "@omega/core";
import type { StudioExecutionContext } from "../run-execution.js";
import type { StudioRouteContext } from "../routes/route.js";

/** Serve's private header: the front's verified user for LangGraph bridge runs. Never accepted from a client. */
export const SERVE_AUTH_USER_HEADER = "x-omega-auth-user";
/** The most characters of the header value (base64url, no padding). */
export const SERVE_AUTH_USER_MAX_ENCODED = 4096;

/** The verified user of one live `omega serve` request, as a bridge run receives it (`serverAuthUser`). */
export interface ServeAuthUser {
  identity: string;
  permissions: string[];
  display?: { name?: string; email?: string };
}

/** Why a principal gives no user: a fixed code, safe to log, never the value. */
export type ServeAuthUserRefusal = "identity_invalid" | "identity_reserved" | "permissions_invalid" | "display_invalid" | "too_large";

/** A permission the bridge keeps (`langgraph_auth_permissions`): 1..128 of these characters; anything else refuses the user. */
const PERMISSION = /^[A-Za-z0-9:._*-]{1,128}$/;
const printable = (value: unknown, max: number): value is string =>
  typeof value === "string" && value !== "" && [...value].length <= max && !/[\p{C}\p{Zl}\p{Zp}]/u.test(value);

/** The one encoding the front sends: canonical JSON (sorted keys, no toJSON, no spacing), only the keys present. */
function canonical(user: ServeAuthUser): string {
  const name = user.display?.name, email = user.display?.email;
  const display = name === undefined && email === undefined ? undefined
    : { ...(name === undefined ? {} : { name }), ...(email === undefined ? {} : { email }) };
  return canonicalJson({ identity: user.identity, permissions: [...user.permissions], ...(display === undefined ? {} : { display }) });
}

function refusal(user: ServeAuthUser): ServeAuthUserRefusal | undefined {
  if (!printable(user.identity, 256)) return "identity_invalid";
  if (!Array.isArray(user.permissions) || user.permissions.length > 64 || !user.permissions.every(item => typeof item === "string" && PERMISSION.test(item))) return "permissions_invalid";
  const display = user.display;
  if (display !== undefined && ((display.name === undefined && display.email === undefined)
    || (display.name !== undefined && !printable(display.name, 256)) || (display.email !== undefined && !printable(display.email, 256)))) return "display_invalid";
  return undefined;
}

/** Bounds-checks and encodes a user; an out-of-bounds one is refused whole, never truncated. */
export function encodeServeAuthUser(user: ServeAuthUser): { readonly value: string } | { readonly refused: ServeAuthUserRefusal } {
  const refused = refusal(user);
  if (refused !== undefined) return { refused };
  const value = Buffer.from(canonical(user), "utf8").toString("base64url");
  return value.length > SERVE_AUTH_USER_MAX_ENCODED ? { refused: "too_large" } : { value };
}

const own = (value: object, key: string): unknown => Object.hasOwn(value, key) ? (value as Record<string, unknown>)[key] : undefined;
const plain = (value: unknown): value is object => typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Strict decode: valid base64url and UTF-8, at most 4 KiB, exactly the canonical JSON the front encodes (so no extra or
 * duplicate key, no other order or spacing) and within bounds. Anything else is no user at all, never a partial one.
 */
export function decodeServeAuthUser(value: string): ServeAuthUser | undefined {
  if (value.length === 0 || value.length > SERVE_AUTH_USER_MAX_ENCODED || !/^[A-Za-z0-9_-]+$/.test(value)) return undefined;
  const bytes = Buffer.from(value, "base64url");
  if (bytes.toString("base64url") !== value) return undefined;
  let text: string, parsed: unknown;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!plain(parsed) || Object.keys(parsed).some(key => !["identity", "permissions", "display"].includes(key))) return undefined;
  const display = own(parsed, "display");
  if (display !== undefined && (!plain(display) || Object.keys(display).some(key => key !== "name" && key !== "email"))) return undefined;
  const name = display === undefined ? undefined : own(display, "name"), email = display === undefined ? undefined : own(display, "email");
  const user: ServeAuthUser = { identity: own(parsed, "identity") as string, permissions: own(parsed, "permissions") as string[],
    ...(display === undefined ? {} : { display: { ...(name === undefined ? {} : { name: name as string }), ...(email === undefined ? {} : { email: email as string }) } }) };
  return refusal(user) === undefined && canonical(user) === text ? user : undefined;
}

/**
 * The user of THIS request: only on serve's private, token-gated Studio listener (where the front strips any client copy
 * and sets its own) and only when the context says the request's token was accepted, from exactly one header. Dev mode, a missing, repeated or malformed header: none.
 */
export function studioServerAuthUser({ req, state, tokenAccepted }: Pick<StudioRouteContext, "req" | "state" | "tokenAccepted">): ServeAuthUser | undefined {
  // Both gates: serve's private listener, and a request whose Studio token this route's context says was accepted.
  if (state.identity?.mode !== "serve" || tokenAccepted !== true) return undefined;
  const header = Object.hasOwn(req.headers, SERVE_AUTH_USER_HEADER) ? req.headers[SERVE_AUTH_USER_HEADER] : undefined;
  if (typeof header !== "string") return undefined;
  const raw = req.rawHeaders ?? [];
  let count = 0;
  for (let index = 0; index < raw.length; index += 2) if (raw[index]!.toLowerCase() === SERVE_AUTH_USER_HEADER) count += 1;
  return count === 1 ? decodeServeAuthUser(header) : undefined;
}

/**
 * A per-request copy of an execution carrying exactly this request's user (or none): a shared (cached) execution is never
 * changed, and a user never carries over from the execution it was copied from.
 */
export function withStudioServerAuthUser(execution: StudioExecutionContext, user: ServeAuthUser | undefined): StudioExecutionContext {
  if (user === undefined && !Object.hasOwn(execution, "serverAuthUser")) return execution;
  const { serverAuthUser: _previous, ...rest } = execution;
  return user === undefined ? rest : { ...rest, serverAuthUser: user };
}
