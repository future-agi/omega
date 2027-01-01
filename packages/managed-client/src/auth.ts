// @omega/managed-client — the guest + auth resource facades (the lossless guest→account claim wedge).
//
// This is the ONE agent SDK where a developer can programmatically mint a guest, run turns AS that guest,
// then losslessly CLAIM the whole conversation onto a real account — in ~4 lines. The routes already exist
// live (`/guest/*`, `/auth/*`); this file binds them into typed `omega.guest.*` / `omega.auth.*` facades
// over the SAME transport `OmegaClient` uses. It is kept in its OWN file (imported by `client.ts`) so the
// guest/auth surface is an additive block — never a merge-clobber against other lanes editing `client.ts`.
//
// DELIBERATELY core-free (fetch-only, like `client.ts`): it imports only types + the `OmegaApiError` value
// from `./client.js`. The `OmegaApiError` value is referenced ONLY inside method bodies (the passkey stub),
// so the client.ts↔auth.ts import cycle is a lazy, call-time binding — never a module-eval reference.
//
// SESSION MODEL — why these facades touch the bearer. A guest, an email/OTP account, and an OAuth account
// each hand back a DIFFERENT bearer the subsequent calls must present:
//   - `guest.session()` mints an `omega_guest_*` token → the client ADOPTS it, so `runs.create(...)` runs
//     AS the guest (the daemon stamps the conversation onto the guest's synthetic `gacct_` account).
//   - `auth.verifyEmailCode(...)` / `auth.exchange(...)` return a real session token → the client ADOPTS it,
//     so `guest.claim(...)` (which authenticates the REAL account via the bearer) and `auth.me()` run as the
//     account. `auth.logout()` clears the adopted bearer.
// Adoption is the default (the ~4-line ergonomic) and can be opted out per call with `{ adopt: false }`.

import type {
  OmegaClientRouteSpec,
  OmegaJsonValue,
  OmegaSessionController,
  OmegaTransport
} from "./client.js";
import { OmegaApiError } from "./client.js";

// ----------------------------------------------------------------------------------------------------
// Response shapes (structural — no @omega/core types leak in). Each facade method defaults its return to
// the documented shape but stays overridable with an explicit `<T>` like the other resource facades.
// ----------------------------------------------------------------------------------------------------

/** The server-enforced free-question quota view carried by a guest session. */
export interface OmegaGuestQuota {
  readonly limit: number;
  readonly used: number;
}

/** `GET /guest/capabilities` — public bootstrap availability before any guest/account session exists. */
export interface OmegaGuestCapabilities {
  readonly schemaVersion: "omega-guest-capabilities/v1";
  readonly guestSessionsAvailable: boolean;
  readonly accountAuthAvailable: boolean;
}

/** `POST /guest/session` — the minted (or idempotently re-resolved) guest session. */
export interface OmegaGuestSession {
  /** The opaque `omega_guest_*` token — presented as the bearer for `/workspace/*` + `/guest/*` calls. */
  readonly guestToken: string;
  /** The synthetic `gacct_*` account the guest's conversations are stamped onto (until claimed). */
  readonly guestAccountId: string;
  readonly quota: OmegaGuestQuota;
  /** ISO instant the guest session expires (fail-closed on/after). */
  readonly expiresAt: string;
}

/** `POST /guest/claim` — guest conversations and Library items re-keyed onto the account. */
export interface OmegaGuestClaimResult {
  readonly claimed: number;
  readonly libraryClaimed: number;
  readonly accountId: string;
}

/** How `auth.start` says the caller should finish (`otp` shipped; `magic-link` is a future seam). */
export type OmegaAuthNext = "otp" | "magic-link";

/** `POST /auth/start` — the unified sign-in-or-sign-up first step. `devCode` is present ONLY in DEV. */
export interface OmegaAuthStartResult {
  readonly exists: boolean;
  readonly next: OmegaAuthNext;
  /** The one-time code, echoed back ONLY by the DEV mailer so the E2E flow is testable without a provider. */
  readonly devCode?: string;
}

/** The outward-facing account view (never a password hash). */
export interface OmegaAccountProfile {
  readonly id: string;
  readonly email: string;
  readonly createdAt: string;
}

