/**
 * Live Future AGI Gateway connector search & browser-safe `/connect <app>` URL builder.
 *
 * Enforces the unified {@link canUseFutureAgiGatewayMcp} permission guard identically across
 * `search_connectors` and `/connect <app>`, queries real gateway `POST /v1/tools/search`
 * (`searchGatewayTools`), and opens the Future AGI Console integrations page directly in the
 * user's browser (so `__Host-` OAuth session cookies bind to the user's browser, never Node).
 */
import { tokenRequestFetch } from "../connect/token-request-fetch.js";
import { regExpTest } from "../own-fields.js";
import { normalizeGatewayUrl } from "../gateway-auth-store.js";
import { searchGatewayTools } from "../gateway-client.js";
import type { ChatConfig } from "./config.js";
import { canUseFutureAgiGatewayMcp } from "./futureagi-gateway-mcp.js";
import { resolveSafeActionUrl } from "./futureagi-mcp-denials.js";

const GATEWAY_SEARCH_TIMEOUT_MS = 4_000;

/**
 * Local/stdio MCP server names that must NEVER be redirected to the Future AGI cloud console
 * integrations page — `/connect` preserves their local recipes or guidance instead.
 */
const LOCAL_ONLY_MCP_APP_SLUGS = new Set([
  "memory",
  "git",
  "filesystem",
  "fs",
  "sqlite",
  "postgres",
  "postgresql",
  "mysql",
  "redis",
  "docker",
  "kubernetes",
  "k8s",
  "fetch",
  "playwright",
  "puppeteer",
  "browser",
  "sequential-thinking",
  "everything",
  "time",
  "context7",
  "shell",
  "terminal",
  "localhost",
]);

const VALID_CLOUD_APP_SLUG_RE = /^[a-z][a-z0-9_-]{1,63}$/u;

function resolveSessionDisabled(flag: boolean | (() => boolean) | undefined): boolean | undefined {
  if (typeof flag === "function") return flag();
  return flag;
}

export interface GatewayConnectorSearchHit {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly auth: "oauth" | "key" | "none";
  readonly connectHint: string;
  readonly source: "futureagi-gateway";
  readonly connected?: boolean;
  readonly tools?: readonly string[];
}

export type GatewayBrowserConnectOutcome =
  | {
      readonly ok: true;
      readonly appId: string;
      readonly connectUrl: string;
      readonly message: string;
    }
  | {
      readonly ok: false;
      readonly reason:
        | "benchmark_isolated"
        | "opted_out"
        | "session_disabled"
        | "not_signed_in"
        | "local_only"
        | "disabled_by_gateway"
        | "managed_policy"
        | "invalid_app";
    };

