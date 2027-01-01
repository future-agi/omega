import { RedactedSecret } from "../connect/redacted-secret.js";
import {
  parseOmegaBillingBundleStatus,
  parseOmegaModelTierBadge,
  readAuthRefreshFailure,
  type OmegaBillingBundleStatus,
  type OmegaModelTierBadge
} from "@omega/managed-client";
import type { AccountSession, OmegaAccountStore } from "./session-store.js";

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
  /** Optional server-provided model tier badge slug. */
  readonly tierBadge?: OmegaModelTierBadge;
  /** Optional server-provided display label for the model's tier badge. */
  readonly tierBadgeLabel?: string;
  /** Optional ZDR verification flag returned by the server for this model route. */
  readonly zdrVerified?: boolean;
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
  /** Optional public bundle status readout returned by the server. */
  readonly bundleStatus?: OmegaBillingBundleStatus;
}

/** The credential a sign-in or token rotation produced, plus the identity the server minted it for. */
export interface SignInResult {
  readonly token: RedactedSecret;
  readonly expiresAt?: string;
  readonly gatewayJwt?: RedactedSecret;
  readonly gatewayJwtExpiresAt?: string;
  readonly refreshToken?: RedactedSecret;
  readonly refreshExpiresAt?: string;
  readonly deviceId?: string;
  readonly tokenFamilyId?: string;
  readonly accountId: string;
  readonly email: string;
}

export interface AccountAuthErrorOptions {
  readonly code?: string;
  readonly tokenFamilyRevoked?: boolean;
}

/** A failed exchange, carrying the server's own words. Never carries credential material. */
export class AccountAuthError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly tokenFamilyRevoked: boolean;

  constructor(status: number, message: string, options: AccountAuthErrorOptions = {}) {
    super(message);
    this.name = "AccountAuthError";
    this.status = status;
    if (options.code !== undefined) this.code = options.code;
    this.tokenFamilyRevoked = options.tokenFamilyRevoked === true;
  }
}

/** Standard operator-facing message shown when refresh-token reuse triggers family revocation. */
export const TOKEN_FAMILY_REVOKED_MESSAGE =
  "Session security alert: refresh token reuse was detected and your session family was revoked (token_family_revoked). " +
  "Local session credentials have been purged. Run `omega account login` to sign in again.";

/** True when `error` indicates server-side refresh-token reuse revocation (`token_family_revoked`). */
export function isAccountTokenFamilyRevokedError(error: unknown): boolean {
  if (error instanceof AccountAuthError && error.tokenFamilyRevoked) return true;
  return readAuthRefreshFailure(error)?.familyRevoked === true;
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
  fetchImpl: FetchLike,
  options: { readonly deviceId?: string } = {}
): Promise<SignInResult> {
  const deviceId = options.deviceId?.trim();
  const response = await onItsServer(fetchImpl)(`${normalizeServerUrl(serverUrl)}/auth/email/verify`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      email,
      code,
      ...(deviceId !== undefined && deviceId.length > 0 ? { deviceId } : {})
    })
  });
  if (!response.ok) {
    throw await authErrorFromResponse(response, "That code was not accepted.");
  }
  return sessionFrom(await response.json() as Record<string, unknown>, response.status);
}