/** An issued session returned once: the opaque bearer token + its bounds. */
export interface OmegaIssuedSession {
  readonly token: string;
  readonly accountId: string;
  readonly createdAt: string;
  readonly expiresAt: string;
  /** Optional short-lived gateway JWT issued alongside or via token rotation. */
  readonly gatewayJwt?: string;
  /** ISO instant when `gatewayJwt` expires. */
  readonly gatewayJwtExpiresAt?: string;
  /** Optional single-use rotating refresh token bound to `deviceId`. */
  readonly refreshToken?: string;
  /** ISO instant when `refreshToken` expires. */
  readonly refreshExpiresAt?: string;
  /** Stable local device identifier binding this refresh-token family to one installation. */
  readonly deviceId?: string;
  /** Opaque server-tracked token family identifier used for reuse detection. */
  readonly tokenFamilyId?: string;
}

/** `POST /auth/refresh` — exchange a single-use device-bound refresh token for a rotated session. */
export interface OmegaAuthRefreshRequest {
  readonly refreshToken: string;
  readonly deviceId: string;
}

/** `POST /auth/refresh` — rotated session (and optional refreshed account profile). */
export interface OmegaAuthRefreshResult {
  readonly account?: OmegaAccountProfile;
  readonly session: OmegaIssuedSession;
}

/** Coded refresh failure codes recognized by Omega clients. */
export const OMEGA_AUTH_REFRESH_ERROR_CODES = [
  "token_family_revoked",
  "TOKEN_FAMILY_REVOKED",
  "refresh_token_expired",
  "refresh_token_invalid",
  "device_mismatch",
  "device_limit_exceeded"
] as const;

export type OmegaAuthRefreshErrorCode = (typeof OMEGA_AUTH_REFRESH_ERROR_CODES)[number];

export type OmegaAuthRefreshFailureKind =
  | "token_family_revoked"
  | "refresh_token_expired"
  | "refresh_token_invalid"
  | "device_mismatch"
  | "device_limit_exceeded";

/** Structured refresh/session revocation failure read from a server error response. */
export interface OmegaAuthRefreshFailure {
  readonly status: number;
  readonly kind: OmegaAuthRefreshFailureKind;
  readonly code: string;
  readonly message: string;
  /** True when the server detected reuse of a previously rotated refresh token and revoked the whole family. */
  readonly familyRevoked: boolean;
  readonly tokenFamilyId?: string;
  readonly deviceId?: string;
}

/** `POST /auth/email/verify` + `POST /auth/oauth/exchange` — the account + a fresh session. */
export interface OmegaAuthSession {
  readonly account: OmegaAccountProfile;
  readonly session: OmegaIssuedSession;
}

/** One configured OAuth provider the UI renders a live button for. */
export interface OmegaOAuthProvider {
  readonly id: string;
  readonly label: string;
}

/** `GET /auth/providers` — the honest discovery contract (only configured providers). */
export interface OmegaAuthProviders {
  readonly providers: readonly OmegaOAuthProvider[];
}

/** `GET /auth/me` — the caller's identity + orgs + folded console-access decision. */
export interface OmegaAuthMe {
  readonly account: OmegaAccountProfile;
  readonly orgs: readonly OmegaJsonValue[];
  readonly consoleAccess: OmegaJsonValue;
}

/** Options controlling whether a mint/verify/exchange ADOPTS its returned token as the client bearer. */
export interface OmegaAdoptOption {
  /** Adopt the returned token as the bearer for subsequent calls. Default `true` (the ~4-line ergonomic). */
  readonly adopt?: boolean;
}

