import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { generatePkce, safeStateEqual } from "../connect/oauth-flow.js";
import { RedactedSecret } from "../connect/redacted-secret.js";
import {
  appendMcpOAuthReceipt,
  canonicalMcpResource,
  compareAndSetMcpToken,
  assertMcpTokensCanBeSaved, createMcpTokenBinding,
  getMcpToken,
  removeMcpToken,
  setMcpToken,
  tokenFingerprint,
  type McpClientSecret,
  type McpClientSecretMethod,
  type McpOAuthReceipt,
  type McpTokenBinding,
  type McpTokenRecord
} from "./mcp-token-store.js";
import { ownField } from "../own-fields.js";

/**
 * W3-01 — the MCP OAuth 2.1 flow (protocol concern): `omega mcp login`/`logout`, token refresh, and
 * the mid-session 401 → `needs_reauth` classification the bridge consumes. Persistence (the 0600 token
 * store + audit receipts) lives in `mcp-token-store.ts`; this module orchestrates the handshake and
 * writes a receipt on every grant/refresh/revoke.
 *
 * MCP OAuth is a DISTINCT surface from model-subscription OAuth (`connect/oauth-flow.ts`, which
 * impersonates a first-party CLI): MCP servers speak plain OAuth 2.1 + PKCE against their own
 * authorization server. So this owns its own loopback handshake (Authorization Code + PKCE/S256,
 * RFC 8252) while REUSING the audited PKCE primitive (`generatePkce`) and the timing-safe state check
 * (`safeStateEqual`). Everything external is injectable (`fetch`, `openBrowser`, `readPaste`, `now`,
 * `driveCallback`) so the whole flow runs offline in tests with no real browser and no network.
 */

/** One MCP server's OAuth provider — resolved from its config entry (see resolveMcpOAuthProvider). */
export interface McpOAuthProvider {
  readonly authorizeUrl: string;
  readonly tokenUrl: string;
  readonly clientId: string;
  /** Only for a client that was registered with a secret (see mcp-oauth-discovery.ts). */
  readonly clientSecret?: McpClientSecret;
  readonly scopes: readonly string[];
  /** MCP resource indicator (RFC 8707) — the server's canonical URL, when known. */
  readonly resource?: string;
  /** A pinned exact loopback redirect; otherwise an OS-assigned port + `/callback` (RFC 8252). */
  readonly redirectUri?: string;
}

/** The `oauth` block a server config entry may carry (all fields optional but the four core ones are needed to login). */
export interface McpServerOAuthConfig {
  readonly authorizeUrl?: string;
  readonly tokenUrl?: string;
  readonly clientId?: string;
  /** Set when `clientId` was registered with a secret. The secret itself is in the 0600 token store, never here. */
  readonly clientAuth?: McpClientSecretMethod;
  readonly scopes?: readonly string[];
  readonly resource?: string;
  readonly redirectUri?: string;
}

/** The slice of a server entry this module needs to resolve a provider. */
export interface McpOAuthServerEntry {
  readonly name: string;
  readonly url?: string;
  readonly oauth?: McpServerOAuthConfig;
}

export class McpOAuthError extends Error {
  constructor(
    message: string,
    readonly status?: number
  ) {
    super(message);
    this.name = "McpOAuthError";
  }
}

/**
 * Resolve a login-ready provider from a server entry. v1 reads an explicit `oauth` block on the entry
 * (configured via `omega mcp add --oauth-*`); the four core fields must be present. Returns a reason
 * string when it cannot, so the CLI prints the exact fix. For a URL-only server, `omega mcp login` first runs
 * discovery + dynamic client registration (`mcp-oauth-discovery.ts`) and persists the resulting block. A client that was
 * registered with a secret (`clientAuth`) gets it from the token store of `env`.
 */
