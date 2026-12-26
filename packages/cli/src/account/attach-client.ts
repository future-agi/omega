import { RedactedSecret } from "../connect/redacted-secret.js";

/**
 * The HTTP client for a TUI person-login: sign in, then ATTACH.
 *
 * Two steps, and the second is the point. Signing in yields a session token. Attaching asks the server
 * what that token is attached to — account, org layer, memory scope, model roster, plan — and the
 * client accepts that answer wholesale. It never computes a scope, never sends an org id, and never
 * caches an authorization decision. The only thing the client contributes to a request is the Bearer.
 *
 * WHY NO ORG HEADER. The console sends `X-Omega-Org` to pick between orgs it is a member of. This
 * client deliberately does not: `GET /auth/cli/session` ignores that header, and sending one would
 * suggest a scope negotiation the terminal does not have. If the terminal cannot nominate a scope, no
 * amount of terminal-side confusion can produce a cross-org read.
 *
 * SECRET DISCIPLINE. The token is a {@link RedactedSecret} from the instant it is parsed off the wire.
 * `reveal()` appears exactly once, in {@link authorizedHeaders}, which is the single greppable egress.
 * No response body, error message, or failure path here ever includes it.
 */

/** Injected fetch so tests drive real request/response shapes without a network. */
export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/**
 * A model row on the org's effective roster, exactly as the server projected it.
 *
 * `rate` is present if and only if a token line would really be charged at that rate. Every other state
 * — included in the plan, BYO-only, unroutable here, uncarded — arrives with a `reason` and NO rate, so
 * a client has no field to render a price from even by mistake. That is the wire-level form of the one
 * product rule this roster exists to keep: never show a price for something that cannot be billed.
 */
export interface AttachedModel {
  readonly modelId: string;
  readonly vendor?: string;
  readonly access: "omega_served" | "included" | "byo" | "denied";
  readonly reason?: string;
  readonly rate?: {
    readonly inputPer1MUsd: number;
    readonly outputPer1MUsd: number;
    readonly cachedInputPer1MUsd?: number;
    readonly cacheWritePer1MUsd?: number;
    readonly provisional: boolean;
    readonly source: string;
    readonly readAt?: string;
    readonly platformMultiplier?: number;
    /** A price change already scheduled, so a terminal can warn ahead of the invoice that carries it. */
    readonly supersededBy?: { readonly effectiveFrom: string; readonly note: string };
  };
  readonly orgDefault?: boolean;
}

/** What a login attached the person to. Every field is the server's answer, verbatim. */
export interface Attachment {
  readonly schemaVersion: string;
  readonly account: { readonly id: string; readonly email: string };
  readonly org?: {
    readonly id: string;
    readonly name: string;
    readonly role: string;
    readonly personal: boolean;
    readonly seats: number;
  };
  readonly billingAccountId: string;
  readonly memory: {
    /** The AUTHORIZATION address: the layer this session is granted (`org:<id>` or `account:<id>`). */
    readonly id: string;
    readonly kind: "org" | "account";
    readonly tenantId: string;
    readonly orgId?: string;
    readonly readable: boolean;
    readonly reason?: string;
    /**
     * The STORAGE address a run started from this session writes to. Distinct from `id`, and both are
     * true: the runtime buckets a run's memory per (owner, workspace, agent scope), so `id` is what the
     * server authorizes against and this is the scope string a `?scope=` filter has to name. A live
     * deployment reported only the first, and a customer filtering on it read `total: 0` against their
     * own four events. Absent when no workspace authority could name it.
     */
    readonly runScope?: {
      readonly id: string;
      readonly workspaceId?: string;
      readonly agentId?: string;
    };
  };
  readonly rateCardVersion: string;
  readonly models: readonly AttachedModel[];
  readonly plan?: {
    readonly planId: string;
    readonly displayName: string;
    readonly chatMessagesPerDay?: number;
    readonly monthlyConsoleAllowanceUsdCents?: number;
    readonly modelClasses?: readonly string[];
    readonly provisional: boolean;
  };
  readonly notices: readonly string[];
}

/** The credential a sign-in produced, plus the identity the server minted it for. */
export interface SignInResult {
  readonly token: RedactedSecret;
  readonly accountId: string;
  readonly email: string;
}

/** A failed exchange, carrying the server's own words. Never carries credential material. */
export class AccountAuthError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "AccountAuthError";
    this.status = status;
  }
}

/** Normalize a deployment URL to an origin with no trailing slash, so paths concatenate predictably. */
export function normalizeServerUrl(raw: string): string {
  return raw.trim().replace(/\/+$/, "");
}

/**
 * The single egress where a session token becomes a request header. Kept as one exported function so
 * "where can this token go?" is answerable by grepping for one name.
 */
