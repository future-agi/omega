import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import {
  getProviderCredential,
  PROVIDER_DISPLAY_LABELS,
  saveProviderCredential,
  type AuthProviderId,
  type PublicProviderSummary,
  type StoredProviderCredential
} from "./keyring.js";

/**
 * Standards-Compliant OAuth 2.0 PKCE (RFC 7636 + RFC 8252), Device Authorization Grant (RFC 8628),
 * Automatic Refresh-Token Handling, and Official API-Key / Bearer-Token Connect.
 *
 * COMPLIANCE & SECURITY:
 * - Uses ONLY documented, standards-compliant OAuth 2.0 endpoints & user/workspace-configured
 *   client IDs (`--client-id` or `OMEGA_OAUTH_<PROVIDER>_CLIENT_ID`).
 * - NEVER embeds or spoofs private first-party competitor client credentials or bypasses any
 *   provider access control.
 * - Stores all tokens strictly `0600` in `~/.omega/auth.json` and NEVER logs or echoes secrets.
 */

export interface ProviderOAuthProfile {
  readonly id: AuthProviderId;
  readonly label: string;
  readonly defaultBaseUrl: string;
  readonly authorizeUrl?: string;
  readonly tokenUrl?: string;
  readonly deviceAuthorizationUrl?: string;
  readonly defaultScopes: readonly string[];
  readonly clientIdEnvVar: string;
  readonly apiKeyEnvVar: string;
  readonly supportsPkce: boolean;
  readonly supportsDeviceCode: boolean;
  readonly supportsApiKey: boolean;
  readonly docsNote: string;
}

export const MULTI_PROVIDER_PROFILES: Readonly<Record<AuthProviderId, ProviderOAuthProfile>> = {
  "future-agi": {
    id: "future-agi",
    label: "Future AGI Gateway",
    defaultBaseUrl: "https://gateway.futureagi.com/v1",
    deviceAuthorizationUrl: "https://gateway.futureagi.com/v1/auth/device/start",
    tokenUrl: "https://gateway.futureagi.com/v1/auth/device/poll",
    defaultScopes: ["gateway:completions", "gateway:billing", "gateway:tools"],
    clientIdEnvVar: "OMEGA_OAUTH_FUTURE_AGI_CLIENT_ID",
    apiKeyEnvVar: "OMEGA_GATEWAY_API_KEY",
    supportsPkce: true,
    supportsDeviceCode: true,
    supportsApiKey: true,
    docsNote: "Direct Future AGI AI Gateway credits & 39 frontier models (0% model markup)"
  },
  openai: {
    id: "openai",
    label: "OpenAI",
    defaultBaseUrl: "https://api.openai.com/v1",
    defaultScopes: ["openid", "profile", "email", "offline_access"],
    clientIdEnvVar: "OMEGA_OAUTH_OPENAI_CLIENT_ID",
    apiKeyEnvVar: "OPENAI_API_KEY",
    supportsPkce: true,
    supportsDeviceCode: true,
    supportsApiKey: true,
    docsNote: "Connect via official OpenAI API key or configured enterprise OAuth2/OIDC PKCE endpoints"
  },
  anthropic: {
    id: "anthropic",
    label: "Anthropic",
    defaultBaseUrl: "https://api.anthropic.com/v1",
    defaultScopes: ["openid", "profile", "email"],
    clientIdEnvVar: "OMEGA_OAUTH_ANTHROPIC_CLIENT_ID",
    apiKeyEnvVar: "ANTHROPIC_API_KEY",
    supportsPkce: true,
    supportsDeviceCode: false,
    supportsApiKey: true,
    docsNote: "Connect via official Anthropic Console API key or configured enterprise OAuth2/OIDC proxy"
  },
  google: {
    id: "google",
    label: "Google",
    defaultBaseUrl: "https://generativelanguage.googleapis.com/v1beta",
    authorizeUrl: "https://accounts.google.com/o/oauth2/v2/auth",
    tokenUrl: "https://oauth2.googleapis.com/token",
    deviceAuthorizationUrl: "https://oauth2.googleapis.com/device/code",
    defaultScopes: ["openid", "email", "https://www.googleapis.com/auth/generative-language"],
    clientIdEnvVar: "OMEGA_OAUTH_GOOGLE_CLIENT_ID",
    apiKeyEnvVar: "GEMINI_API_KEY",
    supportsPkce: true,
    supportsDeviceCode: true,
    supportsApiKey: true,
    docsNote: "Official Google OAuth 2.0 PKCE / Device flow (user-registered client ID) or Gemini API key"
  },
  "github-copilot": {
    id: "github-copilot",
    label: "GitHub Copilot",
    defaultBaseUrl: "https://models.inference.ai.azure.com",
    authorizeUrl: "https://github.com/login/oauth/authorize",
    tokenUrl: "https://github.com/login/oauth/access_token",
    deviceAuthorizationUrl: "https://github.com/login/device/code",
    defaultScopes: ["read:user"],
    clientIdEnvVar: "OMEGA_OAUTH_GITHUB_CLIENT_ID",
    apiKeyEnvVar: "GITHUB_TOKEN",
    supportsPkce: true,
    supportsDeviceCode: true,
    supportsApiKey: true,
    docsNote: "Official GitHub OAuth 2.0 Device Code (RFC 8628) with your OAuth App client ID or GitHub token"
  },
  openrouter: {
    id: "openrouter",
    label: "OpenRouter",
    defaultBaseUrl: "https://openrouter.ai/api/v1",
    authorizeUrl: "https://openrouter.ai/auth",
    tokenUrl: "https://openrouter.ai/api/v1/auth/keys",
    defaultScopes: [],
    clientIdEnvVar: "OMEGA_OAUTH_OPENROUTER_CLIENT_ID",
    apiKeyEnvVar: "OPENROUTER_API_KEY",
    supportsPkce: true,
    supportsDeviceCode: false,
    supportsApiKey: true,
    docsNote: "Official OpenRouter PKCE OAuth flow or OpenRouter API key (0% Omega markup)"
  },
  custom: {
    id: "custom",
    label: "Custom Provider",
    defaultBaseUrl: "https://api.example.com/v1",
    defaultScopes: ["openid", "profile", "offline_access"],
    clientIdEnvVar: "OMEGA_OAUTH_CUSTOM_CLIENT_ID",
    apiKeyEnvVar: "OMEGA_CUSTOM_API_KEY",
    supportsPkce: true,
    supportsDeviceCode: true,
    supportsApiKey: true,
    docsNote: "Any OpenAI-compatible or standards-compliant OAuth 2.0 / OIDC provider"
  }
};

