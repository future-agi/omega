import {
  normalizeGatewayUrl,
  type GatewayAuthOrgProfile,
  type GatewayAuthUserProfile
} from "./gateway-auth-store.js";

export interface GatewayDeviceStartResponse {
  readonly deviceCode: string;
  readonly userCode: string;
  readonly verificationUri: string;
  readonly verificationUriComplete?: string;
  readonly expiresIn: number;
  readonly interval: number;
}

export type GatewayDevicePollResponse =
  | { readonly status: "authorization_pending"; readonly interval: number }
  | { readonly status: "expired"; readonly error?: string }
  | { readonly status: "invalid"; readonly error?: string }
  | {
      readonly status: "approved";
      readonly accessToken: string;
      readonly tokenType: string;
      readonly expiresIn?: number;
      readonly expiresAt?: string;
      readonly user: GatewayAuthUserProfile;
      readonly org: GatewayAuthOrgProfile;
      readonly balanceUsd?: number;
      readonly plan?: string;
      readonly gatewayUrl?: string;
    };

export interface GatewayWhoamiResponse {
  readonly authenticated: true;
  readonly kind: string;
  readonly user: GatewayAuthUserProfile;
  readonly org: GatewayAuthOrgProfile;
  readonly plan: string;
  readonly balanceUsd: number;
  readonly monthlySpendUsd: number;
  readonly topUpUrl?: string;
  readonly scopes?: readonly string[];
  readonly expiresAt?: string;
  readonly gatewayUrl?: string;
}

export interface GatewayCreditTransactionView {
  readonly id: string;
  readonly type: "topup" | "usage";
  readonly amountUsd: number;
  readonly balanceAfterUsd: number;
  readonly createdAt: string;
  readonly model?: string;
  readonly promptTokens?: number;
  readonly completionTokens?: number;
  readonly note?: string;
}

export interface GatewayCreditsResponse {
  readonly orgId: string;
  readonly plan: string;
  readonly currency: string;
  readonly balanceUsd: number;
  readonly monthlySpendUsd: number;
  readonly reservedUsd?: number;
  readonly topUpUrl: string;
  readonly transactions: readonly GatewayCreditTransactionView[];
}

export interface GatewayCatalogModel {
  readonly id: string;
  readonly provider: string;
  readonly displayName?: string;
  readonly contextWindow?: number;
  readonly pricing?: {
    readonly inputPerM: number;
    readonly outputPerM: number;
  };
  readonly capabilities?: readonly string[];
  readonly description?: string;
}

export interface GatewayCatalogTool {
  readonly id: string;
  readonly name: string;
  readonly connector: string;
  readonly category: string;
  readonly description: string;
}

export interface GatewayClientOptions {
  readonly gatewayUrl: string;
  readonly accessToken?: string;
  readonly fetchImpl?: typeof fetch;
}

function authHeaders(accessToken?: string): Record<string, string> {
  return accessToken ? { authorization: `Bearer ${accessToken}` } : {};
}

export async function startGatewayDeviceAuth(
  options: GatewayClientOptions
): Promise<GatewayDeviceStartResponse> {
  const fetchFn = options.fetchImpl ?? fetch;
  const base = normalizeGatewayUrl(options.gatewayUrl);
  const res = await fetchFn(`${base}/v1/auth/device/start`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({})
  });
  if (!res.ok) {
    throw new Error(`Gateway device login start failed (HTTP ${res.status}).`);
  }
  return (await res.json()) as GatewayDeviceStartResponse;
}

export async function pollGatewayDeviceAuth(
  options: GatewayClientOptions & { readonly deviceCode: string }
): Promise<GatewayDevicePollResponse> {
  const fetchFn = options.fetchImpl ?? fetch;
  const base = normalizeGatewayUrl(options.gatewayUrl);
  const res = await fetchFn(`${base}/v1/auth/device/poll`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ deviceCode: options.deviceCode })
  });
  if (res.status === 202) {
    const body = (await res.json().catch(() => ({}))) as { interval?: number };
    return { status: "authorization_pending", interval: body.interval ?? 2 };
  }
  if (res.status === 410) {
    return { status: "expired", error: "expired_token" };
  }
  if (!res.ok) {
    return { status: "invalid", error: `http_${res.status}` };
  }
  const body = (await res.json()) as GatewayDevicePollResponse;
  return body;
}

