import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { RedactedSecret } from "../connect/redacted-secret.js";
import {
  buildMcpAuthorizeUrl,
  buildMcpNeedsReauthResult,
  classifyMcpReauth,
  extractCodeFromPaste,
  formatMcpReauthNote,
  loginMcpServer,
  logoutMcpServer,
  mcpLoginReceiptLine,
  mcpLogoutReceiptLine,
  refreshMcpServerToken,
  resolveMcpOAuthProvider,
  type McpOAuthProvider
} from "./mcp-oauth.js";
import { getMcpToken, loadMcpOAuthReceipts, setMcpToken } from "./mcp-token-store.js";

/**
 * W3-01 — the MCP OAuth flow, driven entirely offline: the loopback + paste logins run against an
 * injected token endpoint and a callback driver (no real browser, no network), token/refresh/revoke
 * each write a receipt, and the mid-session 401 classifier + copy are pinned.
 */
describe("mcp-oauth", () => {
  let home: string;
  let env: NodeJS.ProcessEnv;

  beforeEach(async () => {
    home = await mkdtemp(path.join(tmpdir(), "omega-mcp-oauth-"));
    env = { ...process.env, OMEGA_HOME: home };
  });
  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  const provider: McpOAuthProvider = {
    authorizeUrl: "https://auth.example.com/authorize",
    tokenUrl: "https://auth.example.com/token",
    clientId: "client-xyz",
    scopes: ["mcp.read", "mcp.write"],
    resource: "https://mcp.example.com/"
  };

  /** A fake token endpoint that records what it was called with and returns a token response. */
  const tokenFetch = (
    body: { access_token?: string; refresh_token?: string | undefined; expires_in?: number; scope?: string } = {},
    status = 200
  ): { fetch: typeof fetch; calls: Array<{ url: string; params: URLSearchParams }> } => {
    const calls: Array<{ url: string; params: URLSearchParams }> = [];
    const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
      calls.push({ url: String(url), params: new URLSearchParams(String(init?.body ?? "")) });
      const payload = {
        access_token: "ACCESS-1",
        refresh_token: "REFRESH-1",
        expires_in: 3600,
        scope: "mcp.read mcp.write",
        ...body
      };
      return new Response(status === 200 ? JSON.stringify(payload) : "denied", {
        status,
        headers: { "content-type": "application/json" }
      });
    }) as unknown as typeof fetch;
    return { fetch: fetchImpl, calls };
  };

  describe("resolveMcpOAuthProvider", () => {
    it("resolves from a configured oauth block (falls back to the server url as the resource)", () => {
      const r = resolveMcpOAuthProvider({
        name: "notion",
        url: "https://mcp.notion.com/",
        oauth: { authorizeUrl: "https://a/x", tokenUrl: "https://a/t", clientId: "c", scopes: ["s"] }
      });
      expect(r.ok).toBe(true);
      if (r.ok) {
        expect(r.provider.resource).toBe("https://mcp.notion.com/");
        expect(r.provider.scopes).toEqual(["s"]);
      }
    });

    it("returns a fix reason when oauth is not configured", () => {
      const r = resolveMcpOAuthProvider({ name: "notion", url: "https://mcp/" });
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.reason).toContain("--oauth-authorize");
        expect(r.reason).toContain("notion");
      }
    });
  });

  it("buildMcpAuthorizeUrl carries PKCE (S256), state and the MCP resource indicator", () => {
    const url = new URL(buildMcpAuthorizeUrl(provider, "http://127.0.0.1:5000/callback", "CHAL", "STATE"));
    expect(url.searchParams.get("client_id")).toBe("client-xyz");
    expect(url.searchParams.get("code_challenge")).toBe("CHAL");
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("state")).toBe("STATE");
    expect(url.searchParams.get("resource")).toBe("https://mcp.example.com/");
    expect(url.searchParams.get("redirect_uri")).toBe("http://127.0.0.1:5000/callback");
  });

  describe("extractCodeFromPaste", () => {
    it("pulls code+state from a full redirect URL", () => {
      expect(extractCodeFromPaste("http://127.0.0.1:9/callback?code=AAA&state=BBB")).toEqual({ code: "AAA", state: "BBB" });
    });
    it("pulls code from a bare ?query", () => {
      expect(extractCodeFromPaste("?code=CCC")).toEqual({ code: "CCC" });
    });
    it("treats a bare token as the code (no state)", () => {
      expect(extractCodeFromPaste("  RAWCODE  ")).toEqual({ code: "RAWCODE" });
    });
    it("returns empty for junk", () => {
      expect(extractCodeFromPaste("")).toEqual({});
    });
  });

  describe("loginMcpServer — loopback", () => {
    it("exchanges the code, stores the token 0600, and writes a grant receipt", async () => {
      const { fetch, calls } = tokenFetch();
      const result = await loginMcpServer({
        server: "notion",
        provider,
        env,
        fetch,
        now: () => 1_000_000,
        openBrowser: () => undefined,
        // The state lives in the authorize URL — echo it back like a real callback would.
        driveCallback: (authorizeUrl) => ({ code: "CODE-1", state: new URL(authorizeUrl).searchParams.get("state") ?? "" })
      });
      expect(result.scopes).toEqual(["mcp.read", "mcp.write"]);
      // Token endpoint hit with the authorization_code grant + PKCE verifier + resource.
      expect(calls[0]!.params.get("grant_type")).toBe("authorization_code");
      expect(calls[0]!.params.get("code")).toBe("CODE-1");
      expect(calls[0]!.params.get("code_verifier")).toBeTruthy();
      expect(calls[0]!.params.get("resource")).toBe("https://mcp.example.com/");

      const stored = getMcpToken("notion", env);
      expect(stored!.accessToken.reveal()).toBe("ACCESS-1");
      expect(stored!.refreshToken!.reveal()).toBe("REFRESH-1");
      expect(stored!.expiresAt).toBe(1_000_000 + 3600 * 1000);
      expect(stored!.source).toBe("login");

      const receipts = loadMcpOAuthReceipts(env);
      expect(receipts).toHaveLength(1);
      expect(receipts[0]!.event).toBe("grant");
      expect(receipts[0]!.server).toBe("notion");
      expect(receipts[0]!.tokenFingerprint).toBeTruthy();
      expect(result.receipt.entryId).toBe(receipts[0]!.entryId);
    });

    it("rejects a CSRF state mismatch and stores nothing", async () => {
      const { fetch } = tokenFetch();
      await expect(
        loginMcpServer({
          server: "notion",
          provider,
          env,
          fetch,
          openBrowser: () => undefined,
          driveCallback: () => ({ code: "CODE-1", state: "WRONG-STATE" })
        })
      ).rejects.toThrow(/state mismatch/);
      expect(getMcpToken("notion", env)).toBeUndefined();
      expect(loadMcpOAuthReceipts(env)).toHaveLength(0);
    });
  });

  describe("loginMcpServer — paste fallback (headless)", () => {
    it("reads the pasted redirect URL and validates its echoed state", async () => {
      const { fetch, calls } = tokenFetch();
      // A real auth server echoes back the same `state` it received in the authorize URL. Capture the
      // authorize URL from the log seam and paste back a redirect carrying that matching state.
      let authUrl = "";
      const result = await loginMcpServer({
        server: "linear",
        provider,
        env,
        paste: true,
        fetch,
        now: () => 500,
        log: (line) => {
          const m = line.match(/https:\/\/\S+/);
          if (m) authUrl = m[0];
        },
        readPaste: async () => {
          const state = new URL(authUrl).searchParams.get("state") ?? "";
          return `http://localhost/callback?code=PASTED&state=${state}`;
        }
      });
      expect(calls[0]!.params.get("code")).toBe("PASTED");
      expect(getMcpToken("linear", env)!.accessToken.reveal()).toBe("ACCESS-1");
      expect(result.scopes.length).toBeGreaterThan(0);
    });

    it("rejects a pasted redirect whose state does not match (CSRF)", async () => {
      const { fetch } = tokenFetch();
      await expect(
        loginMcpServer({
          server: "linear",
          provider,
          env,
          paste: true,
          fetch,
          readPaste: async () => "http://localhost/callback?code=PASTED&state=FORGED"
        })
      ).rejects.toThrow(/state mismatch/);
      expect(getMcpToken("linear", env)).toBeUndefined();
    });

    it("accepts a bare pasted code (no state to check)", async () => {
      const { fetch, calls } = tokenFetch();
      await loginMcpServer({
        server: "linear",
        provider,
        env,
        paste: true,
        fetch,
        readPaste: async () => "  BARECODE  "
      });
      expect(calls[0]!.params.get("code")).toBe("BARECODE");
    });
  });

  describe("refreshMcpServerToken", () => {
    it("rotates the token using the stored refresh token and writes a refresh receipt", async () => {
      setMcpToken(
        {
          server: "notion",
          binding: {
            resource: new URL(provider.resource!).href,
            issuer: new URL(provider.authorizeUrl).href,
            tokenUrl: new URL(provider.tokenUrl).href,
            clientId: provider.clientId
          },
          accessToken: new RedactedSecret("OLD-ACCESS", "t"),
          refreshToken: new RedactedSecret("OLD-REFRESH", "r"),
          tokenUrl: provider.tokenUrl,
          clientId: provider.clientId,
          updatedAt: new Date(0).toISOString(),
          source: "login"
        },
        env
      );
      const { fetch, calls } = tokenFetch({ access_token: "NEW-ACCESS", refresh_token: "NEW-REFRESH" });
      const result = await refreshMcpServerToken({ server: "notion", env, fetch, now: () => 42 });
      expect(calls[0]!.params.get("grant_type")).toBe("refresh_token");
      expect(calls[0]!.params.get("refresh_token")).toBe("OLD-REFRESH");
      expect(result.record.accessToken.reveal()).toBe("NEW-ACCESS");
      expect(getMcpToken("notion", env)!.refreshToken!.reveal()).toBe("NEW-REFRESH");

      const events = loadMcpOAuthReceipts(env).map((r) => r.event);
      expect(events).toEqual(["refresh"]);
    });

    it("keeps a non-rotating provider's original refresh token", async () => {
      setMcpToken(
        {
          server: "notion",
          binding: {
            resource: new URL(provider.resource!).href,
            issuer: new URL(provider.authorizeUrl).href,
            tokenUrl: new URL(provider.tokenUrl).href,
            clientId: provider.clientId
          },
          accessToken: new RedactedSecret("OLD", "t"),
          refreshToken: new RedactedSecret("KEEP-ME", "r"),
          tokenUrl: provider.tokenUrl,
          clientId: provider.clientId,
          updatedAt: new Date(0).toISOString(),
          source: "login"
        },
        env
      );
      const { fetch } = tokenFetch({ refresh_token: undefined });
      await refreshMcpServerToken({ server: "notion", env, fetch });
      expect(getMcpToken("notion", env)!.refreshToken!.reveal()).toBe("KEEP-ME");
    });

    it("throws when there is no stored refresh token", async () => {
      const { fetch } = tokenFetch();
      await expect(refreshMcpServerToken({ server: "nope", env, fetch })).rejects.toThrow(/no refresh token/);
    });

    it("throws on a rejected grant (dead session ⇒ re-login)", async () => {
      setMcpToken(
        {
          server: "notion",
          binding: {
            resource: new URL(provider.resource!).href,
            issuer: new URL(provider.authorizeUrl).href,
            tokenUrl: new URL(provider.tokenUrl).href,
            clientId: provider.clientId
          },
          accessToken: new RedactedSecret("OLD", "t"),
          refreshToken: new RedactedSecret("DEAD", "r"),
          tokenUrl: provider.tokenUrl,
          clientId: provider.clientId,
          updatedAt: new Date(0).toISOString(),
          source: "login"
        },
        env
      );
      const { fetch } = tokenFetch({}, 400);
      await expect(refreshMcpServerToken({ server: "notion", env, fetch })).rejects.toThrow(/token refresh failed: 400/);
    });
  });

  describe("logoutMcpServer", () => {
    it("removes the token and writes a revoke receipt", () => {
      setMcpToken(
        {
          server: "notion",
          accessToken: new RedactedSecret("A", "t"),
          tokenUrl: provider.tokenUrl,
          clientId: provider.clientId,
          updatedAt: new Date(0).toISOString(),
          source: "login"
        },
        env
      );
      const result = logoutMcpServer("notion", env, () => new Date(9));
      expect(result.removed).toBe(true);
      expect(result.receipt!.event).toBe("revoke");
      expect(getMcpToken("notion", env)).toBeUndefined();
    });

    it("is a no-op (no receipt) when nothing was stored", () => {
      const result = logoutMcpServer("ghost", env);
      expect(result.removed).toBe(false);
      expect(result.receipt).toBeUndefined();
      expect(loadMcpOAuthReceipts(env)).toHaveLength(0);
    });
  });

  describe("classifyMcpReauth", () => {
    it("flags 401 / unauthorized / invalid_token as needing re-auth", () => {
      expect(classifyMcpReauth(new Error("MCP HTTP 401: unauthorized"))).toBe(true);
      expect(classifyMcpReauth(new Error("Unauthorized"))).toBe(true);
      expect(classifyMcpReauth(new Error("invalid_token: expired"))).toBe(true);
      expect(classifyMcpReauth("token expired")).toBe(true);
      expect(classifyMcpReauth(new Error("WWW-Authenticate: Bearer"))).toBe(true);
    });
    it("does NOT flag 403 / non-auth errors (no re-login loop)", () => {
      expect(classifyMcpReauth(new Error("MCP HTTP 403: forbidden"))).toBe(false);
      expect(classifyMcpReauth(new Error("MCP HTTP 500: server error"))).toBe(false);
      expect(classifyMcpReauth(new Error("tool failed: bad argument"))).toBe(false);
      expect(classifyMcpReauth(new Error("connection reset (4014 bytes)"))).toBe(false);
    });
  });

  it("buildMcpNeedsReauthResult is a non-retryable structured result naming the fix", () => {
    const r = buildMcpNeedsReauthResult("notion", "MCP HTTP 401: nope");
    expect(r.status).toBe("needs_reauth");
    expect(r.retryable).toBe(false);
    expect(r.server).toBe("notion");
    expect(r.action).toBe("omega mcp login notion");
    expect(r.detail).toContain("401");
  });

  it("copy is true to the mechanism", () => {
    expect(formatMcpReauthNote("notion")).toBe(
      "⚠ MCP notion needs re-auth — run: omega mcp login notion (then /mcp reconnect notion)"
    );
    expect(mcpLoginReceiptLine({ server: "notion", record: {} as never, receipt: { entryId: "mcp-oauth-000000000000-notion" } as never, scopes: ["a", "b"] })).toContain(
      "grant receipt mcp-oauth-000000000000-notion"
    );
    expect(mcpLogoutReceiptLine({ server: "notion", removed: false })).toContain("nothing to revoke");
  });
});
