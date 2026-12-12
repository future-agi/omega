import type { ConnectVendor } from "./store.js";

/**
 * How a provider completes OAuth when no local browser / loopback callback is available
 * (over SSH, in CI, in containers, or when `--device` / `--headless` is passed).
 *
 * - `"device-code"`: RFC 8628 Device Authorization Grant (poll token endpoint with `device_code`).
 * - `"code-paste"`: PKCE S256 authorize URL printed for the user to open on any device, then paste
 *   the returned authorization code (or `code#state`) into the terminal.
 */
export type OAuthHeadlessMode = "device-code" | "code-paste";

/**
 * Pinned per-provider OAuth configuration. EVERY external endpoint and public client id lives
 * ONLY here so provider updates stay a single-file edit.
 *
 * SECURITY: NEVER embed OAuth client secrets here. Every entry uses a public PKCE / Device OAuth
 * client id (and honors an optional `OMEGA_OAUTH_<VENDOR>_CLIENT_ID` env override or `--client-id`).
 */
export interface ConnectOAuthProviderConfig {
  readonly vendor: ConnectVendor;
  /** Human-readable provider / subscription label shown in CLI and TUI menus. */
  readonly label?: string;
  /** Public OAuth client id (never a client secret). */
  readonly clientId: string;
  /** Optional environment variable overriding `clientId`. */
  readonly clientIdEnv?: string;
  /** Browser PKCE S256 authorization endpoint. */
  readonly authorizeUrl: string;
  /** Token exchange and refresh endpoint. */
  readonly tokenUrl: string;
  /** RFC 8628 device authorization endpoint (for `headlessMode: "device-code"`). */
  readonly deviceAuthorizationUrl?: string;
  /** Optional fallback verification URL displayed during device-code login. */
  readonly verificationUri?: string;
  /** OAuth scopes requested. */
  readonly scopes: readonly string[];
  /**
   * The EXACT loopback redirect URI the provider's OAuth client is registered with. When set,
   * browser login binds 127.0.0.1 to this exact port and serves this exact path. When absent, an
   * OS-assigned port + `/callback` is used (RFC 8252).
   */
  readonly redirectUri?: string;
  /**
   * Redirect URI used in headless manual code-paste mode when the provider supplies a hosted
   * code-display callback page (e.g. Anthropic's `https://console.anthropic.com/oauth/code/callback`).
   */
  readonly headlessRedirectUri?: string;
  /** How headless / SSH / CI / container sign-in completes without a local browser. */
  readonly headlessMode?: OAuthHeadlessMode;
  /** Preferred flow in interactive desktop sessions ("browser" vs "device-code"). */
  readonly defaultFlow?: "browser" | "device-code";
  /** Query parameter name for the redirect URI in `authorizeUrl` (default: `"redirect_uri"`). */
  readonly redirectParamName?: "redirect_uri" | "callback_url";
  /** Wire encoding for POST requests to `tokenUrl` (`"form"` or `"json"`; default: `"form"`). */
  readonly tokenContentType?: "form" | "json";
  /**
   * Credential authMode persisted in `~/.omega/connect.json`:
   * - `"oauth"` (default): stores OAuth access/refresh tokens with automatic refresh.
   * - `"apiKey"`: OAuth PKCE exchanges the code for a user-owned API key (e.g. OpenRouter).
   */
  readonly resultAuthMode?: "oauth" | "apiKey";
  /** Additional static query parameters appended to `authorizeUrl`. */
  readonly extraAuthorizeParams?: Readonly<Record<string, string>>;
  /** True when the provider supports an enterprise host override (`--enterprise-url` / `GH_HOST`). */
  readonly supportsEnterpriseHost?: boolean;
  /** Short plan / program badge displayed in `/login` and docs. */
  readonly planLabel?: string;
  /** Vendor-specific terms notice shown ONLY for this vendor before OAuth sign-in. */
  readonly termsNotice?: string;
  /** Confidence in these endpoints/literals. */
  readonly confidence: "high" | "medium" | "low";
  /** True when this path is known best-effort or pilot. */
  readonly bestEffort?: boolean;
  /** Short honest caveat surfaced to the user. */
  readonly caveat?: string;
}

