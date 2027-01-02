/**
 * In-memory auto-attachment of the signed-in Future AGI MCP Gateway (`${gatewayUrl}/mcp`),
 * unified gateway access guard, connected-apps discovery from `GET /v1/key`,
 * account-bound OAuth 2.1 fallback isolation, and sign-out cleanup.
 *
 * Security invariants:
 *  - Access tokens are resolved strictly in memory from `~/.omega/auth.json` (`0600`) or
 *    `~/.omega/mcp-tokens.json` (`0600`) and NEVER written into `~/.omega/config.json`.
 *  - Managed `"futureagi"` OAuth tokens are bound to `(gatewayOrigin, userId, orgId)` via a
 *    `0600` sidecar record; signing out or switching accounts invalidates and removes them.
 *  - Explicit user-configured `"futureagi"` MCP server entries always win over auto-attach.
 *  - One shared guard (`canUseFutureAgiGatewayMcp`) governs auto-attach, `search_connectors`,
 *    and `/connect`, enforcing opt-out (`config.gateway.autoAttachMcp === false` or
 *    `OMEGA_AUTO_ATTACH_MCP=0`), managed MCP policy/denylist, benchmark isolation, and
 *    `--local-only` for non-loopback gateways.
 */
import { mcpHttpErrorDetails } from "@omega/core";
import { tokenRequestFetch } from "../connect/token-request-fetch.js";
import {
  loadGatewayAuth,
  normalizeGatewayUrl,
  type StoredGatewayAuth,
} from "../gateway-auth-store.js";
import { ownField } from "../own-fields.js";
import type { ChatConfig, ChatMcpServerConfig } from "./config.js";
import { localOnlyChatEnabled } from "./durable-turn.js";
import { filterMcpServersByManagedPolicy, loadManagedSettings } from "./managed-settings.js";
import { discoverMcpOAuthConfig, parseBearerChallenge } from "./mcp-oauth-discovery.js";
import { loginMcpServer, resolveMcpOAuthProvider, type McpLoginOptions } from "./mcp-oauth.js";
import {
  canonicalMcpResource,
  cleanupFutureAgiMcpTokenFiles,
  resolveFutureAgiMcpOAuthOwnerPath,
  getMcpBearerToken,
  getMcpToken,
  removeMcpToken,
  type McpTokenBinding,
} from "./mcp-token-store.js";
import { readPrivateFile, writePrivateFileAtomic } from "./private-file-write.js";

/** Canonical server name for the auto-attached Future AGI MCP Gateway. */
export const FUTUREAGI_MCP_SERVER_NAME = "futureagi";

/** Env variable to opt out of auto-attaching Future AGI MCP (`0`, `false`, `off`, `no`). */
export const OMEGA_AUTO_ATTACH_MCP_ENV = "OMEGA_AUTO_ATTACH_MCP";

/**
 * Gateway search-mode meta-tools kept eager even when `deferLoading: true` defers a large
 * connected-app catalog behind `tool_search`.
 */
export const FUTUREAGI_SEARCH_META_TOOLS: readonly string[] = [
  "search_tools",
  "describe_tool",
  "call_tool",
];

const DISABLED_ENV_VALUES = new Set(["0", "false", "off", "no"]);
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);
function isAbortSignalTriggered(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}
export const FUTUREAGI_KEY_SUMMARY_TIMEOUT_MS = 10_000;

export interface FutureAgiGatewayConnectedApp {
  readonly id: string;
  readonly name: string;
  readonly status?: string;
  readonly toolCount?: number;
}

export interface FutureAgiGatewayVirtualServer {
  readonly slug: string;
  readonly name?: string;
  readonly endpoint?: string;
}

export interface FutureAgiGatewayMcpSummary {
  readonly enabled: boolean;
  readonly endpoint: string;
  readonly defaultVirtualServer?: string;
  readonly virtualServers: readonly FutureAgiGatewayVirtualServer[];
  readonly connectedApps: readonly FutureAgiGatewayConnectedApp[];
  readonly fetchedAt: number;
}

export interface FutureAgiDerivedOrigins {
  readonly gatewayOrigin: string;
  readonly consoleOrigin: string;
  readonly apiOrigin: string;
  readonly allowedOrigins: ReadonlySet<string>;
}

export interface AutoAttachFutureAgiMcpOptions {
  readonly config?: Pick<ChatConfig, "gateway">;
  readonly env?: NodeJS.ProcessEnv;
  readonly benchmarkIsolated?: boolean;
  readonly localOnly?: boolean;
  readonly summary?: FutureAgiGatewayMcpSummary;
  readonly sessionDisabled?: boolean;
}

