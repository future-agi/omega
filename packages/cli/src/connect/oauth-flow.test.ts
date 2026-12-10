import { describe, expect, it } from "vitest";
import {
  buildAuthorizeUrl,
  exchangeCodeForTokens,
  generatePkce,
  parseChatGptAccountId,
  refreshTokens,
  runOAuthLogin,
  safeStateEqual,
  OAuthError
} from "./oauth-flow.js";
import { CONNECT_OAUTH_PROVIDERS, type ConnectOAuthProviderConfig } from "./providers.js";

// A neutral provider for the generic PKCE flow (dynamic loopback port, no pinned redirect). It is not
// a real vendor: Connect holds no Anthropic OAuth client, and these tests never send a request.
const TEST_PROVIDER: ConnectOAuthProviderConfig = {
  vendor: "anthropic",
  clientId: "omega-test-client",
  authorizeUrl: "https://auth.example.test/oauth/authorize",
  tokenUrl: "https://auth.example.test/oauth/token",
  scopes: ["test:read", "test:write"],
  confidence: "high"
};

/** A fetch stub for the token endpoint that asserts the PKCE/grant params and returns tokens. */
function tokenFetchStub(
  onBody: (params: URLSearchParams) => void,
  response: Record<string, unknown>,
  status = 200
): typeof fetch {
  return (async (_url: string, init?: RequestInit) => {
    onBody(new URLSearchParams(String(init?.body ?? "")));
    return {
      ok: status >= 200 && status < 300,
      status,
      json: async () => response,
      text: async () => JSON.stringify(response)
    } as Response;
  }) as unknown as typeof fetch;
}

describe("PKCE + authorize URL", () => {
  it("generates an S256 challenge from the verifier and a distinct state", () => {
    const a = generatePkce();
    const b = generatePkce();
    expect(a.verifier).not.toBe(a.challenge);
    expect(a.verifier).not.toBe(b.verifier); // high-entropy, unique per attempt
    expect(a.state).not.toBe(b.state);
    expect(a.challenge.length).toBeGreaterThan(20);
  });

  it("builds an authorize URL with client_id, S256 challenge, redirect, scope, state", () => {
    const pkce = generatePkce();
    const url = new URL(buildAuthorizeUrl(TEST_PROVIDER, "http://127.0.0.1:5599/callback", pkce));
    expect(url.origin + url.pathname).toBe("https://auth.example.test/oauth/authorize");
    expect(url.searchParams.get("client_id")).toBe(TEST_PROVIDER.clientId);
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("code_challenge")).toBe(pkce.challenge);
    expect(url.searchParams.get("redirect_uri")).toBe("http://127.0.0.1:5599/callback");
    expect(url.searchParams.get("state")).toBe(pkce.state);
    expect(url.searchParams.get("scope")).toBe("test:read test:write");
  });

  it("parseChatGptAccountId extracts the account id from the id_token JWT (and fails closed)", () => {
    const jwt = (claims: Record<string, unknown>): string =>
      `eyJhbGciOiJub25lIn0.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.sig`;
    // The nested Codex claim path.
    expect(parseChatGptAccountId(jwt({ "https://api.openai.com/auth": { chatgpt_account_id: "acct_9" } }))).toBe("acct_9");
    // A flat fallback claim.
    expect(parseChatGptAccountId(jwt({ chatgpt_account_id: "acct_flat" }))).toBe("acct_flat");
    // Missing / malformed → undefined (the caller proceeds without the header).
    expect(parseChatGptAccountId(jwt({ sub: "user" }))).toBeUndefined();
    expect(parseChatGptAccountId("not-a-jwt")).toBeUndefined();
    expect(parseChatGptAccountId(undefined)).toBeUndefined();
    expect(parseChatGptAccountId("a.@@@.c")).toBeUndefined();
  });

  it("safeStateEqual is true only for identical states", () => {
    expect(safeStateEqual("abc123", "abc123")).toBe(true);
    expect(safeStateEqual("abc123", "abc124")).toBe(false);
    expect(safeStateEqual("abc", "abcd")).toBe(false);
  });
});