/**
 * OAuth / subscription provider configs. Only vendors present in this table accept `--oauth`;
 * any other vendor is refused BEFORE the terms gate with a vendor-specific message pointing to
 * `omega login <vendor> --api-key`.
 */
export const CONNECT_OAUTH_PROVIDERS: Partial<Record<ConnectVendor, ConnectOAuthProviderConfig>> = {
  openai: {
    vendor: "openai",
    label: "ChatGPT (OpenAI)",
    clientId: "app_EMoamEEZ73f0CkXaXp7hrann",
    clientIdEnv: "OMEGA_OAUTH_OPENAI_CLIENT_ID",
    authorizeUrl: "https://auth.openai.com/oauth/authorize",
    tokenUrl: "https://auth.openai.com/oauth/token",
    deviceAuthorizationUrl: "https://auth.openai.com/oauth/device/code",
    verificationUri: "https://auth.openai.com/codex/device",
    redirectUri: "http://localhost:1455/auth/callback",
    scopes: ["openid", "profile", "email", "offline_access"],
    headlessMode: "device-code",
    defaultFlow: "browser",
    resultAuthMode: "oauth",
    planLabel: "Sign in with ChatGPT (Plus / Pro)",
    termsNotice:
      "Sign in with ChatGPT uses your ChatGPT subscription through OpenAI's OAuth flow. " +
      "Usage is subject to OpenAI's ChatGPT subscription terms and plan rate limits, and may " +
      "be region gated. The API-key path offers metered billing and standard API data terms.",
    confidence: "high",
    bestEffort: true,
    caveat:
      "Sign in with ChatGPT routes through your ChatGPT plan limits and may be region-gated; " +
      "prefer an OpenAI API key (`omega login openai --api-key`) for metered API billing."
  },
  anthropic: {
    vendor: "anthropic",
    label: "Claude Pro/Max (Anthropic)",
    clientId: "9d1c250a-e61b-44d9-88ed-5944d1962f5e",
    clientIdEnv: "OMEGA_OAUTH_ANTHROPIC_CLIENT_ID",
    authorizeUrl: "https://claude.ai/oauth/authorize",
    tokenUrl: "https://console.anthropic.com/v1/oauth/token",
    headlessRedirectUri: "https://console.anthropic.com/oauth/code/callback",
    scopes: ["org:create_api_key", "user:profile", "user:inference"],
    headlessMode: "code-paste",
    defaultFlow: "browser",
    tokenContentType: "json",
    resultAuthMode: "oauth",
    planLabel: "Claude Pro / Max (OAuth PKCE)",
    termsNotice:
      "Anthropic Claude Pro/Max OAuth signs in with your Claude subscription via OAuth 2.0 PKCE. " +
      "Usage is subject to Anthropic's consumer subscription terms and plan rate limits. " +
      "For metered API billing and commercial API terms, use `omega login anthropic --api-key`, " +
      "or run your own local Claude Code binary via `omega login --reuse`.",
    confidence: "high",
    caveat:
      "Claude Pro/Max OAuth is subject to subscription plan limits. You can also use an Anthropic " +
      "API key (`omega login anthropic --api-key`) or local Claude Code (`omega login --reuse`)."
  },
  "github-copilot": {
    vendor: "github-copilot",
    label: "GitHub Copilot",
    clientId: "Iv1.b507a08c87ecfe98",
    clientIdEnv: "OMEGA_OAUTH_GITHUB_CLIENT_ID",
    authorizeUrl: "https://github.com/login/oauth/authorize",
    tokenUrl: "https://github.com/login/oauth/access_token",
    deviceAuthorizationUrl: "https://github.com/login/device/code",
    verificationUri: "https://github.com/login/device",
    scopes: ["read:user"],
    headlessMode: "device-code",
    defaultFlow: "device-code",
    resultAuthMode: "oauth",
    supportsEnterpriseHost: true,
    planLabel: "GitHub Copilot (GitHub.com & Enterprise)",
    termsNotice:
      "GitHub Copilot OAuth signs in with your GitHub account (GitHub.com or GitHub Enterprise via " +
      "`--enterprise-url` / `GH_HOST`) using Device OAuth. Usage is governed by GitHub Copilot " +
      "subscription terms and your organization's Copilot policies. You can also authenticate with a " +
      "token via `omega login github-copilot --api-key`.",
    confidence: "high",
    caveat:
      "GitHub Enterprise Server requires `--enterprise-url <url>` or `GH_HOST=<hostname>`."
  },
  xai: {
    vendor: "xai",
    label: "xAI (SuperGrok / X Premium)",
    clientId: "omega-xai-cli",
    clientIdEnv: "OMEGA_OAUTH_XAI_CLIENT_ID",
    authorizeUrl: "https://accounts.x.ai/oauth/authorize",
    tokenUrl: "https://accounts.x.ai/oauth/token",
    deviceAuthorizationUrl: "https://accounts.x.ai/oauth/device/code",
    verificationUri: "https://accounts.x.ai/device",
    scopes: ["openid", "profile", "offline_access", "api:inference"],
    headlessMode: "device-code",
    defaultFlow: "device-code",
    resultAuthMode: "oauth",
    planLabel: "SuperGrok / X Premium (Device OAuth)",
    termsNotice:
      "xAI OAuth signs in with your SuperGrok or X Premium subscription via device-code OAuth with " +
      "automatic token refresh. Usage is governed by xAI's consumer subscription terms and rate limits. " +
      "Use `omega login xai --api-key` (option B) for metered xAI API billing.",
    confidence: "medium",
    bestEffort: true,
    caveat:
      "SuperGrok / X Premium OAuth requires an eligible subscription; an xAI API key (`omega login xai --api-key`) remains available as option B."
  },
  google: {
    vendor: "google",
    label: "Google Gemini (AI Ultra — pilot)",
    clientId: "omega-gemini-cli",
    clientIdEnv: "OMEGA_OAUTH_GOOGLE_CLIENT_ID",
    authorizeUrl: "https://accounts.google.com/o/oauth2/v2/auth",
    tokenUrl: "https://oauth2.googleapis.com/token",
    deviceAuthorizationUrl: "https://oauth2.googleapis.com/device/code",
    verificationUri: "https://www.google.com/device",
    scopes: ["openid", "email", "https://www.googleapis.com/auth/generative-language"],
    extraAuthorizeParams: { access_type: "offline", prompt: "consent" },
    headlessMode: "device-code",
    defaultFlow: "browser",
    resultAuthMode: "oauth",
    planLabel: "Google Gemini AI Ultra (pilot)",
    termsNotice:
      "Google Gemini OAuth (pilot, Sign in with Google / ai.dev/connect) is covered by Google's " +
      "Unpaid Services Terms: prompts and code sent through this sign-in may be logged for training " +
      "and product improvement by Google. Use `omega login google --api-key` with a paid " +
      "Gemini API key (or Vertex AI) for paid data terms.",
    confidence: "high",
    bestEffort: true,
    caveat:
      "Pilot: Google's Unpaid Services Terms apply (prompts/code may be logged for training). Use `omega login google --api-key` for paid data terms."
  },
  openrouter: {
    vendor: "openrouter",
    label: "OpenRouter",
    clientId: "omega-cli",
    clientIdEnv: "OMEGA_OAUTH_OPENROUTER_CLIENT_ID",
    authorizeUrl: "https://openrouter.ai/auth",
    tokenUrl: "https://openrouter.ai/api/v1/auth/keys",
    scopes: [],
    headlessMode: "code-paste",
    defaultFlow: "browser",
    redirectParamName: "callback_url",
    tokenContentType: "json",
    resultAuthMode: "apiKey",
    planLabel: "OpenRouter (OAuth PKCE → API key)",
    termsNotice:
      "OpenRouter OAuth PKCE signs in through openrouter.ai/auth and exchanges the authorization code " +
      "for a user-owned OpenRouter API key stored in ~/.omega/connect.json (mode 0600). Usage is billed " +
      "directly to your OpenRouter account under OpenRouter's terms. You can also paste an existing key " +
      "with `omega login openrouter --api-key`.",
    confidence: "high"
  }
};