export type FutureAgiGatewayMcpGuardResult =
  | {
      readonly allowed: true;
      readonly auth: StoredGatewayAuth;
      readonly url: string;
      readonly origins: FutureAgiDerivedOrigins;
      readonly summary?: FutureAgiGatewayMcpSummary;
    }
  | {
      readonly allowed: false;
      readonly reason:
        | "benchmark_isolated"
        | "opted_out"
        | "session_disabled"
        | "not_signed_in"
        | "local_only"
        | "disabled_by_gateway"
        | "managed_policy";
    };

export interface ResolvedFutureAgiManagedToken {
  readonly token: string;
  readonly source: "mcp_oauth" | "gateway_auth";
  readonly binding?: McpTokenBinding;
}

export interface FutureAgiMcpOAuthFallbackOptions {
  readonly serverName?: string;
  readonly serverUrl: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly openBrowser?: McpLoginOptions["openBrowser"];
  readonly fetch?: typeof fetch;
  readonly pickRedirectUri?: () => Promise<string>;
  readonly log?: (line: string) => void;
  readonly scopes?: readonly string[];
  readonly signal?: AbortSignal;
}

export type FutureAgiMcpOAuthFallbackResult =
  | { readonly ok: true; readonly issuer: string; readonly scopes: readonly string[] }
  | { readonly ok: false; readonly reason: string };

interface FutureAgiOAuthOwnerRecord {
  readonly version: 1;
  readonly gatewayOrigin: string;
  readonly userId: string;
  readonly orgId: string;
}

const cachedMcpSummaries = new Map<string, FutureAgiGatewayMcpSummary>();

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function asFiniteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function isLoopbackGatewayUrl(rawUrl: string): boolean {
  try {
    return LOOPBACK_HOSTS.has(new URL(rawUrl).hostname.toLowerCase());
  } catch {
    return false;
  }
}

function summaryCacheKey(gatewayUrl: string): string {
  return normalizeGatewayUrl(gatewayUrl).toLowerCase();
}

export function getCachedFutureAgiMcpSummary(
  gatewayUrl: string,
): FutureAgiGatewayMcpSummary | undefined {
  return cachedMcpSummaries.get(summaryCacheKey(gatewayUrl));
}

export function setCachedFutureAgiMcpSummary(
  gatewayUrl: string,
  summary: FutureAgiGatewayMcpSummary,
): void {
  cachedMcpSummaries.set(summaryCacheKey(gatewayUrl), summary);
}

export function clearCachedFutureAgiMcpSummary(gatewayUrl?: string): void {
  if (gatewayUrl === undefined) {
    cachedMcpSummaries.clear();
    return;
  }
  cachedMcpSummaries.delete(summaryCacheKey(gatewayUrl));
}

/**
 * Derive the trusted Future AGI gateway, console, and API origins from `gatewayUrl`.
 * Maps canonical Future AGI gateway hosts (e.g. `gateway.futureagi.com` -> `app.futureagi.com`,
 * `gateway-eu.futureagi.com` -> `eu.futureagi.com`, `<env>.gateway.futureagi.com` ->
 * `<env>.futureagi.com`) and preserves loopback origins for local testing.
 */