export function resolveMcpOAuthProvider(
  entry: McpOAuthServerEntry,
  env: NodeJS.ProcessEnv = process.env
): { readonly ok: true; readonly provider: McpOAuthProvider } | { readonly ok: false; readonly reason: string } {
  const cfg = entry.oauth;
  if (cfg?.authorizeUrl === undefined || cfg.tokenUrl === undefined || cfg.clientId === undefined) {
    return {
      ok: false,
      reason:
        `server "${entry.name}" has no OAuth configuration. Add one:\n` +
        `  omega mcp add ${wordToCopy(entry.name, "NAME")} --url <https://…> --oauth-authorize <URL> --oauth-token <URL> --oauth-client-id <ID> [--oauth-scope <s>]`
    };
  }
  const withSecret = ownField(cfg, "clientAuth") !== undefined;
  const clientSecret = withSecret ? storedMcpClientSecret(entry.name, cfg, env) : undefined;
  if (withSecret && clientSecret === undefined) {
    return { ok: false, reason: `the secret Omega got when it registered with "${entry.name}" is gone or expired. Register again: omega mcp login ${wordToCopy(entry.name, "NAME")}` };
  }
  return {
    ok: true,
    provider: {
      authorizeUrl: cfg.authorizeUrl,
      tokenUrl: cfg.tokenUrl,
      clientId: cfg.clientId,
      scopes: cfg.scopes ?? [],
      ...(cfg.resource !== undefined ? { resource: cfg.resource } : entry.url !== undefined ? { resource: entry.url } : {}),
      ...(cfg.redirectUri !== undefined ? { redirectUri: cfg.redirectUri } : {}),
      ...(clientSecret !== undefined ? { clientSecret } : {})
    }
  };
}

/** The stored secret of a client that was registered with one: undefined when it is gone, expired or another client's. */
export function storedMcpClientSecret(
  server: string, cfg: McpServerOAuthConfig, env: NodeJS.ProcessEnv = process.env, now: number = Date.now()
): McpClientSecret | undefined {
  const record = getMcpToken(server, env);
  const secret = record === undefined ? undefined : ownField(record, "clientSecret");
  if (record === undefined || secret === undefined || record.clientId !== cfg.clientId || record.tokenUrl !== cfg.tokenUrl) return undefined;
  return secret.expiresAt !== undefined && now >= secret.expiresAt ? undefined : secret;
}

/** Bind the actual transport resource, never an unrelated oauth.resource override. */
export function resolveMcpServerBinding(entry: McpOAuthServerEntry): McpTokenBinding | undefined {
  const cfg = entry.oauth;
  if (cfg === undefined || cfg === null || typeof cfg !== "object") return undefined;
  // The transport URL the entry itself holds; one only Object.prototype holds never becomes the bound resource.
  const resource = canonicalMcpResource(ownField(entry, "url"));
  if (resource === undefined || (cfg.resource !== undefined && canonicalMcpResource(cfg.resource) !== resource)) return undefined;
  return createMcpTokenBinding(resource, cfg.authorizeUrl, cfg.tokenUrl, cfg.clientId);
}

/** Build the authorize URL with PKCE + redirect params (+ MCP `resource` indicator when known). */
export function buildMcpAuthorizeUrl(
  provider: McpOAuthProvider,
  redirectUri: string,
  challenge: string,
  state: string
): string {
  const url = new URL(provider.authorizeUrl);
  url.searchParams.set("client_id", provider.clientId);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("redirect_uri", redirectUri);
  if (provider.scopes.length > 0) {
    url.searchParams.set("scope", provider.scopes.join(" "));
  }
  url.searchParams.set("state", state);
  url.searchParams.set("code_challenge", challenge);
  url.searchParams.set("code_challenge_method", "S256");
  if (provider.resource !== undefined) {
    url.searchParams.set("resource", provider.resource);
  }
  return url.toString();
}

interface TokenResponse {
  readonly accessToken: string;
  readonly refreshToken?: string;
  readonly expiresAt?: number;
  readonly scopes?: readonly string[];
}

async function safeText(response: Response, secretValues: readonly string[]): Promise<string> {
  // The request's own secret values, then secret shapes, are screened out before the cut (connect/token-error-body.ts);
  // a body that cannot be read gives a constant text.
  // Known values come from this request only (no stored or environment values are read here).
  return await screenedTokenErrorText(
    response, secretValues, 300);
}