describe("token exchange + refresh", () => {
  it("exchanges code+verifier for tokens and derives an absolute expiry", async () => {
    let seen: URLSearchParams | undefined;
    const fetchImpl = tokenFetchStub(
      (p) => (seen = p),
      { access_token: "sk-ant-oat01-NEWaccess", refresh_token: "sk-ant-ort01-NEWrefresh", expires_in: 3600 }
    );
    const result = await exchangeCodeForTokens({
      provider: TEST_PROVIDER,
      code: "auth-code-xyz",
      verifier: "verifier-abc",
      redirectUri: "http://127.0.0.1:1/callback",
      fetch: fetchImpl,
      now: () => 1_000_000
    });
    // The request carried the PKCE verifier + auth-code grant (not a secret in the assertion).
    expect(seen?.get("grant_type")).toBe("authorization_code");
    expect(seen?.get("code")).toBe("auth-code-xyz");
    expect(seen?.get("code_verifier")).toBe("verifier-abc");
    // Tokens come back wrapped + redacted; expiry is now + expires_in*1000.
    expect(result.accessToken.reveal()).toBe("sk-ant-oat01-NEWaccess");
    expect(result.refreshToken?.reveal()).toBe("sk-ant-ort01-NEWrefresh");
    expect(result.expiresAt).toBe(1_000_000 + 3_600_000);
    expect(JSON.stringify(result)).not.toContain("NEWaccess");
  });

  it("refresh uses grant_type=refresh_token; a non-OK response throws (session dead, no silent retry)", async () => {
    const ok = tokenFetchStub((p) => expect(p.get("grant_type")).toBe("refresh_token"), {
      access_token: "rotated-access",
      refresh_token: "rotated-refresh",
      expires_in: 3600
    });
    const rotated = await refreshTokens({ provider: TEST_PROVIDER, refreshToken: "old-refresh", fetch: ok, now: () => 0 });
    expect(rotated.accessToken.reveal()).toBe("rotated-access");

    const bad = tokenFetchStub(() => undefined, { error: "invalid_grant" }, 400);
    await expect(
      refreshTokens({ provider: TEST_PROVIDER, refreshToken: "revoked", fetch: bad, now: () => 0 })
    ).rejects.toBeInstanceOf(OAuthError);
  });
});