export function deriveFutureAgiOrigins(
  gatewayUrl: string,
  topUpUrl?: string,
): FutureAgiDerivedOrigins {
  const normalized = normalizeGatewayUrl(gatewayUrl);
  let parsed: URL;
  try {
    parsed = new URL(normalized);
  } catch {
    return {
      gatewayOrigin: "https://gateway.futureagi.com",
      consoleOrigin: "https://app.futureagi.com",
      apiOrigin: "https://api.futureagi.com",
      allowedOrigins: new Set([
        "https://gateway.futureagi.com",
        "https://app.futureagi.com",
        "https://api.futureagi.com",
      ]),
    };
  }
  const gatewayOrigin = parsed.origin;
  const host = parsed.hostname.toLowerCase();
  let consoleOrigin = gatewayOrigin;
  let apiOrigin = gatewayOrigin;

  if (parsed.protocol === "https:") {
    if (host === "gateway.futureagi.com") {
      consoleOrigin = "https://app.futureagi.com";
      apiOrigin = "https://api.futureagi.com";
    } else if (/^gateway-([a-z0-9-]+)\.futureagi\.com$/u.test(host)) {
      const region = /^gateway-([a-z0-9-]+)\.futureagi\.com$/u.exec(host)![1]!;
      consoleOrigin = `https://${region}.futureagi.com`;
      apiOrigin = `https://api-${region}.futureagi.com`;
    } else if (/^([a-z0-9-]+)\.gateway\.futureagi\.com$/u.test(host)) {
      const prefix = /^([a-z0-9-]+)\.gateway\.futureagi\.com$/u.exec(host)![1]!;
      consoleOrigin = `https://${prefix}.futureagi.com`;
      apiOrigin = `https://${prefix}.api.futureagi.com`;
    }
  }

  const allowed = new Set<string>([gatewayOrigin, consoleOrigin, apiOrigin]);
  if (typeof topUpUrl === "string" && topUpUrl.trim().length > 0) {
    try {
      const topUp = new URL(topUpUrl.trim());
      if (
        topUp.protocol === "https:" &&
        !topUp.username &&
        !topUp.password &&
        (topUp.hostname.toLowerCase() === host ||
          (host.endsWith(".futureagi.com") &&
            topUp.hostname.toLowerCase().endsWith(".futureagi.com")))
      ) {
        allowed.add(topUp.origin);
      }
    } catch {
      // Ignore malformed topUpUrl.
    }
  }

  return { gatewayOrigin, consoleOrigin, apiOrigin, allowedOrigins: allowed };
}

/** Derive the Future AGI Console origin for browser-safe connect/approval links. */
export function deriveFutureAgiConsoleOrigin(gatewayUrl: string, topUpUrl?: string): string {
  return deriveFutureAgiOrigins(gatewayUrl, topUpUrl).consoleOrigin;
}

/** Return the strict allowlist of trusted Future AGI origins (gateway, API, console) for action URLs. */
export function allowedFutureAgiActionOrigins(
  gatewayUrl: string,
  topUpUrl?: string,
): ReadonlySet<string> {
  return deriveFutureAgiOrigins(gatewayUrl, topUpUrl).allowedOrigins;
}

/** True when the operator opted out via `config.gateway.autoAttachMcp === false` or `OMEGA_AUTO_ATTACH_MCP=0`. */
export function isFutureAgiAutoAttachMcpDisabled(
  config?: Pick<ChatConfig, "gateway">,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const rawEnv = env[OMEGA_AUTO_ATTACH_MCP_ENV]?.trim().toLowerCase();
  if (rawEnv !== undefined && DISABLED_ENV_VALUES.has(rawEnv)) return true;
  if (config?.gateway?.autoAttachMcp === false) return true;
  return false;
}

/** True for an in-memory auto-attached Future AGI gateway server (never persisted to config.json). */
export function isManagedFutureAgiMcpServer(
  server: Pick<ChatMcpServerConfig, "managedGatewayMcp">,
): boolean {
  return ownField(server, "managedGatewayMcp") === true;
}

/**
 * Safely compose the Streamable-HTTP MCP endpoint for `gatewayUrl`.
 * Accepts an optional discovered relative path (`/mcp`, `/mcp/v/default`) or same-origin URL;
 * refuses cross-origin or non-http(s) redirects so a tampered payload cannot redirect bearer tokens.
 */
export function resolveFutureAgiMcpUrl(gatewayUrl: string, discoveredEndpoint?: string): string {
  const base = normalizeGatewayUrl(gatewayUrl);
  const fallback = `${base}/mcp`;
  const raw = discoveredEndpoint?.trim();
  if (!raw) return fallback;
  let baseUrl: URL;
  try {
    baseUrl = new URL(base);
  } catch {
    return fallback;
  }
  try {
    const resolved = raw.startsWith("/") ? new URL(raw, baseUrl) : new URL(raw);
    if (
      (resolved.protocol !== "https:" && resolved.protocol !== "http:") ||
      resolved.username ||
      resolved.password ||
      resolved.hash
    ) {
      return fallback;
    }
    if (resolved.origin !== baseUrl.origin) return fallback;
    return resolved.href.replace(/\/+$/u, "");
  } catch {
    return fallback;
  }
}

/**
 * Unified permission guard governing Future AGI Gateway MCP auto-attach, live `search_connectors`,
 * and live `/connect <app>`. Enforces benchmark isolation, opt-out config/env, sign-in state,
 * `--local-only` for non-loopback gateways, session disable, and managed MCP policy/denylist.
 */