function tokenResponseFrom(json: Record<string, unknown>, now: () => number): TokenResponse {
  const accessToken = typeof json.access_token === "string" ? json.access_token : undefined;
  if (accessToken === undefined) {
    throw new McpOAuthError("token response had no access_token.");
  }
  const refreshToken = typeof json.refresh_token === "string" ? json.refresh_token : undefined;
  const expiresIn = typeof json.expires_in === "number" ? json.expires_in : undefined;
  const scope = typeof json.scope === "string" ? json.scope.split(/\s+/).filter(Boolean) : undefined;
  return {
    accessToken,
    ...(refreshToken !== undefined ? { refreshToken } : {}),
    ...(expiresIn !== undefined ? { expiresAt: now() + expiresIn * 1000 } : {}),
    ...(scope !== undefined ? { scopes: scope } : {})
  };
}

/**
 * One POST to the token endpoint. A client that was registered with a secret sends it the way it was registered
 * (RFC 6749 section 2.3.1). A redirect is followed on the same host only, like every token request.
 */
async function postToTokenEndpoint(
  fetchImpl: typeof fetch,
  tokenUrl: string,
  body: URLSearchParams,
  clientSecret: McpClientSecret | undefined,
  signal?: AbortSignal
): Promise<{ readonly response: Response; readonly secretValues: readonly string[] }> {
  const headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded", accept: "application/json" };
  const secretValues: string[] = [];
  if (clientSecret !== undefined) {
    const secret = clientSecret.value.reveal();
    secretValues.push(secret);
    if (clientSecret.method === "client_secret_post") {
      body.set("client_secret", secret);
    } else {
      const pair = `${encodeURIComponent(body.get("client_id") ?? "")}:${encodeURIComponent(secret)}`;
      const basic = Buffer.from(pair, "utf8").toString("base64");
      secretValues.push(basic, encodeURIComponent(secret));
      // `client_id` stays in the body too: some servers read it only there, also when they gave a secret.
      headers.authorization = `Basic ${basic}`;
    }
  }
  const response = await tokenRequestFetch(fetchImpl)(tokenUrl, {
    method: "POST",
    headers,
    body: body.toString(),
    ...(signal !== undefined ? { signal } : {})
  });
  return { response, secretValues };
}

async function exchangeCode(opts: {
  readonly provider: McpOAuthProvider;
  readonly code: string;
  readonly verifier: string;
  readonly redirectUri: string;
  readonly fetch: typeof fetch;
  readonly now: () => number;
  readonly signal?: AbortSignal;
}): Promise<TokenResponse> {
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code: opts.code,
    client_id: opts.provider.clientId,
    redirect_uri: opts.redirectUri,
    code_verifier: opts.verifier,
    ...(opts.provider.resource !== undefined ? { resource: opts.provider.resource } : {})
  });
  const { response, secretValues } = await postToTokenEndpoint(opts.fetch, opts.provider.tokenUrl, body, opts.provider.clientSecret, opts.signal);
  if (!response.ok) {
    throw new McpOAuthError(`token exchange failed: ${response.status} ${await safeText(response, [opts.code, opts.verifier, ...secretValues])}`, response.status);
  }
  return tokenResponseFrom((await tokenResponseJson(response, () => new McpOAuthError("token exchange returned a response that is not JSON.", response.status))) as Record<string, unknown>, opts.now);
}

/** Start a one-shot loopback server bound to 127.0.0.1 (RFC 8252). */
async function startLoopback(host: string, port: number): Promise<{ server: Server; port: number }> {
  return await new Promise((resolve, reject) => {
    const server = createServer();
    server.on("error", reject);
    server.listen(port, host, () => {
      const address = server.address() as AddressInfo | null;
      if (address === null) {
        reject(new McpOAuthError("could not bind loopback server"));
        return;
      }
      resolve({ server, port: address.port });
    });
  });
}

/** What the page in the browser waits for: the code, and the answer it gets once the sign-in is kept or not. */
interface BrowserCallback {
  readonly code: string;
  readonly state: string;
  /** Answers the page that waits in the browser, and every later request for it. */
  readonly showPage: (signedIn: boolean) => void;
}

/**
 * Resolve when the browser brings a code back; reject on a refusal, a wrong or missing state or timeout. The page says
 * that nobody is signed in then; after a code it waits for {@link BrowserCallback.showPage}.
 */