export interface PkcePair {
  readonly codeVerifier: string;
  readonly codeChallenge: string;
  readonly codeChallengeMethod: "S256";
  readonly state: string;
}

/** Generate RFC 7636 S256 PKCE verifier/challenge pair and CSRF state nonce. */
export function generatePkcePair(): PkcePair {
  const codeVerifier = randomBytes(32).toString("base64url");
  const codeChallenge = createHash("sha256").update(codeVerifier).digest("base64url");
  const state = randomBytes(24).toString("base64url");
  return {
    codeVerifier,
    codeChallenge,
    codeChallengeMethod: "S256",
    state
  };
}

/** Build an RFC 7636 OAuth 2.0 authorization URL. */
export function buildPkceAuthorizeUrl(params: {
  readonly authorizeUrl: string;
  readonly clientId: string;
  readonly redirectUri: string;
  readonly pkce: PkcePair;
  readonly scopes?: readonly string[];
}): string {
  const u = new URL(params.authorizeUrl);
  u.searchParams.set("response_type", "code");
  u.searchParams.set("client_id", params.clientId);
  u.searchParams.set("redirect_uri", params.redirectUri);
  u.searchParams.set("code_challenge", params.pkce.codeChallenge);
  u.searchParams.set("code_challenge_method", params.pkce.codeChallengeMethod);
  u.searchParams.set("state", params.pkce.state);
  if (params.scopes && params.scopes.length > 0) {
    u.searchParams.set("scope", params.scopes.join(" "));
  }
  return u.toString();
}