export async function fetchGatewayWhoami(
  options: GatewayClientOptions
): Promise<GatewayWhoamiResponse> {
  const fetchFn = options.fetchImpl ?? fetch;
  const base = normalizeGatewayUrl(options.gatewayUrl);
  const res = await fetchFn(`${base}/v1/auth/whoami`, {
    method: "GET",
    headers: authHeaders(options.accessToken)
  });
  if (res.status === 401) {
    throw new Error("Unauthorized: Gateway session token or API key is invalid or expired.");
  }
  if (!res.ok) {
    throw new Error(`Gateway whoami failed (HTTP ${res.status}).`);
  }
  return (await res.json()) as GatewayWhoamiResponse;
}

export async function logoutGatewaySession(options: GatewayClientOptions): Promise<boolean> {
  const fetchFn = options.fetchImpl ?? fetch;
  const base = normalizeGatewayUrl(options.gatewayUrl);
  try {
    const res = await fetchFn(`${base}/v1/auth/logout`, {
      method: "POST",
      headers: authHeaders(options.accessToken)
    });
    return res.ok;
  } catch {
    return false;
  }
}

export async function fetchGatewayCredits(
  options: GatewayClientOptions
): Promise<GatewayCreditsResponse> {
  const fetchFn = options.fetchImpl ?? fetch;
  const base = normalizeGatewayUrl(options.gatewayUrl);
  const res = await fetchFn(`${base}/v1/billing/credits`, {
    method: "GET",
    headers: authHeaders(options.accessToken)
  });
  if (res.status === 401) {
    throw new Error("Unauthorized: run `omega login` to sign in to Future AGI Gateway.");
  }
  if (!res.ok) {
    throw new Error(`Gateway credits query failed (HTTP ${res.status}).`);
  }
  return (await res.json()) as GatewayCreditsResponse;
}

export async function fetchGatewayModels(
  options: GatewayClientOptions & { readonly query?: string }
): Promise<readonly GatewayCatalogModel[]> {
  const fetchFn = options.fetchImpl ?? fetch;
  const base = normalizeGatewayUrl(options.gatewayUrl);
  const qs = options.query ? `?q=${encodeURIComponent(options.query)}` : "";
  const res = await fetchFn(`${base}/v1/models${qs}`, {
    method: "GET",
    headers: authHeaders(options.accessToken)
  });
  if (!res.ok) {
    throw new Error(`Gateway models query failed (HTTP ${res.status}).`);
  }
  const body = (await res.json()) as { data?: readonly GatewayCatalogModel[] };
  return Array.isArray(body.data) ? body.data : [];
}

export async function searchGatewayTools(
  options: GatewayClientOptions & { readonly query?: string; readonly limit?: number }
): Promise<{ readonly total: number; readonly matched: number; readonly tools: readonly GatewayCatalogTool[] }> {
  const fetchFn = options.fetchImpl ?? fetch;
  const base = normalizeGatewayUrl(options.gatewayUrl);
  const query = options.query?.trim() ?? "";
  const limit = options.limit ?? 30;
  const res = query
    ? await fetchFn(`${base}/v1/tools/search`, {
        method: "POST",
        headers: { "content-type": "application/json", ...authHeaders(options.accessToken) },
        body: JSON.stringify({ query, limit })
      })
    : await fetchFn(`${base}/v1/tools?limit=${limit}`, {
        method: "GET",
        headers: authHeaders(options.accessToken)
      });
  if (!res.ok) {
    throw new Error(`Gateway tools query failed (HTTP ${res.status}).`);
  }
  const body = (await res.json()) as {
    total?: number;
    matched?: number;
    tools?: readonly GatewayCatalogTool[];
  };
  const tools = Array.isArray(body.tools) ? body.tools : [];
  return {
    total: typeof body.total === "number" ? body.total : tools.length,
    matched: typeof body.matched === "number" ? body.matched : tools.length,
    tools
  };
}