function waitForCallback(server: Server, timeoutMs: number, callbackPath: string, expectedState: string, signal?: AbortSignal): Promise<BrowserCallback> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted === true) {
      reject(new McpOAuthError("OAuth login cancelled."));
      return;
    }
    // More than one when the browser asks for the page again; one that comes after the answer gets the same answer.
    const waiting: ServerResponse[] = [];
    let shown: boolean | undefined;
    const answer = (signedIn: boolean, pages: readonly ServerResponse[]): void => {
      const heading = signedIn ? "MCP server authorized." : "Not signed in. This MCP server was not authorized.";
      for (const page of pages) {
        page.writeHead(signedIn ? 200 : 400, { "content-type": "text/html", connection: "close" });
        page.end(`<html><body><h3>${heading}</h3><p>You can close this tab and return to your terminal.</p></body></html>`);
      }
    };
    const showPage = (signedIn: boolean): void => {
      shown = signedIn;
      answer(signedIn, waiting.splice(0));
    };
    let settled = false;
    const cleanup = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };
    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      showPage(false);
      reject(new McpOAuthError("OAuth login cancelled."));
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      showPage(false);
      reject(new McpOAuthError(`timed out waiting for the browser callback after ${Math.round(timeoutMs / 1000)}s.`));
    }, timeoutMs);
    signal?.addEventListener("abort", onAbort, { once: true });
    server.on("request", (req, res) => {
      const url = URL.parse(req.url ?? "/", "http://127.0.0.1");
      if (url?.pathname !== callbackPath) {
        res.writeHead(url === null ? 400 : 404);
        res.end();
        return;
      }
      if (shown !== undefined) {
        answer(shown, [res]);
        return;
      }
      const code = url.searchParams.get("code") ?? "";
      const state = url.searchParams.get("state") ?? "";
      const failure = (state || code) && !safeStateEqual(state, expectedState)
        ? new McpOAuthError("state mismatch — possible CSRF; aborting.")
        : authorizationRefusal(url.searchParams) ?? (!code ? new McpOAuthError("callback had no authorization code.") : undefined);
      if (settled) {
        if (failure !== undefined) answer(false, [res]);
        else waiting.push(res);
        return;
      }
      settled = true;
      cleanup();
      if (failure !== undefined) {
        answer(false, [res]);
        // Not the person's own page when a good code is at work already.
        if (waiting.length === 0) shown = false;
        reject(failure);
        return;
      }
      waiting.push(res);
      resolve({ code, state, showPage });
    });
  });
}

export interface McpLoginOptions {
  readonly server: string;
  readonly provider: McpOAuthProvider;
  /** headless/no-browser: print the URL and read the pasted redirect URL or code instead of a loopback. */
  readonly paste?: boolean;
  readonly env?: NodeJS.ProcessEnv;
  readonly fetch?: typeof fetch;
  readonly now?: () => number;
  readonly openBrowser?: (url: string) => void | Promise<void>;
  readonly log?: (line: string) => void;
  readonly host?: string;
  readonly timeoutMs?: number;
  /** Paste-mode: read the redirect URL (or bare code) the user pasted back. */
  readonly readPaste?: (prompt: string) => Promise<string>;
  /** Loopback test seam: drive the callback directly instead of opening a real browser. */
  readonly driveCallback?: (authorizeUrl: string, redirectUri: string) => { code?: string; state?: string };
  /** Runs once the server gave a token and before it is stored. When it throws, nothing is stored and nobody is signed in. */
  readonly beforeSave?: () => void;
  /** Cancels the loopback callback wait and token exchange immediately (e.g. on sign-out). */
  readonly signal?: AbortSignal;
}

export interface McpLoginResult {
  readonly server: string;
  readonly record: McpTokenRecord;
  readonly receipt: McpOAuthReceipt;
  readonly scopes: readonly string[];
}

/**
 * Run the OAuth login for a server, persist the token (0600), and write a `grant` receipt.
 * Default path: loopback (Authorization Code + PKCE). `paste: true` (headless) prints the authorize
 * URL and reads back the pasted redirect URL/code — the fallback for boxes with no reachable browser.
 */
