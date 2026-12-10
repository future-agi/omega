import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { getMcpToken, mcpTokenStorePath } from "./mcp-token-store.js";
import { loginMcpServer, logoutMcpServer, McpOAuthError, refreshMcpServerToken } from "./mcp-oauth.js";

/**
 * mcp-oauth against a REAL local OAuth 2.1 server: /authorize redirects with a code, /token verifies the
 * PKCE S256 verifier against the challenge it saw and rotates refresh tokens. The "browser" is a real HTTP
 * client following the redirect to the real loopback callback.
 */
describe("MCP OAuth against a real local authorization server", () => {
  let auth: Server | undefined;
  afterEach(async () => {
    await new Promise<void>((r) => (auth ? auth.close(() => r()) : r()));
    auth = undefined;
  });

  interface Seen { challenge?: string | undefined; resource?: string | null; tokenCalls: number; grants: string[]; verifierOk?: boolean }

  async function startAuthServer(opts: { wrongState?: boolean; rejectRefresh?: boolean } = {}): Promise<{ base: string; seen: Seen }> {
    const seen: Seen = { tokenCalls: 0, grants: [] };
    let refreshGeneration = 0;
    auth = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/authorize") {
        seen.challenge = url.searchParams.get("code_challenge") ?? undefined;
        seen.resource = url.searchParams.get("resource");
        const redirect = new URL(url.searchParams.get("redirect_uri") ?? "");
        redirect.searchParams.set("code", "the-auth-code");
        redirect.searchParams.set("state", opts.wrongState === true ? "forged-state" : url.searchParams.get("state") ?? "");
        res.writeHead(302, { location: redirect.toString() });
        res.end();
        return;
      }
      if (url.pathname === "/token" && req.method === "POST") {
        let body = "";
        req.on("data", (c) => (body += c));
        req.on("end", () => {
          seen.tokenCalls += 1;
          const form = new URLSearchParams(body);
          const grant = form.get("grant_type") ?? "";
          seen.grants.push(grant);
          res.setHeader("content-type", "application/json");
          if (grant === "authorization_code") {
            const expected = createHash("sha256").update(form.get("code_verifier") ?? "").digest("base64url");
            seen.verifierOk = expected === seen.challenge && form.get("code") === "the-auth-code";
            if (!seen.verifierOk) { res.writeHead(400); res.end(JSON.stringify({ error: "invalid_grant" })); return; }
            res.end(JSON.stringify({ access_token: "access-1", refresh_token: "refresh-1", expires_in: 3600, scope: "read write" }));
            return;
          }
          if (grant === "refresh_token") {
            if (opts.rejectRefresh === true || form.get("refresh_token") !== `refresh-${refreshGeneration + 1}`) {
              res.writeHead(400); res.end(JSON.stringify({ error: "invalid_grant" })); return;
            }
            refreshGeneration += 1;
            res.end(JSON.stringify({ access_token: `access-${refreshGeneration + 1}`, refresh_token: `refresh-${refreshGeneration + 1}`, expires_in: 3600 }));
            return;
          }
          res.writeHead(400); res.end(JSON.stringify({ error: "unsupported_grant_type" }));
        });
        return;
      }
      res.writeHead(404); res.end();
    });
    await new Promise<void>((r) => auth!.listen(0, "127.0.0.1", r));
    return { base: `http://127.0.0.1:${(auth!.address() as AddressInfo).port}`, seen };
  }

  const provider = (base: string) => ({ authorizeUrl: `${base}/authorize`, tokenUrl: `${base}/token`, clientId: "omega-test", scopes: ["read", "write"], resource: "https://mcp.example/api" });
  // OMEGA_HOME too: the token store resolves Omega's home from OMEGA_HOME, else the process's own home directory (not
  // this env's HOME), so without it every run wrote the developer's real ~/.omega.
  const envFor = () => {
    const home = mkdtempSync(path.join(tmpdir(), "omega-mcp-oauth-"));
    return { HOME: home, OMEGA_HOME: path.join(home, ".omega"), PATH: process.env.PATH ?? "" } as NodeJS.ProcessEnv;
  };
  /** The "browser": GET the authorize URL, then GET the redirect target (the loopback callback). */
  const browser = (authorizeUrl: string): void => {
    // Like a real browser launch: returns at once, then follows the redirect in the background.
    setTimeout(() => {
      void fetch(authorizeUrl, { redirect: "manual" }).then((first) => fetch(first.headers.get("location")!));
    }, 20);
  };

  it("logs in over loopback with PKCE, stores the token 0600, then refreshes (rotating) and logs out", async () => {
    const { base, seen } = await startAuthServer();
    const env = envFor();
    const login = await loginMcpServer({ server: "demo", provider: provider(base), env, openBrowser: browser });
    expect(seen.verifierOk).toBe(true);
    expect(seen.resource).toBe("https://mcp.example/api");
    expect(login.scopes).toEqual(["read", "write"]);
    const stored = getMcpToken("demo", env)!;
    expect(stored.accessToken.reveal()).toBe("access-1");
    expect(JSON.stringify(stored)).not.toContain("access-1"); // RedactedSecret never serialises

    const refreshed = await refreshMcpServerToken({ server: "demo", env });
    expect(refreshed.record.accessToken.reveal()).toBe("access-2");
    expect(getMcpToken("demo", env)!.refreshToken!.reveal()).toBe("refresh-2");
    expect(seen.grants).toEqual(["authorization_code", "refresh_token"]);

    expect(statSync(mcpTokenStorePath(env)).mode & 0o777).toBe(0o600);

    const out = logoutMcpServer("demo", env);
    expect(out.removed).toBe(true);
    expect(getMcpToken("demo", env)).toBeUndefined();
    expect(logoutMcpServer("demo", env).removed).toBe(false);
  });

  it("refuses a callback whose state does not match (CSRF) and stores nothing", async () => {
    const { base, seen } = await startAuthServer({ wrongState: true });
    const env = envFor();
    await expect(loginMcpServer({ server: "csrf", provider: provider(base), env, openBrowser: browser }))
      .rejects.toThrow(/state mismatch/);
    expect(seen.tokenCalls).toBe(0);
    expect(getMcpToken("csrf", env)).toBeUndefined();
  });

  it("surfaces a rejected refresh as an error and keeps the old token", async () => {
    const { base } = await startAuthServer({ rejectRefresh: true });
    const env = envFor();
    await loginMcpServer({ server: "dead", provider: provider(base), env, openBrowser: browser });
    await expect(refreshMcpServerToken({ server: "dead", env })).rejects.toBeInstanceOf(McpOAuthError);
    expect(getMcpToken("dead", env)!.accessToken.reveal()).toBe("access-1");
  });

  it("paste mode accepts the full redirect URL or a bare code, and rejects a forged state", async () => {
    const { base } = await startAuthServer();
    const env = envFor();
    let authorizeUrl = "";
    const viaRedirect = await loginMcpServer({
      server: "paste", provider: { ...provider(base), redirectUri: "http://127.0.0.1:9/cb" }, env, paste: true,
      log: (line) => { authorizeUrl = /https?:\/\/\S+/.exec(line)?.[0] ?? authorizeUrl; },
      readPaste: async () => {
        const first = await fetch(authorizeUrl, { redirect: "manual" });
        return first.headers.get("location")!;
      }
    });
    expect(viaRedirect.record.accessToken.reveal()).toBe("access-1");

    const { base: base2 } = await startAuthServer();
    await expect(loginMcpServer({
      server: "forged", provider: { ...provider(base2), redirectUri: "http://127.0.0.1:9/cb" }, env, paste: true,
      readPaste: async () => "http://127.0.0.1:9/cb?code=the-auth-code&state=forged"
    })).rejects.toThrow(/state mismatch/);
    await expect(loginMcpServer({ server: "empty", provider: provider(base2), env, paste: true, readPaste: async () => "  " }))
      .rejects.toThrow(/no authorization code/);
  });
});
