// @omega/managed-client - browser-safe password identity and console-access facades.
//
// This module intentionally covers only the live identity routes not owned by auth.ts or governance.ts.
// Provider callback ingestion is server-to-server/browser redirect infrastructure and is not exposed here.

import type {
  OmegaApiPromise,
  OmegaClientRouteSpec,
  OmegaRequestOptions,
  OmegaSessionController,
  OmegaTransport
} from "./client.js";

export type OmegaIdentityOrganizationRole = "owner" | "admin" | "member";

export interface OmegaIdentityAccountProfile {
  readonly id: string;
  readonly email: string;
  readonly createdAt: string;
}

export interface OmegaIdentityIssuedSession {
  readonly token: string;
  readonly accountId: string;
  readonly createdAt: string;
  readonly expiresAt: string;
}

export interface OmegaIdentityOrganizationSettings {
  readonly displayName?: string | null;
  readonly defaultModel?: string | null;
  readonly dataRetentionDays?: number | null;
  readonly requireApproval?: boolean | null;
  readonly monthlySpendLimitUsd?: number | null;
}

export interface OmegaIdentityOrganization {
  readonly id: string;
  readonly name: string;
  readonly ownerAccountId: string;
  readonly personal?: boolean;
  readonly settings?: OmegaIdentityOrganizationSettings;
  readonly defaultWorkspaceId?: string;
  readonly createdAt: string;
}

export interface OmegaIdentitySignUpRequest {
  readonly email: string;
  readonly password: string;
  readonly orgName?: string;
}

export interface OmegaIdentityPasswordLoginRequest {
  readonly email: string;
  readonly password: string;
}

export interface OmegaIdentityPasswordForgotRequest {
  readonly email: string;
}

export interface OmegaIdentityPasswordResetRequest {
  readonly email: string;
  readonly code: string;
  readonly newPassword: string;
}

export interface OmegaIdentityPasswordSetRequest {
  readonly newPassword: string;
}

export interface OmegaIdentitySessionResult {
  readonly account: OmegaIdentityAccountProfile;
  readonly session: OmegaIdentityIssuedSession;
}

export interface OmegaIdentitySignUpResult extends OmegaIdentitySessionResult {
  readonly org: OmegaIdentityOrganization;
}

export interface OmegaIdentityPasswordForgotResult {
  readonly ok: true;
  /** Present only when the development mailer issued a code for a known account. */
  readonly devCode?: string;
}

export interface OmegaIdentityOkResult {
  readonly ok: true;
}

export type OmegaIdentityConsoleAccessReason =
  | "no_org"
  | "insufficient_role"
  | "not_a_member"
  | "unknown_org"
  | "personal_org";

export interface OmegaIdentityConsoleAccessQuery {
  /** Org to evaluate. This query selector takes precedence over the X-Omega-Org header. */
  readonly orgId?: string;
}

export interface OmegaIdentityConsoleAccess {
  readonly canUseConsole: boolean;
  readonly orgId?: string;
  readonly role?: OmegaIdentityOrganizationRole;
  readonly reason?: OmegaIdentityConsoleAccessReason;
  /** Additive request receipt id emitted by the managed daemon. */
  readonly request_id?: string;
}

/** Request controls for calls that issue a fresh session. The returned token is adopted by default. */
export interface OmegaIdentitySessionOptions extends OmegaRequestOptions {
  readonly adopt?: boolean;
}

/** The exact password-identity and console-gate routes intentionally absent from auth.ts/governance.ts. */
export const IDENTITY_CLIENT_SURFACE = {
  identity: {
    signUp: { method: "POST", path: "/auth/signup" },
    logIn: { method: "POST", path: "/auth/login" },
    requestPasswordReset: { method: "POST", path: "/auth/password/forgot" },
    resetPassword: { method: "POST", path: "/auth/password/reset" },
    setPassword: { method: "POST", path: "/auth/password/set" },
    getConsoleAccess: { method: "GET", path: "/auth/console-access" }
  }
} as const satisfies Record<string, Record<string, OmegaClientRouteSpec>>;

type IdentityDeps = OmegaTransport & OmegaSessionController;

/** Password identity lifecycle and session-scoped console authorization. */
export class OmegaIdentityResource {
  constructor(private readonly t: IdentityDeps) {}

  signUp<T extends OmegaIdentitySignUpResult = OmegaIdentitySignUpResult>(
    body: OmegaIdentitySignUpRequest,
    options: OmegaIdentitySessionOptions = {}
  ): Promise<T> {
    return this.#withIssuedSession(
      this.t.request<T>({
        method: "POST",
        path: "/auth/signup",
        body,
        auth: false,
        ...overrides(options)
      }),
      options
    );
  }

  logIn<T extends OmegaIdentitySessionResult = OmegaIdentitySessionResult>(
    body: OmegaIdentityPasswordLoginRequest,
    options: OmegaIdentitySessionOptions = {}
  ): Promise<T> {
    return this.#withIssuedSession(
      this.t.request<T>({
        method: "POST",
        path: "/auth/login",
        body,
        auth: false,
        ...overrides(options)
      }),
      options
    );
  }

  requestPasswordReset<T = OmegaIdentityPasswordForgotResult>(
    body: OmegaIdentityPasswordForgotRequest,
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "POST",
      path: "/auth/password/forgot",
      body,
      auth: false,
      ...overrides(options)
    });
  }

  resetPassword<T extends OmegaIdentitySessionResult = OmegaIdentitySessionResult>(
    body: OmegaIdentityPasswordResetRequest,
    options: OmegaIdentitySessionOptions = {}
  ): Promise<T> {
    return this.#withIssuedSession(
      this.t.request<T>({
        method: "POST",
        path: "/auth/password/reset",
        body,
        auth: false,
        ...overrides(options)
      }),
      options
    );
  }

  setPassword<T = OmegaIdentityOkResult>(
    body: OmegaIdentityPasswordSetRequest,
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "POST",
      path: "/auth/password/set",
      body,
      ...overrides(options)
    });
  }

  getConsoleAccess<T = OmegaIdentityConsoleAccess>(
    query: OmegaIdentityConsoleAccessQuery = {},
    options?: OmegaRequestOptions
  ): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "GET",
      path: "/auth/console-access",
      ...consoleQuery(query),
      ...overrides(options)
    });
  }

  async #withIssuedSession<T extends OmegaIdentitySessionResult>(
    request: PromiseLike<T>,
    options: OmegaIdentitySessionOptions
  ): Promise<T> {
    const result = await request;
    if (options.adopt !== false && result.session.token.length > 0) {
      this.t.useBearer(result.session.token);
    }
    return result;
  }
}

function consoleQuery(query: OmegaIdentityConsoleAccessQuery): Record<string, unknown> {
  return query.orgId === undefined ? {} : { query: { orgId: query.orgId } };
}

function overrides(options?: OmegaRequestOptions): Record<string, unknown> {
  if (options === undefined) return {};
  return {
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
    ...(options.idempotencyKey !== undefined ? { idempotencyKey: options.idempotencyKey } : {}),
    ...(options.timeout !== undefined ? { timeout: options.timeout } : {}),
    ...(options.maxRetries !== undefined ? { maxRetries: options.maxRetries } : {}),
    ...(options.headers !== undefined ? { headers: options.headers } : {})
  };
}
