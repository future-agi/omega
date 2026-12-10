import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type Server } from "node:http";
import { AddressInfo } from "node:net";
import { RedactedSecret } from "./redacted-secret.js";
import type { ConnectOAuthProviderConfig } from "./providers.js";

/**
 * Generic OAuth 2.0 Authorization Code + PKCE (S256) flow with a localhost loopback redirect —
 * RFC 8252 "OAuth for Native Apps". Used for the OpenAI (ChatGPT) subscription login only. The flow:
 *   1. generate a high-entropy code_verifier + S256 code_challenge + random state;
 *   2. start a one-shot http server bound to 127.0.0.1 on an OS-assigned port (listen(0));
 *   3. open the system browser to the authorize URL (also print it as a paste fallback);
 *   4. on the callback, validate state (timing-safe), capture ?code=;
 *   5. exchange code + code_verifier at the token endpoint;
 *   6. close the server, return tokens wrapped as RedactedSecrets.
 *
 * Everything external is injectable (`openBrowser`, `fetch`, `now`) so the whole flow runs offline in
 * tests against a mock authorization server with no real browser and no network.
 */

export interface OAuthTokenResult {
  readonly accessToken: RedactedSecret;
  readonly refreshToken?: RedactedSecret;
  /** Absolute expiry (ms epoch), derived from the token response `expires_in`. */
  readonly expiresAt?: number;
  readonly scopes?: readonly string[];
  /**
   * ChatGPT/Codex account id, parsed from the OAuth `id_token` JWT claims. The ChatGPT backend
   * (chatgpt.com/backend-api) requires it as the `chatgpt-account-id` header. Non-secret (an opaque
   * account identifier); undefined for providers that don't issue it (e.g. Anthropic).
   */
  readonly accountId?: string;
}

/**
 * Extract the ChatGPT account id from an OAuth `id_token` (a JWT). Codex reads it from the nested
 * `https://api.openai.com/auth` claim. Defensive: any malformed token / missing claim returns
 * undefined (the caller proceeds without the header). Reverse-engineered + undocumented — validate
 * against a real token before trusting end-to-end.
 */
export function parseChatGptAccountId(idToken: string | undefined): string | undefined {
  if (typeof idToken !== "string") {
    return undefined;
  }
  const parts = idToken.split(".");
  if (parts.length < 2 || parts[1] === undefined) {
    return undefined;
  }
  try {
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")) as Record<string, unknown>;
    const auth = payload["https://api.openai.com/auth"];
    if (auth !== null && typeof auth === "object") {
      const accountId = (auth as Record<string, unknown>).chatgpt_account_id;
      if (typeof accountId === "string" && accountId.length > 0) {
        return accountId;
      }
    }
    const direct = payload.chatgpt_account_id;
    return typeof direct === "string" && direct.length > 0 ? direct : undefined;
  } catch {
    return undefined;
  }
}

export interface RunOAuthLoginOptions {
  readonly provider: ConnectOAuthProviderConfig;
  /** Opens the system browser to the authorize URL. Tests inject a no-op (or a driver that calls back). */
  readonly openBrowser?: (url: string) => void | Promise<void>;
  /** Injected for tests; defaults to global fetch. */
  readonly fetch?: typeof fetch;
  /** Injected for tests; defaults to Date.now via performance — pass a fixed value for determinism. */
  readonly now?: () => number;
  /** Write progress/paste-URL to the user. */
  readonly log?: (line: string) => void;
  /** Loopback bind host (always 127.0.0.1 literal per RFC 8252; overridable only for tests). */
  readonly host?: string;
  /** Milliseconds to wait for the browser callback before giving up. */
  readonly timeoutMs?: number;
  /** Test seam: instead of opening a browser + waiting, drive the callback directly with this code/state. */
  readonly autoCallback?: (authorizeUrl: string, redirectUri: string) => { code?: string; state?: string };
}

/** PKCE material for one login attempt. */
interface PkceMaterial {
  readonly verifier: string;
  readonly challenge: string;
  readonly state: string;
}

/** Generate PKCE verifier/challenge (S256) + a CSRF state, all base64url. */
export function generatePkce(): PkceMaterial {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const state = randomBytes(32).toString("base64url");
  return { verifier, challenge, state };
}