export async function loginMcpServer(options: McpLoginOptions): Promise<McpLoginResult> {
  // Bind to the provider used for this exchange, not a caller mutation during an await.
  options = { ...options, provider: { ...options.provider, scopes: [...options.provider.scopes] } };
  const env = options.env ?? process.env;
  const fetchImpl = options.fetch ?? fetch;
  const now = options.now ?? (() => Date.now());
  const log = options.log ?? (() => undefined);
  const host = options.host ?? "127.0.0.1";
  const pkce = generatePkce();

  const keep = (token: TokenResponse): McpLoginResult => {
    const binding = createMcpTokenBinding(
      options.provider.resource, options.provider.authorizeUrl, options.provider.tokenUrl, options.provider.clientId
    );
    const record: McpTokenRecord = {
      server: options.server,
      ...(binding !== undefined ? { binding } : {}),
      accessToken: new RedactedSecret(token.accessToken, `mcp-oauth:${options.server}`),
      ...(token.refreshToken !== undefined
        ? { refreshToken: new RedactedSecret(token.refreshToken, `mcp-oauth-refresh:${options.server}`) }
        : {}),
      ...(token.expiresAt !== undefined ? { expiresAt: token.expiresAt } : {}),
      ...(token.scopes !== undefined ? { scopes: token.scopes } : options.provider.scopes.length > 0 ? { scopes: options.provider.scopes } : {}),
      tokenUrl: options.provider.tokenUrl,
      clientId: options.provider.clientId,
      ...(options.provider.clientSecret !== undefined ? { clientSecret: options.provider.clientSecret } : {}),
      updatedAt: new Date(now()).toISOString(),
      source: "login"
    };
    if (options.signal?.aborted === true) {
      throw new McpOAuthError("OAuth login cancelled.");
    }
    options.beforeSave?.();
    const saved = setMcpToken(record, env);
    const receipt = appendMcpOAuthReceipt({
      event: "grant",
      server: options.server,
      ...(record.scopes !== undefined ? { scopes: record.scopes } : {}),
      tokenFingerprint: tokenFingerprint(token.accessToken),
      now: () => new Date(now()),
      env
    });
    return { server: options.server, record: saved, receipt, scopes: record.scopes ?? [] };
  };
  const run = { ...options, env, fetch: fetchImpl, now, log, host, pkce, keep };
  return options.paste === true ? await runPasteLogin(run) : await runLoopbackLogin(run);
}

interface RunLoginInternal extends McpLoginOptions {
  readonly env: NodeJS.ProcessEnv;
  readonly fetch: typeof fetch;
  readonly now: () => number;
  readonly log: (line: string) => void;
  readonly host: string;
  readonly pkce: { readonly verifier: string; readonly challenge: string; readonly state: string };
  /** Stores what the server gave; the page in the browser is answered after it. */
  readonly keep: (token: TokenResponse) => McpLoginResult;
}

async function runLoopbackLogin(o: RunLoginInternal): Promise<McpLoginResult> {
  if (o.signal?.aborted === true) {
    throw new McpOAuthError("OAuth login cancelled.");
  }
  const fixed = o.provider.redirectUri !== undefined ? new URL(o.provider.redirectUri) : undefined;
  const bindPort = fixed !== undefined ? Number(fixed.port) : 0;
  const callbackPath = fixed?.pathname ?? "/callback";
  const { server, port } = await startLoopback(o.host, bindPort);
  const redirectUri = fixed?.toString() ?? `http://${o.host}:${port}/callback`;
  const authorizeUrl = buildMcpAuthorizeUrl(o.provider, redirectUri, o.pkce.challenge, o.pkce.state);
  let callback: Partial<BrowserCallback> | undefined;
  let signedIn = false;
  try {
    o.log(`Opening your browser to authorize "${o.server}". If it doesn't open, paste this URL:\n  ${authorizeUrl}\n`);
    await o.openBrowser?.(authorizeUrl);
    callback = o.driveCallback
      ? o.driveCallback(authorizeUrl, redirectUri)
      : await waitForCallback(server, o.timeoutMs ?? 300_000, callbackPath, o.pkce.state, o.signal);
    const { code, state } = callback;
    if (!code) {
      throw new McpOAuthError("authorization was not completed (no code).");
    }
    if (!state || !safeStateEqual(state, o.pkce.state)) {
      throw new McpOAuthError("state mismatch — possible CSRF; aborting.");
    }
    const result = o.keep(await exchangeCode({ provider: o.provider, code, verifier: o.pkce.verifier, redirectUri, fetch: o.fetch, now: o.now, ...(o.signal !== undefined ? { signal: o.signal } : {}) }));
    signedIn = true;
    return result;
  } finally {
    callback?.showPage?.(signedIn);
    server.close();
    if (Boolean(o.signal?.aborted)) {
      server.closeAllConnections();
    } else {
      // A browser may keep a connection open that asks for nothing: give a late request its answer, then let go of it.
      setTimeout(() => server.closeAllConnections(), 1_000).unref();
    }
  }
}