export interface StandardOAuthPkceOptions {
  readonly provider: AuthProviderId;
  readonly authorizeUrl: string;
  readonly tokenUrl: string;
  readonly clientId: string;
  readonly scopes?: readonly string[];
  readonly baseUrl?: string;
  readonly accountLabel?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly fetchImpl?: typeof fetch;
  readonly openBrowser?: (url: string) => void | Promise<void>;
  /** Optional deterministic test seam to simulate the loopback redirect without opening a real browser. */
  readonly onAuthorizeUrl?: (info: {
    readonly authorizeUrl: string;
    readonly redirectUri: string;
    readonly state: string;
    readonly codeChallenge: string;
  }) => void | Promise<void>;
  readonly timeoutMs?: number;
}

interface OAuthTokenResponse {
  readonly access_token?: string;
  readonly key?: string; // OpenRouter PKCE returns `key`
  readonly refresh_token?: string;
  readonly expires_in?: number;
  readonly scope?: string;
  readonly error?: string;
  readonly error_description?: string;
}

/**
 * Execute a real RFC 7636 + RFC 8252 loopback OAuth 2.0 PKCE flow:
 * 1. Binds an ephemeral `127.0.0.1` loopback HTTP callback server.
 * 2. Opens/emits the authorization URL with S256 `code_challenge` + random `state`.
 * 3. Strictly verifies `state` on the callback and exchanges `code` + `code_verifier` at `tokenUrl`.
 * 4. Persists the token (`0600`) in `~/.omega/auth.json` and returns a secret-free summary.
 */
export async function runStandardOAuthPkceFlow(
  options: StandardOAuthPkceOptions
): Promise<{ readonly filePath: string; readonly summary: PublicProviderSummary }> {
  const fetchFn = tokenRequestFetch(options.fetchImpl ?? fetch);
  const pkce = generatePkcePair();
  const timeoutMs = options.timeoutMs ?? 120_000;

  let resolveCode!: (code: string) => void;
  let rejectCode!: (err: Error) => void;
  const codePromise = new Promise<string>((res, rej) => {
    resolveCode = res;
    rejectCode = rej;
  });
  // Prevent spurious Node unhandledRejection ticks if the callback rejects while `onAuthorizeUrl` is still resolving.
  codePromise.catch(() => undefined);

  const server = createServer((req, res) => {
    const reqUrl = URL.parse(req.url ?? "/", "http://127.0.0.1");
    if (reqUrl?.pathname !== "/callback") {
      res.writeHead(reqUrl === null ? 400 : 404, { "content-type": "text/plain" });
      res.end(reqUrl === null ? "Bad request" : "Not found");
      return;
    }
    const errParam = reqUrl.searchParams.get("error");
    const returnedState = reqUrl.searchParams.get("state");
    const code = reqUrl.searchParams.get("code");
    // An old tab, or another program: not used, and this sign-in goes on waiting for its own answer.
    if (returnedState !== pkce.state && !(errParam && returnedState === null)) {
      res.writeHead(400, { "content-type": "text/html; charset=utf-8", connection: "close" });
      res.end(callbackPage(OLD_SIGN_IN_PAGE));
      return;
    }
    if (errParam || !code) {
      res.writeHead(400, { "content-type": "text/html; charset=utf-8", connection: "close" });
      res.end(callbackPage(NOT_SIGNED_IN_PAGE));
      rejectCode(
        new Error(
          errParam === "access_denied"
            ? "the sign-in was cancelled or declined in the browser. Nothing was stored."
            : errParam
              ? `OAuth authorization failed: ${errParam}`
              : "OAuth callback had no authorization code."
        )
      );
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", connection: "close" });
    res.end(callbackPage(ANSWER_RECEIVED_PAGE));
    resolveCode(code);
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });

  const addr = server.address() as AddressInfo;
  const redirectUri = `http://127.0.0.1:${addr.port}/callback`;
  const authorizeUrl = buildPkceAuthorizeUrl({
    authorizeUrl: options.authorizeUrl,
    clientId: options.clientId,
    redirectUri,
    pkce,
    ...(options.scopes !== undefined ? { scopes: options.scopes } : {})
  });

  const timer = setTimeout(() => {
    rejectCode(new Error("OAuth PKCE login timed out waiting for loopback callback."));
  }, timeoutMs);

  let code: string;
  try {
    if (options.onAuthorizeUrl) {
      await options.onAuthorizeUrl({
        authorizeUrl,
        redirectUri,
        state: pkce.state,
        codeChallenge: pkce.codeChallenge
      });
    }
    if (options.openBrowser) {
      await options.openBrowser(authorizeUrl);
    }
    code = await codePromise;
  } finally {
    clearTimeout(timer);
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  // Exchange authorization code + PKCE code_verifier at tokenUrl.
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code,
    redirect_uri: redirectUri,
    client_id: options.clientId,
    code_verifier: pkce.codeVerifier
  });

  const resp = await fetchFn(options.tokenUrl, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      accept: "application/json"
    },
    body: body.toString()
  });

  const tokenData = (await resp.json().catch(() => ({}))) as OAuthTokenResponse;
  const accessToken = (tokenData.access_token ?? tokenData.key ?? "").trim();
  if (!resp.ok || !accessToken) {
    throw new Error(
      `OAuth token exchange failed (${resp.status}): ${tokenData.error_description ?? tokenData.error ?? "no access_token returned"}`
    );
  }

  const expiresAt =
    typeof tokenData.expires_in === "number" && Number.isFinite(tokenData.expires_in) && tokenData.expires_in > 0
      ? new Date(Date.now() + tokenData.expires_in * 1000).toISOString()
      : undefined;

  const profile = MULTI_PROVIDER_PROFILES[options.provider];
  return saveProviderCredential(
    {
      provider: options.provider,
      label: profile.label,
      authMethod: "oauth_pkce",
      accessToken,
      ...(typeof tokenData.refresh_token === "string" && tokenData.refresh_token.trim().length > 0
        ? { refreshToken: tokenData.refresh_token.trim() }
        : {}),
      ...(expiresAt !== undefined ? { expiresAt } : {}),
      tokenEndpoint: options.tokenUrl,
      clientId: options.clientId,
      ...(options.scopes !== undefined ? { scopes: options.scopes } : {}),
      baseUrl: options.baseUrl ?? profile.defaultBaseUrl,
      ...(options.accountLabel !== undefined ? { accountLabel: options.accountLabel } : {}),
      setActive: true
    },
    options.env
  );
}

