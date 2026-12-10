/**
 * Options for the remote ledger and model-pool servers (`createLedgerHttpHandler`, `createModelPoolHttpHandler`),
 * and `remoteBearerGuard`, a bearer-token check for a handler of your own. The capability plane and registry
 * handlers take the wider `CapabilityHandlerOptions` (token, authorize, basePath) from `remote-capability-auth.ts`.
 * Their clients send `Authorization: Bearer <token>` when given a `token`, and a handler refuses to start without a
 * caller check: only `dangerouslyAllowUnauthenticated: true` makes it answer every caller.
 */

import { createHash, timingSafeEqual } from "node:crypto";
import type { CapabilityHandlerAuthRequest, CapabilityHandlerPrincipal, CapabilityHandlerTenant } from "./remote-capability-auth.js";
import { readHandlerOptions, tokenProblem, unreadableProblem } from "./remote-handler-options.js";

/**
 * Options for the ledger and model-pool handlers. A handler refuses to start without `token` or `authorize`, unless
 * `dangerouslyAllowUnauthenticated` is `true`.
 */
export interface RemoteHttpHandlerOptions {
  /**
   * Shared secret: a request whose `Authorization` header is not `Bearer <token>` is answered `401`
   * before it reaches the wrapped object. Must not be empty, must not start or end with whitespace, and
   * must hold only characters an HTTP header can carry. Every caller that holds it reads and writes the
   * one wrapped object.
   */
  readonly token?: string;
  /**
   * Host check run after the token check, for every request (before the route is matched), as on the
   * capability plane and registry. Return `true`, or `{ principal }`, to admit the caller; anything else,
   * a throw or a rejection answers 401 without the error's text. Both handlers require `authorize`, and it
   * must return `{ tenantId }`: every route runs on that tenant's ledger or pool only.
   */
  readonly authorize?: (
    req: CapabilityHandlerAuthRequest
  ) => boolean | CapabilityHandlerPrincipal | CapabilityHandlerTenant | Promise<boolean | CapabilityHandlerPrincipal | CapabilityHandlerTenant>;
  /**
   * The one tenant a plain ledger or model pool (not a function) serves: a caller `authorize` admits as another tenant
   * gets 403, and one without a tenant gets 401, and the object is not touched. Not needed when the handler is given
   * `(tenantId) => object`, which gives each tenant its own.
   */
  readonly tenantId?: string;
  /**
   * Answer every caller with no check at all, for local development on a machine only you can reach.
   * Only `true` opts in; it cannot be combined with `token` or `authorize`.
   *
   * @default false
   */
  readonly dangerouslyAllowUnauthenticated?: boolean;
}

/** Request headers as a handler sees them; names are matched without regard to case. */
export type RemoteHttpHeaders = Readonly<Record<string, string | undefined>>;

/**
 * Returns a check of the bearer token alone, for a handler of your own: it answers `undefined` for an allowed
 * request, or the `401` response to send. Throws when `options` has no `token` and is not
 * `{ dangerouslyAllowUnauthenticated: true }`, when the token is refused (empty, not a string, starting or ending with
 * whitespace, or holding a character an HTTP header cannot carry), when the opt-in comes with a token, and when
 * `options` has an `authorize`, which this check cannot run (`capabilityRequestAuthorized` runs both). An option
 * that exists only on `Object.prototype` does not count; one that a Proxy's `get` trap may answer from there throws.
 * `handler` names the caller in those errors.
 */
export function remoteBearerGuard(
  options: RemoteHttpHandlerOptions | undefined,
  handler = "Remote HTTP handler"
): (headers: RemoteHttpHeaders | undefined) => { readonly status: 401; readonly body: { readonly error: string } } | undefined {
  const settings = readHandlerOptions(options);
  if (settings.unreadable !== undefined) throw new Error(`${handler}: ${unreadableProblem(settings.unreadable)}`);
  const { token } = settings;
  if (settings.authorize !== undefined) {
    throw new Error(
      `${handler}: remoteBearerGuard checks the bearer token only and cannot run authorize. ` +
        "Call capabilityRequestAuthorized(req, options) on each request to run the token and authorize."
    );
  }
  if (settings.dangerouslyAllowUnauthenticated === true) {
    if (token !== undefined) throw new Error(`${handler}: dangerouslyAllowUnauthenticated cannot be combined with token.`);
    return () => undefined;
  }
  if (token === undefined) {
    throw new Error(
      `${handler}: refusing to start without a caller check. Pass \`token\`, the bearer token your clients send. ` +
        "To serve without any check on a machine only you can reach, for local development, pass " +
        "`dangerouslyAllowUnauthenticated: true`."
    );
  }
  const problem = tokenProblem(token);
  if (problem !== undefined) throw new Error(`${handler}: ${problem}`);
  const expected = digest(token as string);
  return (headers) => {
    const presented = bearerToken(headers);
    // Compare fixed-length digests so neither the content nor the length of the token leaks through timing.
    if (presented !== undefined && timingSafeEqual(digest(presented), expected)) return undefined;
    return { status: 401, body: { error: "unauthorized: missing or invalid bearer token" } };
  };
}

function bearerToken(headers: RemoteHttpHeaders | undefined): string | undefined {
  if (!headers) return undefined;
  for (const [name, value] of Object.entries(headers)) {
    if (name.toLowerCase() !== "authorization" || typeof value !== "string") continue;
    const match = /^Bearer\s+(.+)$/i.exec(value.trim());
    return match ? match[1] : undefined;
  }
  return undefined;
}

function digest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}