// ----------------------------------------------------------------------------------------------------
// The authoritative guest/auth slice of the client surface. `client.ts` spreads this into
// `OMEGA_CLIENT_SURFACE`, so the surface lock + the console's drift guard cover these routes for free.
// `usage` re-POSTs `/guest/session` on purpose: that route is idempotent for a live token and returns the
// CURRENT quota (there is no separate GET usage route — the mint route IS the read).
// ----------------------------------------------------------------------------------------------------
export const GUEST_AUTH_CLIENT_SURFACE = {
  guest: {
    capabilities: { method: "GET", path: "/guest/capabilities" },
    session: { method: "POST", path: "/guest/session" },
    usage: { method: "POST", path: "/guest/session" },
    claim: { method: "POST", path: "/guest/claim" }
  },
  auth: {
    start: { method: "POST", path: "/auth/start" },
    verifyEmailCode: { method: "POST", path: "/auth/email/verify" },
    providers: { method: "GET", path: "/auth/providers" },
    oauthStartUrl: { method: "GET", path: "/auth/oauth/:provider/start" },
    exchange: { method: "POST", path: "/auth/oauth/exchange" },
    refresh: { method: "POST", path: "/auth/refresh" },
    me: { method: "GET", path: "/auth/me" },
    logout: { method: "POST", path: "/auth/logout" }
  }
} as const satisfies Record<string, Record<string, OmegaClientRouteSpec>>;

/** The transport + session controller the guest/auth facades need (both implemented by `OmegaClient`). */
type GuestAuthDeps = OmegaTransport & OmegaSessionController;

// ----------------------------------------------------------------------------------------------------
// The guest plane (`/guest`) — mint a guest, read its quota, and losslessly claim its chat onto an account.
// ----------------------------------------------------------------------------------------------------

/** Guest sessions (`/guest`) — the top-of-funnel, zero-auth entry that upgrades in place. */
export class OmegaGuestResource {
  constructor(private readonly t: GuestAuthDeps) {}

  /** Read public guest/account bootstrap availability without sending an adopted bearer. */
  capabilities<T extends OmegaGuestCapabilities = OmegaGuestCapabilities>(): Promise<T> {
    return this.t.request<T>({ method: "GET", path: "/guest/capabilities", auth: false });
  }

  /**
   * Mint a guest session (or idempotently re-resolve the currently-adopted guest token). By default the
   * returned `guestToken` is ADOPTED as the client bearer, so subsequent `runs.create(...)` calls run AS
   * the guest. Pass `{ adopt: false }` to just read the view without changing the bearer.
   */
  async session<T extends OmegaGuestSession = OmegaGuestSession>(options: OmegaAdoptOption = {}): Promise<T> {
    const view = await this.t.request<T>({ method: "POST", path: "/guest/session" });
    if ((options.adopt ?? true) && typeof (view as OmegaGuestSession).guestToken === "string") {
      this.t.useBearer((view as OmegaGuestSession).guestToken);
    }
    return view;
  }

  /**
   * The guest's CURRENT quota view (`{ used, remaining = limit - used }` is derived from `quota`). Reads by
   * re-POSTing the idempotent `/guest/session` with the adopted guest bearer — never a fresh quota. Requires
   * a guest bearer to be adopted (call `session()` first, or pass the token as the client bearer).
   */
  usage<T extends OmegaGuestSession = OmegaGuestSession>(): Promise<T> {
    return this.t.request<T>({ method: "POST", path: "/guest/session" });
  }

  /**
   * Losslessly claim the guest's conversations onto the CURRENT account (the adopted session bearer). The
   * daemon resolves BOTH sides server-side: the real account from the bearer, the source guest from the
   * `guestToken` body — a guest can never name a target account, and a replayed claimed token re-steals
   * nothing. Returns `{ claimed, accountId }` — same conversation ids, no copy.
   */
  claim<T extends OmegaGuestClaimResult = OmegaGuestClaimResult>(input: { readonly guestToken: string }): Promise<T> {
    return this.t.request<T>({ method: "POST", path: "/guest/claim", body: { guestToken: input.guestToken } });
  }
}

// ----------------------------------------------------------------------------------------------------
// The auth plane (`/auth`) — email OTP + OAuth social login + session identity.
// ----------------------------------------------------------------------------------------------------

/** Human auth (`/auth`) — email one-time-code + OAuth social login, sharing one bearer with the client. */
export class OmegaAuthResource {
  /**
   * Passkey / WebAuthn — a TYPED STUB. The passkey backend has not landed yet, so every method rejects
   * with an honest `OmegaApiError(404)` (never a fabricated success). When the routes ship this becomes a
   * real facade with the same shape. Marked clearly so it is never mistaken for a live capability.
   */
  readonly passkey: OmegaPasskeyStub;