export function canUseFutureAgiGatewayMcp(
  options: AutoAttachFutureAgiMcpOptions = {},
): FutureAgiGatewayMcpGuardResult {
  if (options.benchmarkIsolated === true) {
    return { allowed: false, reason: "benchmark_isolated" };
  }
  const env = options.env ?? process.env;
  if (isFutureAgiAutoAttachMcpDisabled(options.config, env)) {
    return { allowed: false, reason: "opted_out" };
  }
  if (options.sessionDisabled === true) {
    return { allowed: false, reason: "session_disabled" };
  }
  const auth = loadGatewayAuth(env);
  if (auth === undefined) {
    return { allowed: false, reason: "not_signed_in" };
  }
  const localOnly = options.localOnly ?? localOnlyChatEnabled(env);
  if (localOnly && !isLoopbackGatewayUrl(auth.gatewayUrl)) {
    return { allowed: false, reason: "local_only" };
  }
  const summary = options.summary ?? getCachedFutureAgiMcpSummary(auth.gatewayUrl);
  if (summary?.enabled === false) {
    return { allowed: false, reason: "disabled_by_gateway" };
  }
  const url = resolveFutureAgiMcpUrl(auth.gatewayUrl, summary?.endpoint);
  const candidate: ChatMcpServerConfig = {
    name: FUTUREAGI_MCP_SERVER_NAME,
    url,
    transport: "http",
    deferLoading: true,
    eagerTools: FUTUREAGI_SEARCH_META_TOOLS,
    trusted: false,
    managedGatewayMcp: true,
  };
  const managed = loadManagedSettings(env).settings;
  if (managed.mcp !== undefined) {
    const filtered = filterMcpServersByManagedPolicy(managed, [candidate]);
    const isBlocked = filtered.blocked.some(
      (entry) => entry.name.trim().toLowerCase() === FUTUREAGI_MCP_SERVER_NAME,
    );
    if (isBlocked) {
      return { allowed: false, reason: "managed_policy" };
    }
  }
  return {
    allowed: true,
    auth,
    url,
    origins: deriveFutureAgiOrigins(auth.gatewayUrl, auth.topUpUrl),
    ...(summary !== undefined ? { summary } : {}),
  };
}

/**
 * Build the synthesized in-memory `"futureagi"` MCP server entry when permitted by
 * {@link canUseFutureAgiGatewayMcp}. Never mutates `~/.omega/config.json` or embeds access tokens.
 */
export function buildAutoAttachedFutureAgiMcpServer(
  options: AutoAttachFutureAgiMcpOptions = {},
): ChatMcpServerConfig | undefined {
  const guard = canUseFutureAgiGatewayMcp(options);
  if (!guard.allowed) return undefined;
  return {
    name: FUTUREAGI_MCP_SERVER_NAME,
    url: guard.url,
    transport: "http",
    deferLoading: true,
    eagerTools: FUTUREAGI_SEARCH_META_TOOLS,
    trusted: false,
    managedGatewayMcp: true,
  };
}

/**
 * Append the in-memory `"futureagi"` MCP server unless the operator already defined a server
 * with the same name (case-insensitive) or the unified guard disallows it.
 */
export function mergeAutoAttachedFutureAgiMcpServer(
  servers: readonly ChatMcpServerConfig[],
  options: AutoAttachFutureAgiMcpOptions = {},
): readonly ChatMcpServerConfig[] {
  if (servers.some((sv) => sv.name.trim().toLowerCase() === FUTUREAGI_MCP_SERVER_NAME)) {
    return servers;
  }
  const synthesized = buildAutoAttachedFutureAgiMcpServer(options);
  return synthesized === undefined ? servers : [...servers, synthesized];
}

function futureAgiOAuthOwnerPath(env: NodeJS.ProcessEnv = process.env): string {
  return resolveFutureAgiMcpOAuthOwnerPath(env);
}

function readFutureAgiOAuthOwner(
  env: NodeJS.ProcessEnv = process.env,
): FutureAgiOAuthOwnerRecord | undefined {
  try {
    const raw = readPrivateFile(futureAgiOAuthOwnerPath(env));
    if (raw === undefined) return undefined;
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed) || ownField(parsed, "version") !== 1) return undefined;
    const gatewayOrigin = asNonEmptyString(ownField(parsed, "gatewayOrigin"));
    const userId = asNonEmptyString(ownField(parsed, "userId"));
    const orgId = asNonEmptyString(ownField(parsed, "orgId"));
    if (gatewayOrigin === undefined || userId === undefined || orgId === undefined) {
      return undefined;
    }
    return { version: 1, gatewayOrigin, userId, orgId };
  } catch {
    return undefined;
  }
}