export function authorizedHeaders(token: RedactedSecret, extra: Readonly<Record<string, string>> = {}): Record<string, string> {
  return { ...extra, authorization: `Bearer ${token.reveal()}` };
}

/**
 * Request a one-time email code. Public route; existence-neutral by design on a restricted deployment,
 * so a success here does NOT prove the address has an account — and this client must not claim it does.
 */
export async function requestEmailCode(
  serverUrl: string,
  email: string,
  fetchImpl: FetchLike
): Promise<void> {
  const response = await onItsServer(fetchImpl)(`${normalizeServerUrl(serverUrl)}/auth/start`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email })
  });
  if (!response.ok) {
    throw new AccountAuthError(response.status, await failureMessage(response, "Could not start email sign-in."));
  }
}

/** Exchange the one-time code for a session. The token is redacted before it is returned. */
export async function verifyEmailCode(
  serverUrl: string,
  email: string,
  code: string,
  fetchImpl: FetchLike
): Promise<SignInResult> {
  const response = await onItsServer(fetchImpl)(`${normalizeServerUrl(serverUrl)}/auth/email/verify`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, code })
  });
  if (!response.ok) {
    throw new AccountAuthError(response.status, await failureMessage(response, "That code was not accepted."));
  }
  return sessionFrom(await response.json() as Record<string, unknown>, response.status);
}

/** Password sign-in, for deployments that enable it. Same contract, same redaction. */
export async function signInWithPassword(
  serverUrl: string,
  email: string,
  password: string,
  fetchImpl: FetchLike
): Promise<SignInResult> {
  const response = await onItsServer(fetchImpl)(`${normalizeServerUrl(serverUrl)}/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, password })
  });
  if (!response.ok) {
    throw new AccountAuthError(response.status, await failureMessage(response, "Sign-in failed."));
  }
  return sessionFrom(await response.json() as Record<string, unknown>, response.status);
}

/**
 * Ask the server what this session is attached to.
 *
 * Sends the Bearer and nothing else — no org id, no scope, no account id. A 401 means the session is
 * gone (expired, revoked, or issued by a different deployment) and the caller must treat it as signed
 * out; the client does not get to decide otherwise.
 */
export async function fetchAttachment(
  serverUrl: string,
  token: RedactedSecret,
  fetchImpl: FetchLike
): Promise<Attachment> {
  const response = await onItsServer(fetchImpl)(`${normalizeServerUrl(serverUrl)}/auth/cli/session`, {
    method: "GET",
    headers: authorizedHeaders(token)
  });
  if (response.status === 401) {
    throw new AccountAuthError(401, "This session is no longer valid. Run `omega account login` again.");
  }
  if (!response.ok) {
    throw new AccountAuthError(response.status, await failureMessage(response, "Could not read the account session."));
  }
  const body = await response.json() as Record<string, unknown>;
  const attachment = body as unknown as Attachment;
  if (typeof attachment.schemaVersion !== "string" || !Array.isArray(attachment.models)) {
    throw new AccountAuthError(response.status, "The server returned an account session this client does not understand.");
  }
  return attachment;
}

/** Pull `{ account, session }` out of a sign-in response, failing loudly on a shape we cannot trust. */
function sessionFrom(body: Record<string, unknown>, status: number): SignInResult {
  const account = body.account as { id?: unknown; email?: unknown } | undefined;
  const session = body.session as { token?: unknown } | undefined;
  const token = typeof session?.token === "string" ? session.token : undefined;
  const accountId = typeof account?.id === "string" ? account.id : undefined;
  const email = typeof account?.email === "string" ? account.email : undefined;
  if (token === undefined || accountId === undefined || email === undefined) {
    throw new AccountAuthError(status, "The server did not return a usable session.");
  }
  return { token: new RedactedSecret(token, "omega-account-session"), accountId, email };
}

/**
 * The server's own message for a failure, or a stated fallback. Reads the body defensively: a login
 * path must not turn a proxy's HTML error page into a crash the user cannot act on.
 */
async function failureMessage(response: Response, fallback: string): Promise<string> {
  try {
    const body = await response.json() as Record<string, unknown>;
    const error = body.error as { message?: unknown } | string | undefined;
    if (typeof error === "object" && error !== null && typeof error.message === "string") {
      return error.message;
    }
    if (typeof body.message === "string") {
      return body.message;
    }
    if (typeof error === "string") {
      return error;
    }
  } catch {
    // Fall through to the stated fallback.
  }
  return `${fallback} (HTTP ${response.status})`;
}

/**
 * The fetch for every request to a deployment: each carries a password, a code or the session, or brings one back. So a
 * redirect is followed only on the server's own host, and no other server answers in its place.
 */
export function onItsServer(fetchImpl: FetchLike): FetchLike {
  return sameHostFetch(fetchImpl, { keyInBody: true });
}
import { sameHostFetch } from "../same-host-fetch.js";