function withTimeoutSignal(
  ms: number,
  outer?: AbortSignal,
): { readonly signal: AbortSignal; readonly clear: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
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
 * Search Future AGI Gateway tools via `searchGatewayTools` (`POST /v1/tools/search`).
 * Respects the unified {@link canUseFutureAgiGatewayMcp} permission guard and returns `undefined`
 * when logged out, opted out, benchmark-isolated, or blocked by managed policy / `--local-only`.
 */
export async function searchFutureAgiGatewayConnectors(options: {
  readonly query: string;
  readonly limit?: number;
  readonly config?: Pick<ChatConfig, "gateway">;
  readonly env?: NodeJS.ProcessEnv;
  readonly benchmarkIsolated?: boolean;
  readonly sessionDisabled?: boolean | (() => boolean);
  readonly fetchImpl?: typeof fetch;
  readonly signal?: AbortSignal;
}): Promise<readonly GatewayConnectorSearchHit[] | undefined> {
  const sessionDisabled = resolveSessionDisabled(options.sessionDisabled);
  const guard = canUseFutureAgiGatewayMcp({
    ...(options.config !== undefined ? { config: options.config } : {}),
    ...(options.env !== undefined ? { env: options.env } : {}),
    ...(options.benchmarkIsolated !== undefined
      ? { benchmarkIsolated: options.benchmarkIsolated }
      : {}),
    ...(sessionDisabled !== undefined ? { sessionDisabled } : {}),
  });
  if (!guard.allowed) return undefined;

  const base = normalizeGatewayUrl(guard.auth.gatewayUrl);
  const limit = Math.min(Math.max(1, options.limit ?? 10), 25);
  const query = options.query.trim();
  if (query.length === 0) return [];

  const timeout = withTimeoutSignal(GATEWAY_SEARCH_TIMEOUT_MS, options.signal);
  const fetchFn = tokenRequestFetch(options.fetchImpl ?? fetch);
  try {
    const toolSearch = await searchGatewayTools({
      gatewayUrl: base,
      accessToken: guard.auth.accessToken,
      env: options.env ?? process.env,
      query,
      limit: Math.min(limit * 3, 50),
      fetchImpl: (input, init) =>
        fetchFn(input, { ...(init ?? {}), signal: init?.signal ?? timeout.signal }),
    }).catch(() => undefined);

    if (toolSearch === undefined || toolSearch.tools.length === 0) return [];

    const grouped = new Map<string, { readonly tools: string[]; description?: string }>();
    for (const tool of toolSearch.tools) {
      const connectorId = (tool.connector || "futureagi").trim().toLowerCase();
      if (!connectorId) continue;
      const bucket = grouped.get(connectorId) ?? { tools: [] };
      if (!bucket.tools.includes(tool.name)) bucket.tools.push(tool.name);
      if (bucket.description === undefined && tool.description.trim().length > 0) {
        bucket.description = tool.description.trim();
      }
      grouped.set(connectorId, bucket);
    }

    const hits: GatewayConnectorSearchHit[] = [];
    for (const [connectorId, info] of grouped) {
      hits.push({
        id: connectorId,
        name: connectorId,
        description: info.description ?? `${connectorId} tools via Future AGI Gateway`,
        auth: "oauth",
        connectHint: `/connect ${connectorId}`,
        source: "futureagi-gateway",
        tools: info.tools,
      });
    }
    return hits.slice(0, limit);
  } finally {
    timeout.clear();
  }
}

/**
 * Build the browser-safe Future AGI Console connect URL for `/connect <app>`:
 * `<consoleOrigin>/dashboard/gateway/integrations?app=<appId>`.
 *
 * Opening the console URL directly in the user's browser ensures OAuth `__Host-` state cookies
 * bind to the user's browser rather than Node. Enforces {@link canUseFutureAgiGatewayMcp}.
 */
export function buildFutureAgiConsoleConnectUrl(options: {
  readonly appId: string;
  readonly config?: Pick<ChatConfig, "gateway">;
  readonly env?: NodeJS.ProcessEnv;
  readonly benchmarkIsolated?: boolean;
  readonly sessionDisabled?: boolean | (() => boolean);
}): GatewayBrowserConnectOutcome {
  const sessionDisabled = resolveSessionDisabled(options.sessionDisabled);
  const guard = canUseFutureAgiGatewayMcp({
    ...(options.config !== undefined ? { config: options.config } : {}),
    ...(options.env !== undefined ? { env: options.env } : {}),
    ...(options.benchmarkIsolated !== undefined
      ? { benchmarkIsolated: options.benchmarkIsolated }
      : {}),
    ...(sessionDisabled !== undefined ? { sessionDisabled } : {}),
  });
  if (!guard.allowed) return { ok: false, reason: guard.reason };

  const appId = options.appId.trim().toLowerCase();
  if (!regExpTest(VALID_CLOUD_APP_SLUG_RE, appId) || LOCAL_ONLY_MCP_APP_SLUGS.has(appId)) {
    return { ok: false, reason: "invalid_app" };
  }

  const target = new URL("/dashboard/gateway/integrations", guard.origins.consoleOrigin);
  target.searchParams.set("app", appId);
  const safeUrl = resolveSafeActionUrl(target.href, {
    baseUrl: guard.origins.consoleOrigin,
    allowedOrigins: guard.origins.allowedOrigins,
  });
  if (safeUrl === undefined) return { ok: false, reason: "invalid_app" };

  return {
    ok: true,
    appId,
    connectUrl: safeUrl,
    message: `Opening Future AGI in your browser to connect ${appId}.`,
  };
}