function writeFutureAgiOAuthOwner(
  auth: StoredGatewayAuth,
  env: NodeJS.ProcessEnv = process.env,
): void {
  try {
    const gatewayOrigin = new URL(normalizeGatewayUrl(auth.gatewayUrl)).origin;
    const record: FutureAgiOAuthOwnerRecord = {
      version: 1,
      gatewayOrigin,
      userId: auth.user.id,
      orgId: auth.org.id,
    };
    writePrivateFileAtomic(futureAgiOAuthOwnerPath(env), `${JSON.stringify(record)}\n`);
  } catch {
    // Non-fatal; next lookup fails closed if owner metadata cannot be verified.
  }
}

function removeFutureAgiOAuthOwnerFile(env: NodeJS.ProcessEnv = process.env): void {
  cleanupFutureAgiMcpTokenFiles(env);
}

function ownerMatchesAuth(
  owner: FutureAgiOAuthOwnerRecord | undefined,
  auth: StoredGatewayAuth | undefined,
): boolean {
  if (owner === undefined || auth === undefined) return false;
  try {
    const authOrigin = new URL(normalizeGatewayUrl(auth.gatewayUrl)).origin;
    return (
      owner.gatewayOrigin === authOrigin &&
      owner.userId === auth.user.id &&
      owner.orgId === auth.org.id
    );
  } catch {
    return false;
  }
}

/**
 * Clean up all managed Future AGI MCP credentials and caches on sign-out:
 * deletes the `"futureagi"` OAuth token from `mcp-tokens.json`, clears the owner binding
 * sidecar, and clears cached `/v1/key` MCP summaries.
 */
export function cleanupFutureAgiMcpOnSignOut(
  env: NodeJS.ProcessEnv = process.env,
  gatewayUrl?: string,
): void {
  clearCachedFutureAgiMcpSummary(gatewayUrl);
  cleanupFutureAgiMcpTokenFiles(env);
}

/**
 * Look up a bound MCP OAuth 2.1 token saved in `~/.omega/mcp-tokens.json` (`0600`) for a
 * managed Future AGI server URL, strictly enforcing `(gatewayOrigin, userId, orgId)` ownership.
 * If the stored token belongs to a different account (or has no verified owner), it is
 * invalidated and deleted immediately so another user can never inherit a prior user's token.
 */
export function resolveFutureAgiStoredOAuthToken(
  server: Pick<ChatMcpServerConfig, "name" | "url">,
  env: NodeJS.ProcessEnv = process.env,
): { readonly token: string; readonly binding: McpTokenBinding } | undefined {
  const resource = canonicalMcpResource(ownField(server, "url"));
  if (resource === undefined) return undefined;
  let record: ReturnType<typeof getMcpToken>;
  try {
    record = getMcpToken(server.name, env);
  } catch {
    return undefined;
  }
  if (record === undefined) return undefined;
  const auth = loadGatewayAuth(env);
  const owner = readFutureAgiOAuthOwner(env);
  if (!ownerMatchesAuth(owner, auth)) {
    removeFutureAgiOAuthOwnerFile(env);
    try {
      removeMcpToken(server.name, env);
    } catch {
      // Ignore removal error.
    }
    return undefined;
  }
  const binding = ownField(record, "binding");
  if (binding === undefined || binding.resource !== resource) return undefined;
  const token = getMcpBearerToken(server.name, env, binding);
  if (token === undefined || token.length === 0) return undefined;
  return { token, binding };
}

/**
 * Resolve the Bearer token for a managed Future AGI MCP server strictly in memory.
 * Prefers an active account-bound OAuth 2.1 token from `mcp-token-store.ts`, otherwise uses
 * `loadGatewayAuth(env).accessToken` only if its origin matches `server.url`.
 */
export function resolveFutureAgiManagedBearerToken(
  server: Pick<ChatMcpServerConfig, "name" | "url" | "managedGatewayMcp">,
  env: NodeJS.ProcessEnv = process.env,
): ResolvedFutureAgiManagedToken | undefined {
  const oauth = resolveFutureAgiStoredOAuthToken(server, env);
  if (oauth !== undefined) {
    return { token: oauth.token, source: "mcp_oauth", binding: oauth.binding };
  }
  const auth = loadGatewayAuth(env);
  if (auth === undefined || auth.accessToken.length === 0) return undefined;
  const serverUrl = ownField(server, "url");
  if (typeof serverUrl === "string" && serverUrl.length > 0) {
    try {
      const targetOrigin = new URL(serverUrl).origin;
      const authOrigin = new URL(normalizeGatewayUrl(auth.gatewayUrl)).origin;
      if (targetOrigin !== authOrigin) return undefined;
    } catch {
      return undefined;
    }
  }
  return { token: auth.accessToken, source: "gateway_auth" };
}