/** Ordered list of Connect vendors that support OAuth / subscription sign-in. */
export const CONNECT_OAUTH_VENDORS: readonly ConnectVendor[] = [
  "openai",
  "anthropic",
  "github-copilot",
  "xai",
  "google",
  "openrouter"
];

/**
 * Normalize a GitHub Enterprise Server URL or hostname (from `--enterprise-url` or `GH_HOST`)
 * to its HTTPS origin + bare hostname. Rejects non-http(s) schemes and returns `undefined` for
 * github.com or empty values.
 */
export function normalizeEnterpriseHost(raw: string | undefined): { readonly origin: string; readonly host: string } | undefined {
  const trimmed = raw?.trim() ?? "";
  if (trimmed.length === 0) return undefined;
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(withScheme);
  } catch {
    throw new Error(`Invalid enterprise URL "${trimmed}". Pass a hostname or https:// URL (e.g. https://github.company.example).`);
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error(`Unsupported enterprise URL scheme "${parsed.protocol}". Use https://.`);
  }
  const host = parsed.host.toLowerCase();
  if (host === "github.com" || host === "www.github.com") {
    return undefined;
  }
  return { origin: `${parsed.protocol}//${host}`, host };
}

/**
 * Resolve the effective OAuth provider configuration for `vendor`, applying any env/flag
 * public `clientId` override and (for GitHub Copilot) any GitHub Enterprise host override
 * (`--enterprise-url` or `GH_HOST`).
 */