/** Build the authorize URL with all PKCE + redirect params. */
export function buildAuthorizeUrl(
  provider: ConnectOAuthProviderConfig,
  redirectUri: string,
  pkce: PkceMaterial
): string {
  const url = new URL(provider.authorizeUrl);
  url.searchParams.set("client_id", provider.clientId);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("scope", provider.scopes.join(" "));
  url.searchParams.set("state", pkce.state);
  url.searchParams.set("code_challenge", pkce.challenge);
  url.searchParams.set("code_challenge_method", "S256");
  return url.toString();
}

/** Timing-safe equality for state validation (length-guarded). */
export function safeStateEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ab.length !== bb.length) {
    return false;
  }
  return timingSafeEqual(ab, bb);
}

/** Exchange an authorization code for tokens at the provider's token endpoint. */
export async function exchangeCodeForTokens(options: {
  readonly provider: ConnectOAuthProviderConfig;
  readonly code: string;
  readonly verifier: string;
  readonly redirectUri: string;
  readonly fetch: typeof fetch;
  readonly now: () => number;
}): Promise<OAuthTokenResult> {
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code: options.code,
    client_id: options.provider.clientId,
    redirect_uri: options.redirectUri,
    code_verifier: options.verifier
  });
  const response = await options.fetch(options.provider.tokenUrl, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: body.toString()
  });
  if (!response.ok) {
    const detail = await safeText(response, [options.code, options.verifier]);
    throw new OAuthError(`token exchange failed: ${response.status} ${detail}`, response.status);
  }
  const json = (await tokenResponseJson(response, () => new OAuthError("token exchange returned a response that is not JSON.", response.status))) as Record<string, unknown>;
  return tokenResultFromResponse(json, options.now);
}

/** Refresh an OAuth token (rotating refresh tokens are persisted by the caller, atomically). */
export async function refreshTokens(options: {
  readonly provider: ConnectOAuthProviderConfig;
  readonly refreshToken: string;
  readonly fetch: typeof fetch;
  readonly now: () => number;
  readonly signal?: AbortSignal;
}): Promise<OAuthTokenResult> {
  options.signal?.throwIfAborted();
  const body = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: options.refreshToken,
    client_id: options.provider.clientId
  });
  const response = await options.fetch(options.provider.tokenUrl, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: body.toString(),
    ...(options.signal !== undefined ? { signal: options.signal } : {})
  });
  if (!response.ok) {
    const detail = await safeText(response, [options.refreshToken]);
    // invalid_grant ⇒ the session is dead; the caller must re-login (never a silent stale retry).
    throw new OAuthError(`token refresh failed: ${response.status} ${detail}`, response.status);
  }
  const json = (await tokenResponseJson(response, () => new OAuthError("token refresh returned a response that is not JSON.", response.status))) as Record<string, unknown>;
  return tokenResultFromResponse(json, options.now);
}

/** Run the full loopback login and return tokens. Throws OAuthError on failure (incl. timeout/403). */
export async function runOAuthLogin(options: RunOAuthLoginOptions): Promise<OAuthTokenResult> {
  const fetchImpl = options.fetch ?? fetch;
  const now = options.now ?? (() => epochNow());
  const host = options.host ?? "127.0.0.1";
  const log = options.log ?? (() => undefined);
  const pkce = generatePkce();

  // A provider may pin the EXACT redirect its OAuth client is registered with (fixed port+path, e.g.
  // Codex's http://localhost:1455/auth/callback); otherwise an OS-assigned port + /callback (RFC 8252).
  // A pinned port already in use surfaces as a bind error.
  const fixed = options.provider.redirectUri !== undefined ? new URL(options.provider.redirectUri) : undefined;
  // IMPORTANT: bind the IPv4 loopback (127.0.0.1), NOT the redirect URL's hostname. A pinned redirect
  // says `localhost`, but binding "localhost" can resolve to IPv6 ::1 while the browser connects to
  // IPv4 127.0.0.1 → ECONNREFUSED. The redirect_uri host (what OpenAI validates) stays as registered;
  // only the bind target is forced to 127.0.0.1, which "localhost" resolves to in browsers.
  const bindHost = host;
  const bindPort = fixed !== undefined ? Number(fixed.port) : 0;
  const callbackPath = fixed?.pathname ?? "/callback";
  const { server, port } = await startLoopbackServer(bindHost, bindPort);
  const redirectUri = fixed?.toString() ?? `http://${host}:${port}/callback`;
  const authorizeUrl = buildAuthorizeUrl(options.provider, redirectUri, pkce);

  try {
    // Always open the browser + print the paste-fallback URL first (the smooth path). The
    // `autoCallback` test seam then drives the callback directly instead of waiting on a real browser.
    log(`Opening your browser to authorize. If it doesn't open, paste this URL:\n  ${authorizeUrl}\n`);
    await options.openBrowser?.(authorizeUrl);

    const { code, state } = options.autoCallback
      ? options.autoCallback(authorizeUrl, redirectUri)
      : await waitForCallback(server, options.timeoutMs ?? 300_000, callbackPath);
    if (!code) {
      throw new OAuthError("authorization was not completed (no code).");
    }
    if (!state || !safeStateEqual(state, pkce.state)) {
      throw new OAuthError("state mismatch — possible CSRF; aborting.");
    }
    return await exchangeCodeForTokens({
      provider: options.provider,
      code,
      verifier: pkce.verifier,
      redirectUri,
      fetch: fetchImpl,
      now
    });
  } finally {
    server.close();
  }
}

