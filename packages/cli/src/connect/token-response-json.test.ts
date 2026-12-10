import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loginMcpServer, McpOAuthError, refreshMcpServerToken, type McpOAuthProvider } from "../chat/mcp-oauth.js";
import { getMcpToken, setMcpToken } from "../chat/mcp-token-store.js";
import { exchangeCodeForTokens, OAuthError, refreshTokens } from "./oauth-flow.js";
import type { ConnectOAuthProviderConfig } from "./providers.js";
import { RedactedSecret } from "./redacted-secret.js";

/**
 * A 2xx token answer whose body does not parse: the thrown error is the caller's own error class with a fixed message
 * and the status, carrying no body characters and no parser message (whose V8 form quotes the body), and no cause.
 * Local stubs only; the MCP login uses its injected callback driver.
 */

function nonJsonBody(): { body: string; marker: string } {
  const marker = `mk${randomBytes(8).toString("hex")}`;
  return { body: `<${marker}>`, marker };
}

function stubFetch(status: number, body: string): typeof fetch {
  return (async () => new Response(body, { status, headers: { "content-type": "application/json" } })) as unknown as typeof fetch;
}

function expectNoBodyRun(message: string, body: string): void {
  for (let i = 0; i + 6 <= body.length; i += 1) {
    expect(message).not.toContain(body.slice(i, i + 6));
  }
}

async function caught(run: () => Promise<unknown>): Promise<Error> {
  try {
    await run();
  } catch (error) {
    return error as Error;
  }
  throw new Error("expected a rejection");
}

const CONNECT_PROVIDER: ConnectOAuthProviderConfig = {
  vendor: "anthropic",
  clientId: "omega-test-client",
  authorizeUrl: "https://auth.example.test/oauth/authorize",
  tokenUrl: "https://auth.example.test/oauth/token",
  scopes: ["test:read"],
  confidence: "high"
};

const MCP_PROVIDER: McpOAuthProvider = {
  authorizeUrl: "https://auth.example.test/authorize",
  tokenUrl: "https://auth.example.test/token",
  clientId: "client-xyz",
  scopes: ["mcp.read"],
  resource: "https://mcp.example.test/"
};

describe("connect oauth-flow: token response JSON parse failure", () => {
  it("exchangeCodeForTokens: a 200 non-JSON answer throws OAuthError with fixed text", async () => {
    const { body, marker } = nonJsonBody();
    const error = await caught(() =>
      exchangeCodeForTokens({
        provider: CONNECT_PROVIDER,
        code: randomBytes(8).toString("hex"),
        verifier: randomBytes(16).toString("hex"),
        redirectUri: "http://127.0.0.1:1/callback",
        fetch: stubFetch(200, body),
        now: () => 0
      })
    );
    expect(error).toBeInstanceOf(OAuthError);
    expect(error.message).toBe("token exchange returned a response that is not JSON.");
    expect((error as OAuthError).status).toBe(200);
    expect(error.message).not.toContain(marker);
    expectNoBodyRun(error.message, body);
    expect(error.cause).toBeUndefined();
  });

  it("refreshTokens: a 200 non-JSON answer throws OAuthError with fixed text", async () => {
    const { body, marker } = nonJsonBody();
    const error = await caught(() =>
      refreshTokens({ provider: CONNECT_PROVIDER, refreshToken: randomBytes(12).toString("hex"), fetch: stubFetch(200, body), now: () => 0 })
    );
    expect(error).toBeInstanceOf(OAuthError);
    expect(error.message).toBe("token refresh returned a response that is not JSON.");
    expect(error.message).not.toContain(marker);
    expectNoBodyRun(error.message, body);
    expect(error.cause).toBeUndefined();
  });

  it("control: a valid JSON 200 answer still yields the token", async () => {
    const token = `tok${randomBytes(8).toString("hex")}`;
    const result = await refreshTokens({
      provider: CONNECT_PROVIDER,
      refreshToken: randomBytes(12).toString("hex"),
      fetch: stubFetch(200, JSON.stringify({ access_token: token, expires_in: 60 })),
      now: () => 0
    });
    expect(result.accessToken.reveal()).toBe(token);
  });
});

describe("mcp-oauth: token response JSON parse failure", () => {
  let home: string;
  let env: NodeJS.ProcessEnv;

  beforeEach(async () => {
    home = await mkdtemp(path.join(tmpdir(), "omega-token-response-json-"));
    env = { ...process.env, OMEGA_HOME: home };
  });
  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  function storeRefreshable(): void {
    setMcpToken(
      {
        server: "notion",
        binding: {
          resource: new URL(MCP_PROVIDER.resource!).href,
          issuer: new URL(MCP_PROVIDER.authorizeUrl).href,
          tokenUrl: new URL(MCP_PROVIDER.tokenUrl).href,
          clientId: MCP_PROVIDER.clientId
        },
        accessToken: new RedactedSecret(randomBytes(8).toString("hex"), "t"),
        refreshToken: new RedactedSecret(randomBytes(8).toString("hex"), "r"),
        tokenUrl: MCP_PROVIDER.tokenUrl,
        clientId: MCP_PROVIDER.clientId,
        updatedAt: new Date(0).toISOString(),
        source: "login"
      },
      env
    );
  }

  it("login code exchange: a 200 non-JSON answer throws McpOAuthError with fixed text", async () => {
    const { body, marker } = nonJsonBody();
    const error = await caught(() =>
      loginMcpServer({
        server: "notion",
        provider: MCP_PROVIDER,
        env,
        fetch: stubFetch(200, body),
        now: () => 0,
        openBrowser: () => undefined,
        driveCallback: (authorizeUrl) => ({ code: "CODE-1", state: new URL(authorizeUrl).searchParams.get("state") ?? "" })
      })
    );
    expect(error).toBeInstanceOf(McpOAuthError);
    expect(error.message).toContain("token exchange returned a response that is not JSON.");
    expect(error.message).not.toContain(marker);
    expectNoBodyRun(error.message, body);
    expect(error.cause).toBeUndefined();
  });

  it("refreshMcpServerToken: a 200 non-JSON answer throws McpOAuthError with fixed text", async () => {
    storeRefreshable();
    const { body, marker } = nonJsonBody();
    const error = await caught(() => refreshMcpServerToken({ server: "notion", env, fetch: stubFetch(200, body) }));
    expect(error).toBeInstanceOf(McpOAuthError);
    expect(error.message).toBe("token refresh returned a response that is not JSON.");
    expect((error as McpOAuthError).status).toBe(200);
    expect(error.message).not.toContain(marker);
    expectNoBodyRun(error.message, body);
    expect(error.cause).toBeUndefined();
  });

  it("control: a valid JSON 200 refresh answer still yields the token", async () => {
    storeRefreshable();
    const token = `tok${randomBytes(8).toString("hex")}`;
    const result = await refreshMcpServerToken({ server: "notion", env, fetch: stubFetch(200, JSON.stringify({ access_token: token })) });
    expect(result.record.accessToken.reveal()).toBe(token);
    expect(getMcpToken("notion", env)!.accessToken.reveal()).toBe(token);
  });
});