export interface StandardDeviceCodeOptions {
  readonly provider: AuthProviderId;
  readonly deviceAuthorizationUrl: string;
  readonly tokenUrl: string;
  readonly clientId: string;
  readonly scopes?: readonly string[];
  readonly baseUrl?: string;
  readonly accountLabel?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly fetchImpl?: typeof fetch;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly onDevicePrompt?: (info: {
    readonly userCode: string;
    readonly verificationUri: string;
    readonly verificationUriComplete?: string;
    readonly expiresIn: number;
  }) => void | Promise<void>;
  readonly pollIntervalMs?: number;
  readonly timeoutMs?: number;
}

/**
 * Execute a real RFC 8628 OAuth 2.0 Device Authorization Grant flow.
 */
export async function runStandardDeviceCodeFlow(
  options: StandardDeviceCodeOptions
): Promise<{ readonly filePath: string; readonly summary: PublicProviderSummary }> {
  const fetchFn = tokenRequestFetch(options.fetchImpl ?? fetch);
  const sleepFn = options.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));

  const startBody = new URLSearchParams({
    client_id: options.clientId,
    ...(options.scopes && options.scopes.length > 0 ? { scope: options.scopes.join(" ") } : {})
  });
  const startResp = await fetchFn(options.deviceAuthorizationUrl, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      accept: "application/json"
    },
    body: startBody.toString()
  });

  const started = (await startResp.json().catch(() => ({}))) as {
    readonly device_code?: string;
    readonly user_code?: string;
    readonly verification_uri?: string;
    readonly verification_uri_complete?: string;
    readonly expires_in?: number;
    readonly interval?: number;
    readonly error?: string;
    readonly error_description?: string;
  };

  if (!startResp.ok || !started.device_code || !started.user_code || !started.verification_uri) {
    throw new Error(
      `Device authorization failed (${startResp.status}): ${started.error_description ?? started.error ?? "missing device_code"}`
    );
  }

  const expiresIn = typeof started.expires_in === "number" && started.expires_in > 0 ? started.expires_in : 600;
  if (options.onDevicePrompt) {
    await options.onDevicePrompt({
      userCode: started.user_code,
      verificationUri: started.verification_uri,
      ...(started.verification_uri_complete !== undefined
        ? { verificationUriComplete: started.verification_uri_complete }
        : {}),
      expiresIn
    });
  }

  let intervalMs = options.pollIntervalMs ?? Math.max(50, (started.interval ?? 5) * 1000);
  const deadline = Date.now() + (options.timeoutMs ?? expiresIn * 1000);

  let unanswered = 0;
  while (Date.now() < deadline) {
    const pollBody = new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      device_code: started.device_code,
      client_id: options.clientId
    });
    const pollResp = await askDeviceServer((signal) =>
      fetchFn(options.tokenUrl, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          accept: "application/json"
        },
        body: pollBody.toString(),
        signal
      })
    );
    let unread = false;
    const data = ((await pollResp?.json().catch((error: unknown) => {
      // An answer cut short, or a page in place of a token (a hotel's own sign-in page), says nothing about the code.
      unread = pollResp.ok || !(error instanceof SyntaxError);
      return {};
    })) ?? {}) as OAuthTokenResponse;
    if (pollResp === undefined || unread || (isNoAnswer(pollResp.status) && !DEVICE_POLL_CODES.has(data.error ?? ""))) {
      unanswered += 1;
      if (pollResp?.status === 429) intervalMs += 5_000;
      await sleepFn(Math.max(0, Math.min(devicePollPause(intervalMs, unanswered), deadline - Date.now())));
      continue;
    }
    unanswered = 0;
    const accessToken = (data.access_token ?? "").trim();

    if (pollResp.ok && accessToken) {
      const expiresAt =
        typeof data.expires_in === "number" && data.expires_in > 0
          ? new Date(Date.now() + data.expires_in * 1000).toISOString()
          : undefined;
      const profile = MULTI_PROVIDER_PROFILES[options.provider];
      return saveProviderCredential(
        {
          provider: options.provider,
          label: profile.label,
          authMethod: "oauth_device",
          accessToken,
          ...(typeof data.refresh_token === "string" && data.refresh_token.trim().length > 0
            ? { refreshToken: data.refresh_token.trim() }
            : {}),
          ...(expiresAt !== undefined ? { expiresAt } : {}),
          tokenEndpoint: options.tokenUrl,
          clientId: options.clientId,
          ...(options.scopes !== undefined ? { scopes: options.scopes } : {}),
          baseUrl: options.baseUrl ?? profile.defaultBaseUrl,
          ...(options.accountLabel !== undefined ? { accountLabel: options.accountLabel } : {}),
          setActive: true
        },
        options.env
      );
    }

    if (data.error === "authorization_pending") {
      await sleepFn(intervalMs);
      continue;
    }
    if (data.error === "slow_down") {
      intervalMs += 5_000;
      await sleepFn(intervalMs);
      continue;
    }
    if (data.error === "expired_token") {
      throw new Error("Device authorization code expired. Restart login to get a fresh code.");
    }
    if (data.error === "access_denied") {
      throw new Error("Device authorization was declined by the user.");
    }
    throw new Error(
      `Device token polling failed (${pollResp.status}): ${data.error_description ?? data.error ?? "unknown error"}`
    );
  }

  if (unanswered > 0) {
    throw new Error("the sign-in server could not be reached before the code expired. Check the connection, then try again. Nothing was stored.");
  }
  throw new Error("Device authorization timed out waiting for approval.");
}