/** Walk an error cause chain and return the RFC 9728 `resource_metadata` URL from a 401 Bearer challenge, if any. */
export function extractMcpOAuthResourceMetadataUrl(error: unknown): string | undefined {
  const seen = new Set<object>();
  let current: unknown = error;
  for (
    let depth = 0;
    depth < 8 && current !== null && typeof current === "object" && !seen.has(current);
    depth += 1
  ) {
    seen.add(current);
    const details = mcpHttpErrorDetails(current);
    if (details?.status === 401 && details.wwwAuthenticate !== undefined) {
      const parsed = parseBearerChallenge(details.wwwAuthenticate);
      const resourceMetadata = ownField(parsed, "resourceMetadata");
      if (resourceMetadata !== undefined && resourceMetadata.length > 0) {
        return resourceMetadata;
      }
    }
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

/** True when a transport error carries HTTP 401 `WWW-Authenticate: Bearer resource_metadata=...`. */
export function hasMcpOAuthResourceMetadataChallenge(error: unknown): boolean {
  return extractMcpOAuthResourceMetadataUrl(error) !== undefined;
}

/** Extract optional requested scopes from a 401 Bearer `WWW-Authenticate` challenge. */
export function extractMcpOAuthChallengeScopes(error: unknown): readonly string[] {
  const seen = new Set<object>();
  let current: unknown = error;
  for (
    let depth = 0;
    depth < 8 && current !== null && typeof current === "object" && !seen.has(current);
    depth += 1
  ) {
    seen.add(current);
    const details = mcpHttpErrorDetails(current);
    if (details?.status === 401 && details.wwwAuthenticate !== undefined) {
      const parsed = parseBearerChallenge(details.wwwAuthenticate);
      const scope = ownField(parsed, "scope");
      if (scope !== undefined && scope.trim().length > 0) {
        return scope.trim().split(/\s+/u).filter(Boolean);
      }
    }
    current = (current as { cause?: unknown }).cause;
  }
  return [];
}

/**
 * Fallback to Omega's MCP OAuth 2.1 PKCE login when `/mcp` answers `401 WWW-Authenticate: Bearer resource_metadata=...`.
 * Discovers AS metadata + registers client dynamically and persists credentials ONLY to the `0600`
 * MCP token store (`mcp-token-store.ts`) bound to the current `(gatewayOrigin, userId, orgId)`.
 */
export async function fallbackFutureAgiMcpOAuthLogin(
  options: FutureAgiMcpOAuthFallbackOptions,
): Promise<FutureAgiMcpOAuthFallbackResult> {
  const serverName = options.serverName ?? FUTUREAGI_MCP_SERVER_NAME;
  const env = options.env ?? process.env;
  const signal = options.signal;
  if (isAbortSignalTriggered(signal)) {
    return { ok: false, reason: "OAuth login cancelled." };
  }
  const currentAuth = loadGatewayAuth(env);
  const baseFetch = options.fetch ?? fetch;
  const abortableFetch: typeof fetch =
    signal === undefined
      ? baseFetch
      : (input, init) => {
          const combined =
            init?.signal != null && typeof AbortSignal.any === "function"
              ? AbortSignal.any([init.signal, signal])
              : (init?.signal ?? signal);
          return baseFetch(input, { ...(init ?? {}), signal: combined });
        };
  try {
    const discovered = await discoverMcpOAuthConfig({
      serverUrl: options.serverUrl,
      fetch: abortableFetch,
      ...(options.pickRedirectUri !== undefined
        ? { pickRedirectUri: options.pickRedirectUri }
        : {}),
    });
    if (isAbortSignalTriggered(signal)) {
      return { ok: false, reason: "OAuth login cancelled." };
    }
    const { clientAuth: _marker, ...oauthConfig } = discovered.oauth;
    const resolved = resolveMcpOAuthProvider(
      { name: serverName, url: options.serverUrl, oauth: oauthConfig },
      env,
    );
    if (!resolved.ok) return { ok: false, reason: resolved.reason };
    const scopes =
      options.scopes !== undefined && options.scopes.length > 0
        ? [...new Set([...resolved.provider.scopes, ...options.scopes])]
        : resolved.provider.scopes;
    await loginMcpServer({
      server: serverName,
      provider: {
        ...resolved.provider,
        scopes,
        ...(discovered.clientSecret !== undefined ? { clientSecret: discovered.clientSecret } : {}),
      },
      env,
      fetch: abortableFetch,
      ...(signal !== undefined ? { signal } : {}),
      beforeSave: () => {
        if (
          isAbortSignalTriggered(signal) ||
          (currentAuth !== undefined && loadGatewayAuth(env) === undefined)
        ) {
          throw new Error("OAuth login cancelled.");
        }
      },
      ...(options.openBrowser !== undefined ? { openBrowser: options.openBrowser } : {}),
      ...(options.log !== undefined ? { log: options.log } : {}),
    });
    if (
      isAbortSignalTriggered(signal) ||
      (currentAuth !== undefined && loadGatewayAuth(env) === undefined)
    ) {
      cleanupFutureAgiMcpTokenFiles(env);
      return { ok: false, reason: "OAuth login cancelled." };
    }
    if (currentAuth !== undefined) {
      writeFutureAgiOAuthOwner(currentAuth, env);
    }
    return { ok: true, issuer: discovered.issuer, scopes };
  } catch (error) {
    return {
      ok: false,
      reason: error instanceof Error ? error.message : String(error),
    };
  }
}

function parseConnectedApps(raw: unknown): readonly FutureAgiGatewayConnectedApp[] {
  if (!Array.isArray(raw)) return [];
  const out: FutureAgiGatewayConnectedApp[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item === "string" && item.trim().length > 0) {
      const id = item.trim();
      const key = id.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        out.push({ id, name: id });
      }
      continue;
    }
    if (!isRecord(item)) continue;
    const id =
      asNonEmptyString(ownField(item, "id")) ??
      asNonEmptyString(ownField(item, "app_id")) ??
      asNonEmptyString(ownField(item, "server_id")) ??
      asNonEmptyString(ownField(item, "slug")) ??
      asNonEmptyString(ownField(item, "name"));
    if (id === undefined) continue;
    const key = id.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const name =
      asNonEmptyString(ownField(item, "name")) ?? asNonEmptyString(ownField(item, "label")) ?? id;
    const status = asNonEmptyString(ownField(item, "status"));
    const toolCount =
      asFiniteNumber(ownField(item, "tool_count")) ?? asFiniteNumber(ownField(item, "toolCount"));
    out.push({
      id,
      name,
      ...(status !== undefined ? { status } : {}),
      ...(toolCount !== undefined ? { toolCount } : {}),
    });
  }
  return out;
}

