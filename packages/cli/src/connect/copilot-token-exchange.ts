import { modelRuleRefusal } from "../model-policy.js";
import { normalizeEnterpriseHost } from "./providers.js";

/** The GitHub OAuth token a Copilot login stored, with the refresh rules of the shared OAuth token manager. */
export interface CopilotGitHubTokenSource {
  readonly getToken: () => string;
  readonly ensureFresh: (signal?: AbortSignal) => Promise<void>;
  readonly refreshOnUnauthorized: (failedToken?: string, signal?: AbortSignal) => Promise<boolean>;
}

export interface CopilotOAuthFetchOptions {
  readonly tokenManager: CopilotGitHubTokenSource;
  readonly baseFetch: typeof fetch;
  /** The Copilot chat base URL the provider was built with; requests under it may move to the endpoint the exchange names. */
  readonly compatBaseUrl: string;
  /** GitHub Enterprise host stored with the login; `GH_HOST` is read when it is absent. */
  readonly enterpriseHost?: string | undefined;
  readonly env: NodeJS.ProcessEnv;
}

/** Exchange this long before the Copilot API token expires. */
const COPILOT_TOKEN_REFRESH_LEEWAY_MS = 60_000;

const COPILOT_EDITOR_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  "editor-version": "vscode/1.99.0",
  "editor-plugin-version": "copilot-chat/0.26.7"
});

/** What the exchange's refusal means. GitHub's own reply is not repeated. */
const COPILOT_SIGN_IN_ENDED =
  "GitHub no longer accepts this sign-in (401 at /copilot_internal/v2/token). Run `omega login github-copilot --oauth` again.";
const COPILOT_NO_PLAN =
  "GitHub gives this account no access to Copilot (403 at /copilot_internal/v2/token). " +
  "Start a Copilot plan at https://github.com/settings/copilot, or run `omega login github-copilot --oauth` with an account that has one.";

const COPILOT_RATE_LIMIT = "GitHub's rate limit is reached for this account at /copilot_internal/v2/token. Wait a minute, then try again.";
const COPILOT_EXCHANGE_FAILED =
  "Failed to exchange the GitHub OAuth token for a GitHub Copilot API token at /copilot_internal/v2/token. " +
  "Check that this GitHub account has a Copilot subscription, or run `omega login github-copilot --oauth` again.";

/**
 * `message` as 1.9.0 worded it: one sentence for every refusal of Copilot, and without the note of core for a used-up plan
 * (model-provider-http-error.ts). What a script reads on stdout keeps it.
 */
export function copilotRefusalIn190(message: string): string {
  return [COPILOT_SIGN_IN_ENDED, COPILOT_NO_PLAN, COPILOT_RATE_LIMIT].reduce((text, now) => text.replace(now, COPILOT_EXCHANGE_FAILED), message)
    .replace(/ Plan usage limit reached(?: for this model)?\.$/u, "");
}

/** The GitHub API origin that serves `/copilot_internal/v2/token`: `api.github.com`, or `api.<host>` for GitHub Enterprise. */
export function copilotTokenUrl(enterpriseHost: string | undefined, env: NodeJS.ProcessEnv): string {
  const enterpriseRaw = enterpriseHost?.trim() || env["GH_HOST"]?.trim();
  let githubApiOrigin = "https://api.github.com";
  if (enterpriseRaw) {
    try {
      const normalized = normalizeEnterpriseHost(enterpriseRaw);
      if (normalized !== undefined) githubApiOrigin = `https://api.${normalized.host}`;
    } catch {
      // A malformed GH_HOST keeps the public GitHub API origin, as the chat base URL does.
    }
  }
  return `${githubApiOrigin}/copilot_internal/v2/token`;
}

/** Copilot's name for a Claude model that was named as Anthropic does: `claude-opus-5.5` for `claude-opus-5-5`. */
function copilotClaudeId(model: string): string | undefined {
  const parts = /^(claude-(?:[a-z]+-)?\d+)-(\d{1,2}(?:-[a-z].*)?)$/u.exec(model);
  return parts === null ? undefined : `${parts[1]}.${parts[2]}`;
}

/** The model of a chat request's JSON body, and the same body for another model. */
function chatBody(body: unknown): { readonly model: string; readonly withModel: (model: string) => string } | undefined {
  if (typeof body !== "string" || !body.includes('"claude-')) return undefined;
  try {
    const request = JSON.parse(body) as { readonly model?: unknown };
    return typeof request.model === "string" ? { model: request.model, withModel: (model) => JSON.stringify({ ...request, model }) } : undefined;
  } catch {
    return undefined;
  }
}

async function refusesModel(response: Response): Promise<boolean> {
  return response.status === 400 && /model_not_supported|requested model is not supported/iu.test(await response.clone().text().catch(() => ""));
}

/**
 * The fetch a GitHub Copilot OAuth login sends chat requests through. The Copilot chat API does not take the
 * GitHub OAuth token the login stored: it takes a short-lived Copilot API token that GitHub issues for it at
 * `/copilot_internal/v2/token`. This fetch exchanges the GitHub token (refreshing it once on a 401 or 403),
 * caches the Copilot token until a minute before it expires, sends each request with it, and on a 401 from the
 * chat API exchanges again once and resends. Concurrent requests share one exchange. When the exchange names an
 * `endpoints.api` origin (Copilot Business and Enterprise accounts), requests under `compatBaseUrl` go there.
 * A Claude model the API does not know as it was named is asked once more under Copilot's name for it.
 */