/** Connect a provider using an official API key or bearer token (stored `0600`, never echoed). */
export function connectProviderWithToken(params: {
  readonly provider: AuthProviderId;
  readonly token: string;
  readonly authMethod?: "api_key" | "bearer_token";
  readonly baseUrl?: string;
  readonly accountLabel?: string;
  readonly orgName?: string;
  readonly plan?: string;
  readonly setActive?: boolean;
  readonly env?: NodeJS.ProcessEnv;
}): { readonly filePath: string; readonly summary: PublicProviderSummary } {
  const clean = params.token.trim();
  if (!clean) {
    throw new Error(`Token/API key for "${params.provider}" cannot be empty.`);
  }
  const profile = MULTI_PROVIDER_PROFILES[params.provider];
  return saveProviderCredential(
    {
      provider: params.provider,
      label: PROVIDER_DISPLAY_LABELS[params.provider],
      authMethod: params.authMethod ?? "api_key",
      accessToken: clean,
      baseUrl: params.baseUrl ?? profile.defaultBaseUrl,
      ...(params.accountLabel !== undefined ? { accountLabel: params.accountLabel } : {}),
      ...(params.orgName !== undefined ? { orgName: params.orgName } : {}),
      ...(params.plan !== undefined ? { plan: params.plan } : {}),
      ...(params.setActive !== undefined ? { setActive: params.setActive } : {})
    },
    params.env
  );
}