/** Password sign-in, for deployments that enable it. Same contract, same redaction. */
export async function signInWithPassword(
  serverUrl: string,
  email: string,
  password: string,
  fetchImpl: FetchLike,
  options: { readonly deviceId?: string } = {}
): Promise<SignInResult> {
  const deviceId = options.deviceId?.trim();
  const response = await onItsServer(fetchImpl)(`${normalizeServerUrl(serverUrl)}/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      email,
      password,
      ...(deviceId !== undefined && deviceId.length > 0 ? { deviceId } : {})
    })
  });
  if (!response.ok) {
    throw await authErrorFromResponse(response, "Sign-in failed.", [password]);
  }
  return sessionFrom(await response.json() as Record<string, unknown>, response.status);
}

/**
 * Exchange a single-use device-bound rotating refresh token for a fresh short-lived session + gateway JWT.
 * Never retries automatically — replaying a consumed single-use refresh token triggers `token_family_revoked`.
 */
export async function refreshAccountSession(
  serverUrl: string,
  input: { readonly refreshToken: RedactedSecret; readonly deviceId: string },
  fetchImpl: FetchLike,
  fallbackIdentity?: { readonly accountId: string; readonly email: string }
): Promise<SignInResult> {
  const deviceId = input.deviceId.trim();
  if (deviceId.length === 0) {
    throw new AccountAuthError(400, "A stable deviceId is required to rotate a refresh token.");
  }
  const response = await onItsServer(fetchImpl)(`${normalizeServerUrl(serverUrl)}/auth/refresh`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      refreshToken: input.refreshToken.reveal(),
      deviceId
    })
  });
  if (!response.ok) {
    throw await authErrorFromResponse(response, "Could not refresh the account session.", [input.refreshToken.reveal()]);
  }
  return sessionFrom(await response.json() as Record<string, unknown>, response.status, fallbackIdentity);
}

/**
 * Ensure a stored account session has a fresh bearer / gateway JWT when rotating refresh tokens are present.
 * Persists the rotated single-use refresh token atomically before returning. On `token_family_revoked`
 * reuse detection, immediately purges the local session file and prompts a clean re-login.
 */
export async function ensureFreshAccountSession(
  store: OmegaAccountStore,
  session: AccountSession,
  fetchImpl: FetchLike,
  options: { readonly now?: () => Date; readonly skewMs?: number; readonly forceRefresh?: boolean } = {}
): Promise<AccountSession> {
  if (session.source === "environment" || session.refreshToken === undefined) {
    return session;
  }
  const now = options.now?.() ?? new Date();
  const skewMs = options.skewMs ?? 60_000;
  const needsRefresh =
    options.forceRefresh === true ||
    isExpiringSoon(session.expiresAt, now, skewMs) ||
    isExpiringSoon(session.gatewayJwtExpiresAt, now, skewMs);
  if (!needsRefresh) {
    return session;
  }
  const deviceId = session.deviceId ?? (await store.getOrCreateDeviceId());
  // Re-read the store before consuming a single-use refresh token: if another concurrent CLI/TUI process
  // already rotated this session on disk, adopt that fresher session rather than replaying the consumed token
  // and triggering server-side `token_family_revoked`.
  let sourceSession = session;
  const onDisk = await store.load();
  if (
    onDisk !== undefined &&
    onDisk.source !== "environment" &&
    onDisk.serverUrl === session.serverUrl &&
    onDisk.accountId === session.accountId
  ) {
    const diskRotated =
      onDisk.token.reveal() !== session.token.reveal() ||
      (onDisk.refreshToken !== undefined && onDisk.refreshToken.reveal() !== session.refreshToken.reveal());
    if (diskRotated) {
      const diskNeedsRefresh =
        isExpiringSoon(onDisk.expiresAt, now, skewMs) ||
        isExpiringSoon(onDisk.gatewayJwtExpiresAt, now, skewMs);
      if (options.forceRefresh !== true && !diskNeedsRefresh) {
        return onDisk;
      }
      if (onDisk.refreshToken !== undefined) {
        sourceSession = onDisk;
      }
    }
  }
  const activeRefreshToken = sourceSession.refreshToken;
  if (activeRefreshToken === undefined) {
    return sourceSession;
  }
  const activeDeviceId = sourceSession.deviceId ?? deviceId;
  try {
    const rotated = await refreshAccountSession(
      sourceSession.serverUrl,
      { refreshToken: activeRefreshToken, deviceId: activeDeviceId },
      fetchImpl,
      { accountId: sourceSession.accountId, email: sourceSession.email }
    );
    const nextSession: AccountSession = {
      version: sourceSession.version,
      serverUrl: sourceSession.serverUrl,
      token: rotated.token,
      ...(rotated.expiresAt !== undefined ? { expiresAt: rotated.expiresAt } : {}),
      ...(rotated.gatewayJwt !== undefined ? { gatewayJwt: rotated.gatewayJwt } : {}),
      ...(rotated.gatewayJwtExpiresAt !== undefined ? { gatewayJwtExpiresAt: rotated.gatewayJwtExpiresAt } : {}),
      ...(rotated.refreshToken !== undefined ? { refreshToken: rotated.refreshToken } : {}),
      ...(rotated.refreshExpiresAt !== undefined ? { refreshExpiresAt: rotated.refreshExpiresAt } : {}),
      deviceId: rotated.deviceId ?? activeDeviceId,
      ...(rotated.tokenFamilyId !== undefined
        ? { tokenFamilyId: rotated.tokenFamilyId }
        : sourceSession.tokenFamilyId !== undefined
          ? { tokenFamilyId: sourceSession.tokenFamilyId }
          : {}),
      accountId: rotated.accountId,
      email: rotated.email,
      loggedInAt: sourceSession.loggedInAt,
      ...(sourceSession.orgIdHint !== undefined ? { orgIdHint: sourceSession.orgIdHint } : {}),
      ...(sourceSession.orgNameHint !== undefined ? { orgNameHint: sourceSession.orgNameHint } : {})
    };
    await store.save(nextSession);
    return nextSession;
  } catch (error) {
    if (isAccountTokenFamilyRevokedError(error)) {
      await store.clear();
      throw new AccountAuthError(401, TOKEN_FAMILY_REVOKED_MESSAGE, {
        code: "token_family_revoked",
        tokenFamilyRevoked: true
      });
    }
    throw error;
  }
}

/**
 * Attach to the server with transparent single-use refresh rotation and fail-closed revocation purge.
 * If the server reports `token_family_revoked` (either on attach or during rotation), the local
 * session is immediately purged and the caller receives a clean security re-login error.
 */
export async function attachWithRefresh(
  store: OmegaAccountStore,
  session: AccountSession,
  fetchImpl: FetchLike,
  options: { readonly now?: () => Date; readonly skewMs?: number } = {}
): Promise<{ readonly session: AccountSession; readonly attachment: Attachment }> {
  let active = await ensureFreshAccountSession(store, session, fetchImpl, options);
  try {
    const attachment = await fetchAttachment(active.serverUrl, active.token, fetchImpl);
    return { session: active, attachment };
  } catch (error) {
    if (isAccountTokenFamilyRevokedError(error)) {
      if (active.source !== "environment") await store.clear();
      throw new AccountAuthError(401, TOKEN_FAMILY_REVOKED_MESSAGE, {
        code: "token_family_revoked",
        tokenFamilyRevoked: true
      });
    }
    if (
      error instanceof AccountAuthError &&
      error.status === 401 &&
      active.source !== "environment" &&
      active.refreshToken !== undefined
    ) {
      // If a concurrent process already rotated `account.json`, try its fresh token before rotating again.
      const onDisk = await store.load();
      if (
        onDisk !== undefined &&
        onDisk.source !== "environment" &&
        onDisk.serverUrl === active.serverUrl &&
        onDisk.accountId === active.accountId &&
        onDisk.token.reveal() !== active.token.reveal()
      ) {
        try {
          const attachment = await fetchAttachment(onDisk.serverUrl, onDisk.token, fetchImpl);
          return { session: onDisk, attachment };
        } catch (diskError) {
          if (isAccountTokenFamilyRevokedError(diskError)) {
            await store.clear();
            throw new AccountAuthError(401, TOKEN_FAMILY_REVOKED_MESSAGE, {
              code: "token_family_revoked",
              tokenFamilyRevoked: true
            });
          }
          if (!(diskError instanceof AccountAuthError && diskError.status === 401)) {
            throw diskError;
          }
          active = onDisk;
        }
      }
      active = await ensureFreshAccountSession(store, active, fetchImpl, {
        ...options,
        forceRefresh: true
      });
      try {
        const attachment = await fetchAttachment(active.serverUrl, active.token, fetchImpl);
        return { session: active, attachment };
      } catch (retryError) {
        if (isAccountTokenFamilyRevokedError(retryError)) {
          await store.clear();
          throw new AccountAuthError(401, TOKEN_FAMILY_REVOKED_MESSAGE, {
            code: "token_family_revoked",
            tokenFamilyRevoked: true
          });
        }
        throw retryError;
      }
    }
    throw error;
  }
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
    const body = await safeJson(response);
    const failure = body !== undefined ? readAuthRefreshFailure({ status: 401, body }) : undefined;
    if (failure?.familyRevoked === true) {
      throw new AccountAuthError(401, TOKEN_FAMILY_REVOKED_MESSAGE, {
        code: "token_family_revoked",
        tokenFamilyRevoked: true
      });
    }
    throw new AccountAuthError(401, "This session is no longer valid. Run `omega account login` again.");
  }
  if (!response.ok) {
    throw await authErrorFromResponse(response, "Could not read the account session.");
  }
  const body = await response.json() as Record<string, unknown>;
  const attachment = body as unknown as Attachment;
  if (typeof attachment.schemaVersion !== "string" || !Array.isArray(attachment.models)) {
    throw new AccountAuthError(response.status, "The server returned an account session this client does not understand.");
  }
  const bundleRaw =
    Object.hasOwn(body, "bundleStatus")
      ? body.bundleStatus
      : Object.hasOwn(body, "bundle_status")
        ? body.bundle_status
        : Object.hasOwn(body, "bundle")
          ? body.bundle
          : undefined;
  const bundleStatus = bundleRaw !== undefined ? parseOmegaBillingBundleStatus(bundleRaw) : undefined;
  const models = attachment.models.map((rawModel): AttachedModel => {
    const rec = rawModel as unknown as Record<string, unknown>;
    const tierBadge = parseOmegaModelTierBadge(
      Object.hasOwn(rec, "tierBadge")
        ? rec.tierBadge
        : Object.hasOwn(rec, "tier_badge")
          ? rec.tier_badge
          : Object.hasOwn(rec, "bundleTierBadge")
            ? rec.bundleTierBadge
            : Object.hasOwn(rec, "bundle_tier_badge")
              ? rec.bundle_tier_badge
              : Object.hasOwn(rec, "modelTierBadge")
                ? rec.modelTierBadge
                : Object.hasOwn(rec, "model_tier_badge")
                  ? rec.model_tier_badge
                  : undefined
    );
    const tierBadgeLabel = optionalNonEmptyString(
      Object.hasOwn(rec, "tierBadgeLabel")
        ? rec.tierBadgeLabel
        : Object.hasOwn(rec, "tier_badge_label")
          ? rec.tier_badge_label
          : Object.hasOwn(rec, "bundleTierBadgeLabel")
            ? rec.bundleTierBadgeLabel
            : Object.hasOwn(rec, "bundle_tier_badge_label")
              ? rec.bundle_tier_badge_label
              : Object.hasOwn(rec, "badgeLabel")
                ? rec.badgeLabel
                : Object.hasOwn(rec, "badge_label")
                  ? rec.badge_label
                  : undefined
    );
    const zdrRaw = Object.hasOwn(rec, "zdrVerified")
      ? rec.zdrVerified
      : Object.hasOwn(rec, "zdr_verified")
        ? rec.zdr_verified
        : undefined;
    const zdrVerified = typeof zdrRaw === "boolean" ? zdrRaw : undefined;
    if (tierBadge === undefined && tierBadgeLabel === undefined && zdrVerified === undefined) return rawModel;
    return {
      ...rawModel,
      ...(tierBadge !== undefined ? { tierBadge } : {}),
      ...(tierBadgeLabel !== undefined ? { tierBadgeLabel } : {}),
      ...(zdrVerified !== undefined ? { zdrVerified } : {})
    };
  });
  return {
    ...attachment,
    models,
    ...(bundleStatus !== undefined ? { bundleStatus } : {})
  };
}

/** Pull `{ account, session }` (or flat `{ accessToken, refreshToken, ... }`) out of a sign-in or refresh response, failing loudly on a shape we cannot trust. */
function sessionFrom(
  body: Record<string, unknown>,
  status: number,
  fallbackIdentity?: { readonly accountId: string; readonly email: string }
): SignInResult {
  const rawAccount = ownField(body, "account");
  const account = isRecordObject(rawAccount) ? rawAccount : undefined;
  const rawSession = ownField(body, "session");
  const session = isRecordObject(rawSession) ? rawSession : body;
  const token = optionalNonEmptyString(
    ownField(session, "token") ?? ownField(session, "accessToken") ?? ownField(session, "access_token")
  );
  const accountId =
    optionalNonEmptyString(account !== undefined ? ownField(account, "id") : undefined) ??
    optionalNonEmptyString(ownField(session, "accountId") ?? ownField(session, "account_id")) ??
    fallbackIdentity?.accountId;
  const email =
    optionalNonEmptyString(account !== undefined ? ownField(account, "email") : undefined) ??
    fallbackIdentity?.email;
  if (token === undefined || accountId === undefined || email === undefined) {
    throw new AccountAuthError(status, "The server did not return a usable session.");
  }
  const expiresAt = optionalNonEmptyString(ownField(session, "expiresAt") ?? ownField(session, "expires_at"));
  const gatewayJwtRaw = optionalNonEmptyString(ownField(session, "gatewayJwt") ?? ownField(session, "gateway_jwt"));
  const gatewayJwtExpiresAt = optionalNonEmptyString(
    ownField(session, "gatewayJwtExpiresAt") ?? ownField(session, "gateway_jwt_expires_at")
  );
  const refreshTokenRaw = optionalNonEmptyString(ownField(session, "refreshToken") ?? ownField(session, "refresh_token"));
  const refreshExpiresAt = optionalNonEmptyString(
    ownField(session, "refreshExpiresAt") ?? ownField(session, "refresh_expires_at")
  );
  const deviceId = optionalNonEmptyString(ownField(session, "deviceId") ?? ownField(session, "device_id"));
  const tokenFamilyId = optionalNonEmptyString(
    ownField(session, "tokenFamilyId") ??
      ownField(session, "token_family_id") ??
      ownField(session, "familyId") ??
      ownField(session, "family_id")
  );
  return {
    token: new RedactedSecret(token, "omega-account-session"),
    ...(expiresAt !== undefined ? { expiresAt } : {}),
    ...(gatewayJwtRaw !== undefined ? { gatewayJwt: new RedactedSecret(gatewayJwtRaw, "omega-account-gateway-jwt") } : {}),
    ...(gatewayJwtExpiresAt !== undefined ? { gatewayJwtExpiresAt } : {}),
    ...(refreshTokenRaw !== undefined ? { refreshToken: new RedactedSecret(refreshTokenRaw, "omega-account-refresh-token") } : {}),
    ...(refreshExpiresAt !== undefined ? { refreshExpiresAt } : {}),
    ...(deviceId !== undefined ? { deviceId } : {}),
    ...(tokenFamilyId !== undefined ? { tokenFamilyId } : {}),
    accountId,
    email
  };
}

function isRecordObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function optionalNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function isExpiringSoon(iso: string | undefined, now: Date, skewMs: number): boolean {
  if (iso === undefined) return false;
  const expMs = Date.parse(iso);
  if (!Number.isFinite(expMs)) return false;
  return expMs <= now.getTime() + skewMs;
}

async function safeJson(response: Response): Promise<Record<string, unknown> | undefined> {
  try {
    const parsed: unknown = await response.json();
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

async function authErrorFromResponse(
  response: Response,
  fallback: string,
  secretsToRedact: readonly string[] = []
): Promise<AccountAuthError> {
  const scrub = (text: string): string => {
    let out = text;
    for (const secret of secretsToRedact) {
      if (secret.length > 0 && out.includes(secret)) {
        out = splitLiteral(out, secret).join("[REDACTED]");
      }
    }
    return out;
  };
  const body = await safeJson(response);
  if (body !== undefined) {
    const failure = readAuthRefreshFailure({ status: response.status, body });
    if (failure !== undefined) {
      return new AccountAuthError(
        response.status,
        failure.familyRevoked ? TOKEN_FAMILY_REVOKED_MESSAGE : scrub(failure.message),
        { code: failure.kind, tokenFamilyRevoked: failure.familyRevoked }
      );
    }
    const error = body.error as { message?: unknown; code?: unknown } | string | undefined;
    if (typeof error === "object" && error !== null && typeof error.message === "string") {
      return new AccountAuthError(response.status, scrub(error.message), {
        ...(typeof error.code === "string" ? { code: error.code } : {})
      });
    }
    if (typeof body.message === "string") {
      return new AccountAuthError(response.status, scrub(body.message), {
        ...(typeof body.code === "string" ? { code: body.code } : {})
      });
    }
    if (typeof error === "string") {
      return new AccountAuthError(response.status, scrub(error));
    }
  }
  return new AccountAuthError(response.status, `${fallback} (HTTP ${response.status})`);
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
import { ownField, splitLiteral } from "../own-fields.js";