export function resolveOAuthProviderConfig(
  vendor: ConnectVendor,
  options: {
    readonly env?: NodeJS.ProcessEnv;
    readonly clientId?: string;
    readonly enterpriseUrl?: string;
  } = {}
): ConnectOAuthProviderConfig | undefined {
  const base = CONNECT_OAUTH_PROVIDERS[vendor];
  if (base === undefined) return undefined;

  const env = options.env ?? process.env;
  const envClientId = base.clientIdEnv !== undefined ? env[base.clientIdEnv]?.trim() : undefined;
  const clientId =
    options.clientId?.trim() ||
    (envClientId && envClientId.length > 0 ? envClientId : undefined) ||
    base.clientId;

  let resolved: ConnectOAuthProviderConfig = clientId !== base.clientId ? { ...base, clientId } : base;

  if (base.supportsEnterpriseHost) {
    const rawHost = options.enterpriseUrl?.trim() || env["GH_HOST"]?.trim();
    const enterprise = normalizeEnterpriseHost(rawHost);
    if (enterprise !== undefined) {
      resolved = {
        ...resolved,
        authorizeUrl: `${enterprise.origin}/login/oauth/authorize`,
        tokenUrl: `${enterprise.origin}/login/oauth/access_token`,
        deviceAuthorizationUrl: `${enterprise.origin}/login/device/code`,
        verificationUri: `${enterprise.origin}/login/device`
      };
    }
  }

  return resolved;
}

/** Return the vendor-specific OAuth terms notice for `vendor`, or `undefined` if OAuth is unsupported. */
export function oauthTermsNoticeForVendor(vendor: ConnectVendor): string | undefined {
  return CONNECT_OAUTH_PROVIDERS[vendor]?.termsNotice;
}