  constructor(private readonly t: GuestAuthDeps) {
    this.passkey = new OmegaPasskeyStub();
  }

  /**
   * Begin email sign-in-or-sign-up: the server decides `exists` (login vs pending signup) and dispatches a
   * one-time code (identical UX either way). In DEV the code is echoed back as `devCode` so the flow is
   * testable without an email provider; a real provider never returns it.
   */
  start<T extends OmegaAuthStartResult = OmegaAuthStartResult>(input: { readonly email: string }): Promise<T> {
    return this.t.request<T>({ method: "POST", path: "/auth/start", body: { email: input.email } });
  }

  /**
   * Complete the email flow: exchange the one-time code for `{ account, session }`. By default the returned
   * `session.token` is ADOPTED as the client bearer (so `guest.claim(...)` + `me()` run as the account).
   */
  async verifyEmailCode<T extends OmegaAuthSession = OmegaAuthSession>(
    input: { readonly email: string; readonly code: string; readonly deviceId?: string },
    options: OmegaAdoptOption = {}
  ): Promise<T> {
    const result = await this.t.request<T>({
      method: "POST",
      path: "/auth/email/verify",
      body: {
        email: input.email,
        code: input.code,
        ...(input.deviceId !== undefined && input.deviceId.trim().length > 0 ? { deviceId: input.deviceId.trim() } : {})
      }
    });
    this.#maybeAdopt(result, options);
    return result;
  }

  /** The configured OAuth providers (id + label) — only ones with live credentials, so the UI never renders
   *  a dead button. Empty when no OAuth plane is mounted. */
  providers<T extends OmegaAuthProviders = OmegaAuthProviders>(): Promise<T> {
    return this.t.request<T>({ method: "GET", path: "/auth/providers", auth: false });
  }

  /**
   * The browser-navigable URL that starts the OAuth authorize hop for `provider` (the daemon then 302s to
   * the provider). Point a browser at it (`window.location = omega.auth.oauthStartUrl("google")`); after the
   * provider round-trip the SPA lands with a one-time handoff `code` to redeem via `exchange({ code })`.
   * Pure + synchronous (no request) — the GET route it targets is `GET /auth/oauth/:provider/start`.
   */
  oauthStartUrl(provider: string): string {
    return `${this.t.apiBaseUrl()}/auth/oauth/${encodeURIComponent(provider)}/start`;
  }

  /**
   * Redeem the one-time OAuth handoff `code` (from the post-callback SPA redirect) for `{ account, session }`.
   * Single-use + short-TTL. By default the returned `session.token` is ADOPTED as the client bearer.
   */
  async exchange<T extends OmegaAuthSession = OmegaAuthSession>(
    input: { readonly code: string; readonly deviceId?: string },
    options: OmegaAdoptOption = {}
  ): Promise<T> {
    const result = await this.t.request<T>({
      method: "POST",
      path: "/auth/oauth/exchange",
      body: {
        code: input.code,
        ...(input.deviceId !== undefined && input.deviceId.trim().length > 0 ? { deviceId: input.deviceId.trim() } : {})
      }
    });
    this.#maybeAdopt(result, options);
    return result;
  }

  /**
   * Rotate a single-use device-bound refresh token for a fresh short-lived session + gateway JWT + next refresh token.
   *
   * Single-use tokens are NEVER retried automatically (`maxRetries: 0`, `autoIdempotencyKey: false`): retrying a
   * consumed refresh token would look like token replay and trip server-side family revocation. If the server reports
   * `token_family_revoked` (reuse detected), the adopted bearer is immediately cleared before rethrowing.
   */
  async refresh<T extends OmegaAuthRefreshResult = OmegaAuthRefreshResult>(
    input: OmegaAuthRefreshRequest,
    options: OmegaAdoptOption = {}
  ): Promise<T> {
    const refreshToken = input.refreshToken.trim();
    const deviceId = input.deviceId.trim();
    if (refreshToken.length === 0) {
      throw new TypeError("omega.auth.refresh requires a non-empty refreshToken.");
    }
    if (deviceId.length === 0) {
      throw new TypeError("omega.auth.refresh requires a non-empty deviceId.");
    }
    try {
      const result = await this.t.request<T>({
        method: "POST",
        path: "/auth/refresh",
        auth: false,
        maxRetries: 0,
        autoIdempotencyKey: false,
        body: { refreshToken, deviceId }
      });
      this.#maybeAdopt(result, options);
      return result;
    } catch (error) {
      if (isTokenFamilyRevokedError(error)) {
        this.t.clearBearer();
      }
      throw error;
    }
  }

