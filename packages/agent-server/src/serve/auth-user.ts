// The verified user a Python LangGraph bridge run receives (`langgraph_auth_user`): one concern. The front builds it
// from the authenticated principal only, never from request data, encodes it into serve's private x-omega-auth-user
// header (see @omega/studio receipts/auth-user.ts) and the proxy sends it to Studio's token-gated loopback listener.

import type { IncomingMessage } from "node:http";
import { encodeServeAuthUser, type ServeAuthUser, type ServeAuthUserRefusal } from "@omega/studio";
import type { ServePrincipal } from "./auth/actions.js";

/** The encoded user of each admitted request whose principal gives one. Request-local; never forwarded by itself. */
export const serveAuthUsers = new WeakMap<IncomingMessage, string>();

/**
 * The user a principal gives: none for the deployment token (the operator), the platform's service identity or a channel; `dispatch:<sub>` with no
 * permissions for a dispatch credential; for a user, its id, the hook's `attributes.permissions` (strings; default none),
 * `attributes.name` and, only with `includeEmail`, `attributes.email`. Nothing else: no token, header or claim.
 */
export function serveAuthUserOf(principal: ServePrincipal | undefined, includeEmail: boolean): ServeAuthUser | ServeAuthUserRefusal | undefined {
  if (principal === undefined || principal.kind === "token" || principal.kind === "service" || principal.kind === "channel") return undefined;
  if (principal.kind === "dispatch") return { identity: principal.id, permissions: [] };
  // `dispatch:` names a dispatch credential's subject only; no authenticate hook may mint it.
  if (principal.id.startsWith("dispatch:")) return "identity_reserved";
  const attributes = Object.hasOwn(principal, "attributes") ? principal.attributes : undefined;
  const read = (key: string): unknown => attributes !== undefined && Object.hasOwn(attributes, key) ? attributes[key] : undefined;
  const permissions = read("permissions") ?? [];
  if (!Array.isArray(permissions) || !permissions.every((item: unknown) => typeof item === "string")) return "permissions_invalid";
  const name = read("name"), email = includeEmail ? read("email") : undefined;
  if ((name !== undefined && typeof name !== "string") || (email !== undefined && typeof email !== "string")) return "display_invalid";
  const display = { ...(name === undefined ? {} : { name }), ...(email === undefined ? {} : { email }) };
  return { identity: principal.id, permissions, ...(name === undefined && email === undefined ? {} : { display }) };
}

/** When each reason code was last written to stderr: the line is rate-limited to once per code per minute. */
const lastRefusalLine = new Map<string, number>();
const REFUSAL_LINE_INTERVAL_MS = 60_000;

/**
 * Records the request's encoded user for the proxy. A principal outside the bounds is never truncated: the request then
 * carries no user, and the front logs a fixed reason code, never the value.
 */
export function admitServeAuthUser(req: IncomingMessage, principal: ServePrincipal | undefined, includeEmail: boolean): void {
  serveAuthUsers.delete(req);
  const user = serveAuthUserOf(principal, includeEmail);
  if (user === undefined) return;
  const encoded = typeof user === "string" ? { refused: user } : encodeServeAuthUser(user);
  if ("value" in encoded) serveAuthUsers.set(req, encoded.value);
  else reportRefusal(encoded.refused);
}

/** One stderr line per reason code per minute, with the code only: never an identity, permission or value. */
function reportRefusal(reason: string): void {
  const now = Date.now();
  const last = lastRefusalLine.get(reason);
  if (last !== undefined && now - last < REFUSAL_LINE_INTERVAL_MS) return;
  lastRefusalLine.set(reason, now);
  process.stderr.write(`omega serve: this request's bridge runs get no authenticated user (${reason})\n`);
}

/** Test seam: forgets when each reason code was last written. */
export function resetServeAuthUserRefusalLog(): void { lastRefusalLine.clear(); }