export function createCopilotOAuthFetch(options: CopilotOAuthFetchOptions): typeof fetch {
  const { tokenManager, baseFetch, compatBaseUrl } = options;
  const tokenUrl = copilotTokenUrl(options.enterpriseHost, options.env);
  let copilotToken: string | undefined;
  let copilotExpiresAtMs = 0;
  let copilotEndpointBase: string | undefined;
  let copilotInFlight: Promise<boolean> | undefined;
  const takenAs = new Map<string, string>();
  let exchangeStatus: number | undefined;

  const exchangeCopilotToken = async (signal?: AbortSignal): Promise<boolean> => {
    const fetchOnce = async (githubToken: string): Promise<Response> => await tokenRequestFetch(baseFetch)(tokenUrl, {
      method: "GET",
      headers: {
        authorization: `token ${githubToken}`,
        accept: "application/json",
        ...COPILOT_EDITOR_HEADERS,
        "user-agent": "GitHubCopilotChat/0.26.7"
      },
      ...(signal !== undefined ? { signal } : {})
    });
    await tokenManager.ensureFresh(signal);
    const attempted = tokenManager.getToken();
    let response = await fetchOnce(attempted);
    if ((response.status === 401 || response.status === 403) && await tokenManager.refreshOnUnauthorized(attempted, signal)) {
      response = await fetchOnce(tokenManager.getToken());
    }
    // GitHub also answers 403 when it limits requests, and then names a wait or an empty allowance.
    const limited = response.headers.get("retry-after") !== null || response.headers.get("x-ratelimit-remaining") === "0";
    exchangeStatus = response.status === 403 && limited ? 429 : response.status;
    if (!response.ok) return false;
    let raw: unknown;
    try {
      raw = await response.json();
    } catch {
      return false;
    }
    if (typeof raw !== "object" || raw === null) return false;
    const token = Object.hasOwn(raw, "token") ? (raw as { readonly token?: unknown }).token : undefined;
    if (typeof token !== "string" || token.trim().length === 0) return false;
    const expiresAt = Object.hasOwn(raw, "expires_at") ? (raw as { readonly expires_at?: unknown }).expires_at : undefined;
    const endpoints = Object.hasOwn(raw, "endpoints") ? (raw as { readonly endpoints?: unknown }).endpoints : undefined;
    const api = typeof endpoints === "object" && endpoints !== null && Object.hasOwn(endpoints, "api")
      ? (endpoints as { readonly api?: unknown }).api
      : undefined;
    copilotToken = token.trim();
    copilotExpiresAtMs = typeof expiresAt === "number" && Number.isFinite(expiresAt) ? expiresAt * 1000 : Date.now() + 25 * 60_000;
    if (typeof api === "string" && /^https:\/\/[^/\s]+/i.test(api.trim())) {
      copilotEndpointBase = api.trim().replace(/\/+$/u, "");
    }
    return true;
  };

  const ensureCopilotToken = async (forceRefresh: boolean, signal?: AbortSignal): Promise<string> => {
    const cached = copilotToken;
    if (!forceRefresh && cached !== undefined && Date.now() < copilotExpiresAtMs - COPILOT_TOKEN_REFRESH_LEEWAY_MS) return cached;
    if (copilotInFlight === undefined) {
      copilotInFlight = exchangeCopilotToken(signal).finally(() => {
        copilotInFlight = undefined;
      });
    }
    const ok = await copilotInFlight;
    const exchanged = copilotToken;
    if (!ok || exchanged === undefined) {
      if (exchangeStatus === 401) throw new Error(COPILOT_SIGN_IN_ENDED);
      if (exchangeStatus === 403) throw new Error(COPILOT_NO_PLAN);
      if (exchangeStatus === 429) throw Object.assign(new Error(COPILOT_RATE_LIMIT), { retryable: false }); // a try a second later is refused too
      throw new Error(COPILOT_EXCHANGE_FAILED);
    }
    return exchanged;
  };

  const rewriteTarget = (input: RequestInfo | URL): RequestInfo | URL => {
    if (copilotEndpointBase === undefined || compatBaseUrl.length === 0) return input;
    const target = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    // `replace` drops the first occurrence, which `startsWith` puts at the start: the path and query are kept as sent.
    return target.startsWith(compatBaseUrl) ? `${copilotEndpointBase}${target.replace(compatBaseUrl, "")}` : input;
  };

  return (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const signal = init?.signal ?? undefined;
    const asked = chatBody(init?.body);
    const sendWithCopilotToken = async (token: string, model = asked && takenAs.get(asked.model)): Promise<Response> => {
      const headers = new Headers(init?.headers);
      headers.set("authorization", `Bearer ${token}`);
      headers.set("copilot-integration-id", "vscode-chat");
      for (const [name, value] of Object.entries(COPILOT_EDITOR_HEADERS)) headers.set(name, value);
      return await baseFetch(rewriteTarget(input), { ...(init ?? {}), headers, ...(asked !== undefined && model !== undefined ? { body: asked.withModel(model) } : {}) });
    };
    let response = await sendWithCopilotToken(await ensureCopilotToken(false, signal));
    if (response.status === 401) {
      response = await sendWithCopilotToken(await ensureCopilotToken(true, signal));
    }
    const other = asked !== undefined && !takenAs.has(asked.model) ? copilotClaudeId(asked.model) : undefined;
    if (asked !== undefined && other !== undefined && await refusesModel(response) && modelRuleRefusal(options.env, other, "github-copilot", asked.model) === undefined) {
      const again = await sendWithCopilotToken(await ensureCopilotToken(false, signal), other);
      if (await refusesModel(again)) return response;
      if (again.ok) takenAs.set(asked.model, other);
      return again;
    }
    return response;
  }) as typeof fetch;
}
import { tokenRequestFetch } from "./token-request-fetch.js";