async function runPasteLogin(o: RunLoginInternal): Promise<McpLoginResult> {
  const redirectUri = o.provider.redirectUri ?? "urn:ietf:wg:oauth:2.0:oob";
  const authorizeUrl = buildMcpAuthorizeUrl(o.provider, redirectUri, o.pkce.challenge, o.pkce.state);
  o.log(`Open this URL in any browser to authorize "${o.server}", then paste the code (or the full redirect URL) back:\n  ${authorizeUrl}\n`);
  if (o.readPaste === undefined) {
    throw new McpOAuthError("paste-mode login needs a reader for the pasted code (no interactive input available).");
  }
  const pasted = (await o.readPaste("Paste the authorization code or redirect URL: ")).trim();
  const { code, state } = extractCodeFromPaste(pasted);
  const refusal = code === undefined ? authorizationRefusal(pastedRedirectParams(pasted)) : undefined;
  if (refusal !== undefined) throw refusal;
  if (!code) {
    throw new McpOAuthError("no authorization code found in the pasted value.");
  }
  // A bare pasted code carries no state to check; only enforce state when a full redirect URL was pasted.
  if (state !== undefined && !safeStateEqual(state, o.pkce.state)) {
    throw new McpOAuthError("state mismatch — possible CSRF; aborting.");
  }
  return o.keep(await exchangeCode({ provider: o.provider, code, verifier: o.pkce.verifier, redirectUri, fetch: o.fetch, now: o.now }));
}

/** Pull `code` (+ optional `state`) from either a full redirect URL or a bare code the user pasted. */
export function extractCodeFromPaste(pasted: string): { code?: string; state?: string } {
  const value = pasted.trim();
  if (value.length === 0) {
    return {};
  }
  if (value.includes("://") || value.startsWith("?") || value.includes("code=")) {
    const params = pastedRedirectParams(value);
    const code = params?.get("code") ?? undefined;
    const state = params?.get("state") ?? undefined;
    return { ...(code !== undefined ? { code } : {}), ...(state !== undefined ? { state } : {}) };
  }
  return { code: value };
}

/** The query of a pasted redirect URL, or of its `?…` part alone; undefined when it is no URL. */
function pastedRedirectParams(value: string): URLSearchParams | undefined {
  try {
    return (value.startsWith("?") ? new URL(`http://x${value}`) : new URL(value)).searchParams;
  } catch {
    return undefined;
  }
}

/** The redirect of a sign-in that did not happen carries `error` in place of a code (RFC 6749 section 4.1.2.1). */
function authorizationRefusal(params: URLSearchParams | undefined): McpOAuthError | undefined {
  const error = params?.get("error");
  if (error === null || error === undefined) return undefined;
  if (error === "access_denied") {
    return new McpOAuthError("the access was refused in the browser, so nobody is signed in. Run it again and allow the access to sign in.");
  }
  const code = /^[\w.-]{1,64}$/.test(error) ? error : "an error";
  const why = sanitizedTerminalText(params?.get("error_description") ?? "").replace(/\s+/g, " ").trim();
  return new McpOAuthError(`the sign-in page answered ${code}, so nobody is signed in.${why === "" ? "" : ` It said: ${cutMasked(maskEchoedValue(why), 200)}`}`);
}

/** Internal control result: deliberately no new user-facing error text. */
export class McpRefreshSupersededError extends McpOAuthError {
  readonly code = "MCP_REFRESH_SUPERSEDED";
  constructor() { super(""); }
}