/** Error carrying an optional HTTP status (e.g. 403 region-gate for OpenAI). */
export class OAuthError extends Error {
  constructor(
    message: string,
    readonly status?: number
  ) {
    super(message);
    this.name = "OAuthError";
  }
}

function tokenResultFromResponse(json: Record<string, unknown>, now: () => number): OAuthTokenResult {
  const accessToken = typeof json.access_token === "string" ? json.access_token : undefined;
  if (accessToken === undefined) {
    throw new OAuthError("token response had no access_token.");
  }
  const refreshToken = typeof json.refresh_token === "string" ? json.refresh_token : undefined;
  const expiresIn = typeof json.expires_in === "number" ? json.expires_in : undefined;
  const scope = typeof json.scope === "string" ? json.scope.split(/\s+/).filter(Boolean) : undefined;
  const accountId = parseChatGptAccountId(typeof json.id_token === "string" ? json.id_token : undefined);
  return {
    accessToken: new RedactedSecret(accessToken, "oauth-access"),
    ...(refreshToken !== undefined ? { refreshToken: new RedactedSecret(refreshToken, "oauth-refresh") } : {}),
    ...(expiresIn !== undefined ? { expiresAt: now() + expiresIn * 1000 } : {}),
    ...(scope !== undefined ? { scopes: scope } : {}),
    ...(accountId !== undefined ? { accountId } : {})
  };
}

/**
 * Start a one-shot loopback server bound to `host`. `port` 0 = OS-assigned (RFC 8252 §8.3); a fixed
 * port is used when the provider pins an exact redirect (e.g. Codex's 1455) — a bind error there means
 * the port is already taken (e.g. the official CLI is mid-login), surfaced to the caller.
 */
async function startLoopbackServer(host: string, port = 0): Promise<{ server: Server; port: number }> {
  return await new Promise((resolve, reject) => {
    const server = createServer();
    server.on("error", reject);
    server.listen(port, host, () => {
      const address = server.address() as AddressInfo | null;
      if (address === null) {
        reject(new OAuthError("could not bind loopback server"));
        return;
      }
      resolve({ server, port: address.port });
    });
  });
}

/** Resolve when the browser hits the callback path; reject on timeout. Writes a "close this tab" page. */
function waitForCallback(server: Server, timeoutMs: number, callbackPath = "/callback"): Promise<{ code: string; state: string }> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new OAuthError(`timed out waiting for the browser callback after ${Math.round(timeoutMs / 1000)}s.`));
    }, timeoutMs);
    server.on("request", (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname !== callbackPath) {
        res.writeHead(404);
        res.end();
        return;
      }
      const code = url.searchParams.get("code") ?? "";
      const state = url.searchParams.get("state") ?? "";
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<html><body><h3>Omega is connected.</h3><p>You can close this tab and return to your terminal.</p></body></html>");
      clearTimeout(timer);
      if (!code) {
        reject(new OAuthError("callback had no authorization code."));
        return;
      }
      resolve({ code, state });
    });
  });
}

async function safeText(response: Response, secretValues: readonly string[]): Promise<string> {
  // The request's own secret values, then secret shapes, are screened out before the cut (token-error-body.ts);
  // a body that cannot be read gives a constant text.
  // Known values come from this request only (no stored or environment values are read here).
  return await screenedTokenErrorText(
    response, secretValues, 500);
}

/** Epoch ms without Date.now in a way that's still injectable in tests (real path uses Date). */
function epochNow(): number {
  return new Date().getTime();
}

// Token endpoint error bodies are screened, then cut for display. Imported last (hoisted) so the lines above keep their numbers.
import { screenedTokenErrorText, tokenResponseJson } from "./token-error-body.js";
