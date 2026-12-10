import type { ConnectVendor } from "./store.js";

/**
 * Pinned per-provider OAuth configuration. EVERY external endpoint / client id lives ONLY here, so a
 * provider change is a one-file edit (the security review's drift guardrail). Values are grounded in
 * the verified research (`09-connect-prd.md` §4, `10-connect-architecture.md` §2); each carries the
 * findings confidence. The one entry is the FIRST-PARTY public client id of the official Codex CLI —
 * using it from a third-party tool is the ToS gray area gated behind the explicit `tosAcknowledged`
 * opt-in.
 *
 * There is NO Anthropic entry. Anthropic does not permit third-party
 * developers to offer Claude.ai login in their own applications or to route requests through Free,
 * Pro or Max plan credentials, so Omega holds no Claude OAuth client. `omega login claude` signs in to
 * the Anthropic Console for an API key, and a Claude plan is used through Claude Code itself
 * (`omega code-worker chat --provider claude-code`).
 *
 * Caveat encoded here (do not "fix" without re-verifying against the installed CLI):
 *  - OpenAI's first-party client may `403 unsupported_country_region_territory` for a non-first-party
 *    caller; OpenAI OAuth is best-effort and must fall through to the API-key path.
 */
export interface ConnectOAuthProviderConfig {
  readonly vendor: ConnectVendor;
  readonly clientId: string;
  readonly authorizeUrl: string;
  readonly tokenUrl: string;
  readonly scopes: readonly string[];
  /**
   * The EXACT loopback redirect URI the provider's OAuth client is registered with. When set, the
   * login binds the loopback server to this exact host:port and serves this exact path (the client
   * rejects any other redirect). When absent, an OS-assigned port + `/callback` is used (RFC 8252).
   * OpenAI/Codex pins `http://localhost:1455/auth/callback`; a non-matching redirect is rejected with
   * "Redirect URI … is not supported by client".
   */
  readonly redirectUri?: string;
  /** Confidence in these literals, from the research. */
  readonly confidence: "high" | "medium" | "low";
  /** True when this path is known best-effort (may fail at the token step). */
  readonly bestEffort?: boolean;
  /** A short honest caveat surfaced to the user / logged in design. */
  readonly caveat?: string;
}

/**
 * OAuth (subscription) provider configs. Only OpenAI (the ChatGPT account, Codex) has one; every other
 * vendor has no entry (Partial), so an OAuth login for it is refused — it authenticates by API key.
 */
export const CONNECT_OAUTH_PROVIDERS: Partial<Record<ConnectVendor, ConnectOAuthProviderConfig>> = {
  openai: {
    vendor: "openai",
    // Verified from openai/codex source (research confidence: high), but the login may 403 for a
    // non-first-party caller (region/client gating) — best-effort only.
    clientId: "app_EMoamEEZ73f0CkXaXp7hrann",
    authorizeUrl: "https://auth.openai.com/oauth/authorize",
    tokenUrl: "https://auth.openai.com/oauth/token",
    // Codex's OAuth client is registered ONLY with this exact loopback redirect (fixed port + path);
    // a dynamic-port redirect is rejected ("Redirect URI … is not supported by client").
    redirectUri: "http://localhost:1455/auth/callback",
    scopes: ["openid", "profile", "email", "offline_access"],
    confidence: "high",
    bestEffort: true,
    caveat:
      "OpenAI's first-party Codex client may reject a third-party caller with 403 " +
      "unsupported_country_region_territory; and a ChatGPT-subscription token targets an undocumented " +
      "backend Omega does not support. Prefer an OpenAI API key."
  }
};