describe("runOAuthLogin (loopback flow, offline)", () => {
  it("drives the full flow via autoCallback against a mock token server — no real browser/network", async () => {
    let exchanged = false;
    const fetchImpl = tokenFetchStub(
      () => (exchanged = true),
      { access_token: "flow-access-token", refresh_token: "flow-refresh", expires_in: 3600 }
    );
    const result = await runOAuthLogin({
      provider: TEST_PROVIDER,
      fetch: fetchImpl,
      now: () => 500,
      // The mock "browser": echo back the state from the authorize URL with a valid code.
      autoCallback: (authorizeUrl) => {
        const state = new URL(authorizeUrl).searchParams.get("state") ?? "";
        return { code: "mock-auth-code", state };
      }
    });
    expect(exchanged).toBe(true);
    expect(result.accessToken.reveal()).toBe("flow-access-token");
    expect(result.expiresAt).toBe(500 + 3_600_000);
  });

  it("rejects a state mismatch (CSRF guard)", async () => {
    await expect(
      runOAuthLogin({
        provider: TEST_PROVIDER,
        fetch: tokenFetchStub(() => undefined, {}),
        autoCallback: () => ({ code: "c", state: "WRONG-STATE" })
      })
    ).rejects.toThrow(/state mismatch/i);
  });

  it("honors a provider's pinned fixed redirect URI through authorize + token exchange", async () => {
    // The fix for "Redirect URI … is not supported by client": a provider may pin the EXACT redirect
    // its OAuth client is registered with (Codex's http://localhost:1455/auth/callback). Use a free
    // test port so the bind succeeds deterministically.
    const provider = { ...TEST_PROVIDER, redirectUri: "http://127.0.0.1:53117/auth/callback" };
    let exchangeRedirect: string | null = null;
    const fetchImpl = tokenFetchStub(
      (p) => { exchangeRedirect = p.get("redirect_uri"); },
      { access_token: "fixed-redirect-token", expires_in: 3600 }
    );
    let authorizeRedirect: string | null = null;
    const result = await runOAuthLogin({
      provider,
      fetch: fetchImpl,
      now: () => 0,
      autoCallback: (authorizeUrl) => {
        authorizeRedirect = new URL(authorizeUrl).searchParams.get("redirect_uri");
        return { code: "c", state: new URL(authorizeUrl).searchParams.get("state") ?? "" };
      }
    });
    expect(authorizeRedirect).toBe("http://127.0.0.1:53117/auth/callback"); // authorize uses the fixed redirect
    expect(exchangeRedirect).toBe("http://127.0.0.1:53117/auth/callback"); // and so does the token exchange
    expect(result.accessToken.reveal()).toBe("fixed-redirect-token");
  });

  it("binds the EXACT fixed port + callback path and resolves a real loopback callback", async () => {
    const port = 53118;
    const provider = { ...TEST_PROVIDER, redirectUri: `http://127.0.0.1:${port}/auth/callback` };
    const fetchImpl = tokenFetchStub(() => undefined, { access_token: "real-callback-token", expires_in: 3600 });
    const result = await runOAuthLogin({
      provider,
      fetch: fetchImpl,
      now: () => 0,
      timeoutMs: 5000,
      // The "browser": after openBrowser returns (so waitForCallback's listener is attached), hit the
      // EXACT fixed path on the bound port — proving the server bound 53118 and serves /auth/callback.
      openBrowser: (authorizeUrl) => {
        const state = new URL(authorizeUrl).searchParams.get("state") ?? "";
        setTimeout(() => {
          void fetch(`http://127.0.0.1:${port}/auth/callback?code=realcode&state=${encodeURIComponent(state)}`);
        }, 25);
      }
    });
    expect(result.accessToken.reveal()).toBe("real-callback-token");
  });

  it("binds 127.0.0.1 even when the pinned redirect says localhost (fixes the IPv6 ECONNREFUSED)", async () => {
    // Repro of the user's "localhost refused to connect" on the ChatGPT path: the redirect is
    // localhost:<port>/auth/callback (what OpenAI validates), but the loopback server must bind IPv4
    // 127.0.0.1 — binding "localhost" can land on IPv6 ::1 while the browser hits 127.0.0.1.
    const port = 53119;
    const provider = { ...TEST_PROVIDER, redirectUri: `http://localhost:${port}/auth/callback` };
    const fetchImpl = tokenFetchStub(() => undefined, { access_token: "localhost-bind-token", expires_in: 3600 });
    const result = await runOAuthLogin({
      provider,
      fetch: fetchImpl,
      now: () => 0,
      timeoutMs: 5000,
      openBrowser: (authorizeUrl) => {
        // The redirect_uri OpenAI sees is still the registered `localhost` one.
        expect(new URL(authorizeUrl).searchParams.get("redirect_uri")).toBe(`http://localhost:${port}/auth/callback`);
        const state = new URL(authorizeUrl).searchParams.get("state") ?? "";
        // The browser connects to IPv4 127.0.0.1 (where the server is actually bound) and resolves.
        setTimeout(() => {
          void fetch(`http://127.0.0.1:${port}/auth/callback?code=cb&state=${encodeURIComponent(state)}`);
        }, 25);
      }
    });
    expect(result.accessToken.reveal()).toBe("localhost-bind-token");
  });

  it("surfaces a 403 from the token endpoint as an OAuthError carrying the status (OpenAI region gate)", async () => {
    const openai = CONNECT_OAUTH_PROVIDERS.openai!;
    const fetch403 = tokenFetchStub(() => undefined, { error: "unsupported_country_region_territory" }, 403);
    await expect(
      runOAuthLogin({
        provider: openai,
        fetch: fetch403,
        autoCallback: (url) => ({ code: "c", state: new URL(url).searchParams.get("state") ?? "" })
      })
    ).rejects.toMatchObject({ status: 403 });
  });
});