  /** The current account + its orgs + the folded console-access decision (requires an adopted session bearer). */
  me<T extends OmegaAuthMe = OmegaAuthMe>(): Promise<T> {
    return this.t.request<T>({ method: "GET", path: "/auth/me" });
  }

  /** Revoke the current session server-side, then CLEAR the adopted bearer locally (revert to the ctor key). */
  async logout<T = OmegaJsonValue>(): Promise<T> {
    const result = await this.t.request<T>({ method: "POST", path: "/auth/logout" });
    this.t.clearBearer();
    return result;
  }

  /** Adopt the `session.token` (or flat `accessToken`) from a verify/exchange/refresh result as the client bearer, unless opted out. */
  #maybeAdopt(result: unknown, options: OmegaAdoptOption): void {
    if (options.adopt === false || !isPlainRecord(result)) {
      return;
    }
    const session = own(result, "session");
    const nestedToken = isPlainRecord(session) ? own(session, "token") : undefined;
    const token = typeof nestedToken === "string" && nestedToken.length > 0
      ? nestedToken
      : typeof own(result, "accessToken") === "string" && (own(result, "accessToken") as string).length > 0
        ? (own(result, "accessToken") as string)
        : undefined;
    if (token !== undefined) {
      this.t.useBearer(token);
    }
  }
}

/**
 * The passkey stub. Every method rejects with an honest `OmegaApiError(404)` — the passkey backend is not
 * live yet. The shape is intentionally the frontier surface (`register`/`authenticate` two-step ceremonies)
 * so it becomes a real facade with no signature churn when the routes land. `OmegaApiError` is referenced
 * only here (call-time), which keeps the `client.ts`↔`auth.ts` import cycle lazy and safe.
 */
export class OmegaPasskeyStub {
  /** Begin passkey registration (WebAuthn attestation). Not yet available. */
  registerStart<T = never>(): Promise<T> {
    return this.#notAvailable("register.start", "POST", "/auth/passkey/register/start");
  }
  /** Finish passkey registration. Not yet available. */
  registerFinish<T = never>(): Promise<T> {
    return this.#notAvailable("register.finish", "POST", "/auth/passkey/register/finish");
  }
  /** Begin passkey authentication (WebAuthn assertion). Not yet available. */
  authenticateStart<T = never>(): Promise<T> {
    return this.#notAvailable("authenticate.start", "POST", "/auth/passkey/authenticate/start");
  }
  /** Finish passkey authentication. Not yet available. */
  authenticateFinish<T = never>(): Promise<T> {
    return this.#notAvailable("authenticate.finish", "POST", "/auth/passkey/authenticate/finish");
  }
  /** List the account's registered passkeys. Not yet available. */
  list<T = never>(): Promise<T> {
    return this.#notAvailable("list", "GET", "/auth/passkey/credentials");
  }

  #notAvailable<T>(op: string, method: "GET" | "POST", path: string): Promise<T> {
    return Promise.reject(
      new OmegaApiError(
        404,
        `omega.auth.passkey.${op} is not yet available — the passkey/WebAuthn backend has not landed. This is a typed stub.`,
        { code: "not_implemented", feature: "passkey" },
        method,
        path
      )
    );
  }
}

/**
 * Inspect an error or server payload for a rotating refresh-token failure (including refresh-token reuse
 * revocation: `token_family_revoked` / `TOKEN_FAMILY_REVOKED`). Returns `undefined` for unrelated errors.
 */