export interface McpRefreshResult {
  readonly server: string;
  readonly record: McpTokenRecord;
  readonly receipt: McpOAuthReceipt;
}

/**
 * Refresh a server's access token using its stored refresh token (no config needed — `tokenUrl` +
 * `clientId` were captured at login). Persists the rotated token and writes a `refresh` receipt.
 * Throws {@link McpOAuthError} when there is no stored refresh token or the grant is rejected.
 * `signal` cancels the token request, which also gives up after `timeoutMs` (default 30 s).
 */
export async function refreshMcpServerToken(options: {
  readonly server: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly fetch?: typeof fetch;
  readonly now?: () => number;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}): Promise<McpRefreshResult> {
  const env = options.env ?? process.env;
  const fetchImpl = options.fetch ?? fetch;
  const now = options.now ?? (() => Date.now());
  const existing = getMcpToken(options.server, env);
  if (existing === undefined || existing.refreshToken === undefined) {
    throw new McpOAuthError(`no refresh token stored for "${options.server}" — run: omega mcp login ${wordToCopy(options.server, "NAME")}`);
  }
  // The decoder validates canonical bindings and positive safe-integer generations.
  // Reject legacy/partial or internally inconsistent identity before revealing a refresh token.
  // The record's own binding only: a legacy record holds none, whatever Object.prototype holds.
  const binding = ownField(existing, "binding");
  if (existing.generation === undefined || binding === undefined ||
      existing.clientId !== binding.clientId ||
      canonicalMcpResource(existing.tokenUrl) !== binding.tokenUrl) {
    throw new McpOAuthError("Unauthorized", 401);
  }
  const body = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: existing.refreshToken.reveal(),
    client_id: existing.clientId,
    resource: binding.resource
  });
  assertMcpTokensCanBeSaved(env); // Windows: a refresh token that works once is not spent when nothing can be saved.
  const deadline = AbortSignal.timeout(options.timeoutMs ?? 30_000);
  const signal = options.signal !== undefined ? AbortSignal.any([options.signal, deadline]) : deadline;
  const clientSecret = ownField(existing, "clientSecret");
  const { response, secretValues } = await postToTokenEndpoint(fetchImpl, existing.tokenUrl, body, clientSecret, signal);
  if (!response.ok) {
    // invalid_grant ⇒ the session is dead; the caller must re-login (never a silent stale retry).
    throw new McpOAuthError(`token refresh failed: ${response.status} ${await safeText(response, [body.get("refresh_token") ?? "", ...secretValues])}`, response.status);
  }
  const token = tokenResponseFrom((await tokenResponseJson(response, () => new McpOAuthError("token refresh returned a response that is not JSON.", response.status))) as Record<string, unknown>, now);
  const record: McpTokenRecord = {
    server: options.server,
    binding,
    accessToken: new RedactedSecret(token.accessToken, `mcp-oauth:${options.server}`),
    // Rotating refresh tokens are honored; a non-rotating provider keeps the prior refresh token.
    refreshToken: token.refreshToken !== undefined
      ? new RedactedSecret(token.refreshToken, `mcp-oauth-refresh:${options.server}`)
      : existing.refreshToken,
    ...(token.expiresAt !== undefined ? { expiresAt: token.expiresAt } : {}),
    ...(token.scopes !== undefined ? { scopes: token.scopes } : existing.scopes !== undefined ? { scopes: existing.scopes } : {}),
    tokenUrl: existing.tokenUrl,
    clientId: existing.clientId,
    ...(clientSecret !== undefined ? { clientSecret } : {}),
    updatedAt: new Date(now()).toISOString(),
    source: "refresh"
  };
  const saved = compareAndSetMcpToken(record, existing, env);
  if (!saved.ok) throw new McpRefreshSupersededError();
  const receipt = appendMcpOAuthReceipt({
    event: "refresh",
    server: options.server,
    ...(record.scopes !== undefined ? { scopes: record.scopes } : {}),
    tokenFingerprint: tokenFingerprint(token.accessToken),
    now: () => new Date(now()),
    env
  });
  return { server: options.server, record: saved.record, receipt };
}