/**
 * Automatically refresh an expiring or expired OAuth 2.0 provider credential using its stored
 * `refreshToken` and `tokenEndpoint`. Updates `~/.omega/auth.json` atomically (`0600`).
 */
export async function refreshProviderTokenIfNeeded(params: {
  readonly provider: AuthProviderId;
  readonly force?: boolean;
  readonly leewayMs?: number;
  readonly env?: NodeJS.ProcessEnv;
  readonly fetchImpl?: typeof fetch;
}): Promise<{
  readonly refreshed: boolean;
  readonly credential?: StoredProviderCredential;
  readonly summary?: PublicProviderSummary;
  readonly reason?: string;
}> {
  const env = params.env ?? process.env;
  const cred = getProviderCredential(params.provider, env);
  if (!cred) {
    return { refreshed: false, reason: "not_connected" };
  }
  if (!cred.refreshToken || !cred.tokenEndpoint) {
    return { refreshed: false, credential: cred, reason: "no_refresh_token" };
  }

  const leewayMs = params.leewayMs ?? 60_000;
  const expiresMs = cred.expiresAt ? Date.parse(cred.expiresAt) : Number.POSITIVE_INFINITY;
  const needsRefresh = params.force === true || (Number.isFinite(expiresMs) && expiresMs - Date.now() <= leewayMs);
  if (!needsRefresh) {
    return { refreshed: false, credential: cred, reason: "still_valid" };
  }

  const fetchFn = tokenRequestFetch(params.fetchImpl ?? fetch);
  const body = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: cred.refreshToken,
    ...(cred.clientId ? { client_id: cred.clientId } : {})
  });
  const resp = await fetchFn(cred.tokenEndpoint, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      accept: "application/json"
    },
    body: body.toString()
  });
  const data = (await resp.json().catch(() => ({}))) as OAuthTokenResponse;
  const nextAccess = (data.access_token ?? "").trim();
  if (!resp.ok || !nextAccess) {
    throw new Error(
      `Token refresh failed for ${params.provider} (${resp.status}): ${data.error_description ?? data.error ?? "no access_token"}`
    );
  }

  const nextExpiresAt =
    typeof data.expires_in === "number" && data.expires_in > 0
      ? new Date(Date.now() + data.expires_in * 1000).toISOString()
      : cred.expiresAt;

  const saved = saveProviderCredential(
    {
      provider: cred.provider,
      label: cred.label,
      authMethod: cred.authMethod,
      accessToken: nextAccess,
      refreshToken:
        typeof data.refresh_token === "string" && data.refresh_token.trim().length > 0
          ? data.refresh_token.trim()
          : cred.refreshToken,
      ...(nextExpiresAt !== undefined ? { expiresAt: nextExpiresAt } : {}),
      tokenEndpoint: cred.tokenEndpoint,
      ...(cred.clientId !== undefined ? { clientId: cred.clientId } : {}),
      ...(cred.scopes !== undefined ? { scopes: cred.scopes } : {}),
      ...(cred.baseUrl !== undefined ? { baseUrl: cred.baseUrl } : {}),
      ...(cred.accountLabel !== undefined ? { accountLabel: cred.accountLabel } : {}),
      ...(cred.orgName !== undefined ? { orgName: cred.orgName } : {}),
      ...(cred.plan !== undefined ? { plan: cred.plan } : {}),
      setActive: false
    },
    env
  );

  const updatedCred = getProviderCredential(params.provider, env);
  return {
    refreshed: true,
    ...(updatedCred !== undefined ? { credential: updatedCred } : {}),
    summary: saved.summary
  };
}
import { tokenRequestFetch } from "../connect/token-request-fetch.js";

import { DEVICE_POLL_CODES, askDeviceServer, devicePollPause, isNoAnswer } from "../connect/device-poll.js";
import { ANSWER_RECEIVED_PAGE, callbackPage, NOT_SIGNED_IN_PAGE, OLD_SIGN_IN_PAGE } from "../connect/callback-pages.js";