export function readAuthRefreshFailure(error: unknown): OmegaAuthRefreshFailure | undefined {
  if (!isPlainRecord(error)) return undefined;
  const status = typeof own(error, "status") === "number" ? (own(error, "status") as number) : 401;
  const body = isPlainRecord(own(error, "body")) ? (own(error, "body") as Record<string, unknown>) : error;
  const nested = isPlainRecord(own(body, "error")) ? (own(body, "error") as Record<string, unknown>) : undefined;
  const details =
    nested !== undefined && isPlainRecord(own(nested, "details"))
      ? (own(nested, "details") as Record<string, unknown>)
      : isPlainRecord(own(body, "details"))
        ? (own(body, "details") as Record<string, unknown>)
        : undefined;

  const rawCode =
    nonEmptyText(own(nested, "code")) ??
    nonEmptyText(own(body, "code")) ??
    nonEmptyText(own(error, "code")) ??
    (typeof own(body, "error") === "string" ? nonEmptyText(own(body, "error")) : undefined);
  const flaggedFamilyRevoked =
    own(error, "tokenFamilyRevoked") === true ||
    own(body, "familyRevoked") === true ||
    own(body, "family_revoked") === true ||
    own(nested, "familyRevoked") === true ||
    own(nested, "family_revoked") === true;

  const kind = classifyRefreshFailureCode(rawCode, flaggedFamilyRevoked);
  if (kind === undefined) return undefined;

  const message =
    nonEmptyText(own(nested, "message")) ??
    nonEmptyText(own(body, "message")) ??
    nonEmptyText(own(error, "message")) ??
    rawCode ??
    kind;
  const tokenFamilyId =
    nonEmptyText(own(details, "tokenFamilyId")) ??
    nonEmptyText(own(details, "token_family_id")) ??
    nonEmptyText(own(details, "familyId")) ??
    nonEmptyText(own(details, "family_id")) ??
    nonEmptyText(own(body, "tokenFamilyId")) ??
    nonEmptyText(own(body, "token_family_id")) ??
    nonEmptyText(own(body, "familyId")) ??
    nonEmptyText(own(body, "family_id"));
  const deviceId =
    nonEmptyText(own(details, "deviceId")) ??
    nonEmptyText(own(details, "device_id")) ??
    nonEmptyText(own(body, "deviceId")) ??
    nonEmptyText(own(body, "device_id"));

  return {
    status,
    kind,
    code: rawCode ?? kind,
    message,
    familyRevoked: kind === "token_family_revoked",
    ...(tokenFamilyId !== undefined ? { tokenFamilyId } : {}),
    ...(deviceId !== undefined ? { deviceId } : {})
  };
}

/** True when `error` indicates refresh-token reuse revocation (`token_family_revoked` / `TOKEN_FAMILY_REVOKED`). */
export function isTokenFamilyRevokedError(error: unknown): boolean {
  return readAuthRefreshFailure(error)?.familyRevoked === true;
}

function classifyRefreshFailureCode(
  rawCode: string | undefined,
  flaggedFamilyRevoked: boolean
): OmegaAuthRefreshFailureKind | undefined {
  if (flaggedFamilyRevoked) return "token_family_revoked";
  if (rawCode === undefined) return undefined;
  const normalized = rawCode.trim().toLowerCase();
  if (
    normalized === "token_family_revoked" ||
    normalized === "refresh_token_reused" ||
    normalized === "refresh_token_reuse_detected"
  ) {
    return "token_family_revoked";
  }
  if (normalized === "refresh_token_expired") return "refresh_token_expired";
  if (normalized === "refresh_token_invalid" || normalized === "invalid_refresh_token") return "refresh_token_invalid";
  if (normalized === "device_mismatch" || normalized === "refresh_device_mismatch") return "device_mismatch";
  if (normalized === "device_limit_exceeded" || normalized === "tui_device_limit_exceeded") return "device_limit_exceeded";
  return undefined;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function own(record: Record<string, unknown> | undefined, key: string): unknown {
  return record !== undefined && Object.hasOwn(record, key) ? record[key] : undefined;
}

function nonEmptyText(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}