export interface McpLogoutResult {
  readonly server: string;
  readonly removed: boolean;
  readonly receipt?: McpOAuthReceipt;
}

/** Revoke a server's stored token (delete it) and write a `revoke` receipt when one existed. */
export function logoutMcpServer(server: string, env: NodeJS.ProcessEnv = process.env, now: () => Date = () => new Date()): McpLogoutResult {
  assertMcpTokensCanBeSaved(env); // Windows: the login is not removed when its receipt cannot be written.
  const removed = removeMcpToken(server, env);
  if (!removed) {
    return { server, removed: false };
  }
  const receipt = appendMcpOAuthReceipt({ event: "revoke", server, now, env });
  return { server, removed: true, receipt };
}

/** The success receipt line for `omega mcp login` — every claim is mechanically true. */
export function mcpLoginReceiptLine(result: McpLoginResult): string {
  const scopes = result.scopes.length > 0 ? ` (scopes: ${result.scopes.join(", ")})` : "";
  return (
    `✓ logged in to MCP "${result.server}"${scopes} — token stored ${process.platform === "win32" ? "so that only you and the administrators can read it" : "0600"}, grant receipt ${result.receipt.entryId}. ` +
    `It loads on the next 'omega chat', or run /mcp reconnect ${result.server} now.`
  );
}

/** The receipt line for `omega mcp logout` (revoked, or nothing-to-revoke). */
export function mcpLogoutReceiptLine(result: McpLogoutResult): string {
  return result.removed && result.receipt !== undefined
    ? `✓ logged out of MCP "${result.server}" — token removed, revoke receipt ${result.receipt.entryId}.`
    : `No stored login for MCP "${result.server}" — nothing to revoke.`;
}

// ---------------------------------------------------------------------------
// Mid-session 401 → needs_reauth (consumed by mcp-bridge.ts)
// ---------------------------------------------------------------------------

/**
 * True when a bridged-tool error is an authentication failure that a re-login fixes (401, or an
 * explicit OAuth token-invalid signal). Deliberately NARROW — a 403 (permission/scope denial the
 * user cannot fix by re-auth) is NOT treated as needs-reauth, to avoid a re-login prompt loop.
 */
export function classifyMcpReauth(error: unknown): boolean {
  const message = (error instanceof Error ? error.message : String(error)).toLowerCase();
  if (/\b401\b/.test(message) || message.includes("unauthorized")) {
    return true;
  }
  return (
    message.includes("invalid_token") ||
    message.includes("invalid token") ||
    message.includes("token expired") ||
    message.includes("token_expired") ||
    message.includes("invalid_grant") ||
    message.includes("insufficient_scope") ||
    message.includes("www-authenticate")
  );
}

/** The structured tool result a bridged tool returns on a 401 — the model reads it and stops retrying. */
export function buildMcpNeedsReauthResult(server: string, detail?: string): {
  readonly status: "needs_reauth";
  readonly server: string;
  readonly message: string;
  readonly action: string;
  readonly retryable: false;
  readonly detail?: string;
} {
  return {
    status: "needs_reauth",
    server,
    message: `MCP server "${server}" rejected the request — its authorization expired or was revoked. Do NOT retry; the operator must re-authenticate.`,
    action: `omega mcp login ${wordToCopy(server, "NAME")}`,
    retryable: false,
    ...(detail !== undefined && detail.length > 0 ? { detail: detail.slice(0, 200) } : {})
  };
}

/** What the full-screen chat says when a connected tool wants a new sign-in in the middle of a chat. Down opens its list. */
export function formatMcpReauthNote(server: string): string {
  return `${server.charAt(0).toUpperCase()}${server.slice(1)} wants you to sign in again. Press Down, then Enter: your browser opens.`;
}

// Token endpoint error bodies are screened before the cut. Imported last (hoisted) so the lines above keep their numbers.
import { screenedTokenErrorText, tokenResponseJson } from "../connect/token-error-body.js";
import { tokenRequestFetch } from "../connect/token-request-fetch.js";
import { cutMasked, maskEchoedValue, sanitizedTerminalText } from "../environment-variable-name.js";
import { wordToCopy } from "../copy-line.js";