function parseVirtualServers(
  raw: unknown,
  gatewayUrl: string,
): readonly FutureAgiGatewayVirtualServer[] {
  if (!Array.isArray(raw)) return [];
  const out: FutureAgiGatewayVirtualServer[] = [];
  for (const item of raw) {
    if (typeof item === "string" && item.trim().length > 0) {
      out.push({ slug: item.trim() });
      continue;
    }
    if (!isRecord(item)) continue;
    const slug = asNonEmptyString(ownField(item, "slug")) ?? asNonEmptyString(ownField(item, "id"));
    if (slug === undefined) continue;
    const name = asNonEmptyString(ownField(item, "name"));
    const rawEndpoint = asNonEmptyString(ownField(item, "endpoint"));
    out.push({
      slug,
      ...(name !== undefined ? { name } : {}),
      ...(rawEndpoint !== undefined
        ? { endpoint: resolveFutureAgiMcpUrl(gatewayUrl, rawEndpoint) }
        : {}),
    });
  }
  return out;
}

function unwrapEnvelope(body: unknown): Record<string, unknown> | undefined {
  if (!isRecord(body)) return undefined;
  const nested = ownField(body, "data") ?? ownField(body, "result");
  return isRecord(nested) ? nested : body;
}

function createBoundedSignal(
  timeoutMs: number,
  outer?: AbortSignal,
): { readonly signal: AbortSignal; readonly clear: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  const onAbort = (): void => controller.abort();
  if (outer?.aborted === true) {
    controller.abort();
  } else {
    outer?.addEventListener("abort", onAbort, { once: true });
  }
  return {
    signal: controller.signal,
    clear: () => {
      clearTimeout(timer);
      outer?.removeEventListener("abort", onAbort);
    },
  };
}

/**
 * Refresh the Future AGI MCP summary (`endpoint`, `connected_apps`, `virtual_servers`) from
 * `GET ${gatewayUrl}/v1/key` with a bounded timeout (default 10s). Tolerates older gateways
 * without an `mcp` block and caches the latest summary in memory per gateway URL.
 */
export async function fetchFutureAgiGatewayMcpSummary(options: {
  readonly auth?: StoredGatewayAuth;
  readonly gatewayUrl?: string;
  readonly accessToken?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly fetchImpl?: typeof fetch;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}): Promise<FutureAgiGatewayMcpSummary | undefined> {
  const auth = options.auth ?? loadGatewayAuth(options.env ?? process.env);
  const gatewayUrl = options.gatewayUrl ?? auth?.gatewayUrl;
  const accessToken = options.accessToken ?? auth?.accessToken;
  if (!gatewayUrl || !accessToken) return undefined;
  const base = normalizeGatewayUrl(gatewayUrl);
  const defaultSummary: FutureAgiGatewayMcpSummary = {
    enabled: true,
    endpoint: `${base}/mcp`,
    virtualServers: [],
    connectedApps: [],
    fetchedAt: Date.now(),
  };
  const fetchFn = tokenRequestFetch(options.fetchImpl ?? fetch);
  const bounded = createBoundedSignal(
    options.timeoutMs ?? FUTUREAGI_KEY_SUMMARY_TIMEOUT_MS,
    options.signal,
  );
  try {
    const res = await fetchFn(`${base}/v1/key`, {
      method: "GET",
      headers: {
        authorization: `Bearer ${accessToken}`,
        accept: "application/json",
      },
      signal: bounded.signal,
    });
    if (!res.ok) return getCachedFutureAgiMcpSummary(base) ?? defaultSummary;
    const body = unwrapEnvelope(await res.json().catch(() => undefined));
    const mcpBlock = body !== undefined ? ownField(body, "mcp") : undefined;
    if (!isRecord(mcpBlock)) {
      setCachedFutureAgiMcpSummary(base, defaultSummary);
      return defaultSummary;
    }
    const enabled = ownField(mcpBlock, "enabled") !== false;
    const endpoint = resolveFutureAgiMcpUrl(base, asNonEmptyString(ownField(mcpBlock, "endpoint")));
    const defaultVirtualServer =
      asNonEmptyString(ownField(mcpBlock, "default_virtual_server")) ??
      asNonEmptyString(ownField(mcpBlock, "defaultVirtualServer"));
    const virtualServers = parseVirtualServers(
      ownField(mcpBlock, "virtual_servers") ?? ownField(mcpBlock, "virtualServers"),
      base,
    );
    const connectedApps = parseConnectedApps(
      ownField(mcpBlock, "connected_apps") ?? ownField(mcpBlock, "connectedApps"),
    );
    const summary: FutureAgiGatewayMcpSummary = {
      enabled,
      endpoint,
      ...(defaultVirtualServer !== undefined ? { defaultVirtualServer } : {}),
      virtualServers,
      connectedApps,
      fetchedAt: Date.now(),
    };
    setCachedFutureAgiMcpSummary(base, summary);
    return summary;
  } catch {
    return getCachedFutureAgiMcpSummary(base) ?? defaultSummary;
  } finally {
    bounded.clear();
  }
}

/** Crisp 1-line summary of connected Future AGI apps & bridged tools for TUI notices. */
export function formatFutureAgiConnectedAppsSummary(
  summary: FutureAgiGatewayMcpSummary | undefined,
  bridgedToolCount?: number,
): string | undefined {
  const apps = summary?.connectedApps ?? [];
  const toolPart =
    bridgedToolCount !== undefined && bridgedToolCount > 0
      ? `${bridgedToolCount} tool${bridgedToolCount === 1 ? "" : "s"} ready`
      : undefined;
  if (apps.length === 0 && toolPart === undefined) return undefined;
  const appNames = apps.slice(0, 5).map((app) => app.name);
  const more = apps.length > 5 ? ` +${apps.length - 5} more` : "";
  const appsPart =
    apps.length > 0
      ? `${apps.length} connected app${apps.length === 1 ? "" : "s"} (${appNames.join(", ")}${more})`
      : undefined;
  const parts = [appsPart, toolPart].filter((part): part is string => part !== undefined);
  return `Future AGI MCP ready · ${parts.join(" · ")}`;
}
