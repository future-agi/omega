import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { removeGatewayCredentialOnly, removeProviderCredential } from "../auth/keyring.js";
import { clearGatewayAuth, loadGatewayAuth, saveGatewayAuth } from "../gateway-auth-store.js";
import { loadChatConfig, userChatConfigPath } from "./config.js";
import {
  FUTUREAGI_MCP_SERVER_NAME,
  FUTUREAGI_SEARCH_META_TOOLS,
  allowedFutureAgiActionOrigins,
  buildAutoAttachedFutureAgiMcpServer,
  canUseFutureAgiGatewayMcp,
  cleanupFutureAgiMcpOnSignOut,
  clearCachedFutureAgiMcpSummary,
  deriveFutureAgiConsoleOrigin,
  deriveFutureAgiOrigins,
  fallbackFutureAgiMcpOAuthLogin,
  fetchFutureAgiGatewayMcpSummary,
  formatFutureAgiConnectedAppsSummary,
  hasMcpOAuthResourceMetadataChallenge,
  isFutureAgiAutoAttachMcpDisabled,
  mergeAutoAttachedFutureAgiMcpServer,
  resolveFutureAgiManagedBearerToken,
  resolveFutureAgiStoredOAuthToken,
} from "./futureagi-gateway-mcp.js";
import { setManagedSettingsSystemPathForTests } from "./managed-settings.js";
import { loadChatMcpTools } from "./mcp-bridge.js";
import {
  FUTUREAGI_MCP_OAUTH_OWNER_FILENAME,
  getMcpToken,
  mcpTokenStorePath,
} from "./mcp-token-store.js";
import { computeMcpSmartRoutingPlan } from "./mcp-tool-selection.js";
import { createGatewaySignIn } from "./tui/gateway-sign-in.js";
import { createOAuthLoginGate } from "./tui/oauth-login-relay.js";

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

async function startHttpServer(
  handler: (req: IncomingMessage, res: ServerResponse, baseUrl: string) => Promise<void> | void,
): Promise<{ readonly baseUrl: string; readonly close: () => Promise<void> }> {
  let baseUrl = "";
  const server = createServer((req, res) => {
    void Promise.resolve(handler(req, res, baseUrl)).catch((err: unknown) => {
      if (!res.headersSent) {
        res.statusCode = 500;
        res.end(err instanceof Error ? err.message : String(err));
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${port}`;
  return {
    baseUrl,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe("Future AGI Gateway in-memory auto-attach MCP", () => {
  let home: string;
  let workspace: string;
  let env: NodeJS.ProcessEnv;
  const closers: Array<() => Promise<void>> = [];

  beforeEach(() => {
    home = mkdtempSync(path.join(tmpdir(), "omega-fagi-mcp-home-"));
    workspace = mkdtempSync(path.join(tmpdir(), "omega-fagi-mcp-ws-"));
    env = { HOME: home, OMEGA_HOME: path.join(home, ".omega") };
    clearCachedFutureAgiMcpSummary();
  });

  afterEach(async () => {
    while (closers.length > 0) {
      await closers.pop()!().catch(() => undefined);
    }
    clearCachedFutureAgiMcpSummary();
    rmSync(home, { recursive: true, force: true });
    rmSync(workspace, { recursive: true, force: true });
  });

  it("derives console, API, and allowed action origins cleanly from Future AGI gateway hosts", () => {
    expect(deriveFutureAgiOrigins("https://gateway.futureagi.com")).toMatchObject({
      gatewayOrigin: "https://gateway.futureagi.com",
      consoleOrigin: "https://app.futureagi.com",
      apiOrigin: "https://api.futureagi.com",
    });
    expect(deriveFutureAgiConsoleOrigin("https://gateway-eu.futureagi.com")).toBe(
      "https://eu.futureagi.com",
    );
    expect(deriveFutureAgiConsoleOrigin("https://eu.gateway.futureagi.com")).toBe(
      "https://eu.futureagi.com",
    );
    const allowed = allowedFutureAgiActionOrigins("https://gateway.futureagi.com");
    expect(allowed.has("https://app.futureagi.com")).toBe(true);
    expect(allowed.has("https://api.futureagi.com")).toBe(true);
    expect(allowed.has("https://gateway.futureagi.com")).toBe(true);
    expect(allowed.has("https://evil.example")).toBe(false);
  });

  it("synthesizes in-memory futureagi MCP server when signed in, respecting user overrides and opt-out flags", () => {
    expect(buildAutoAttachedFutureAgiMcpServer({ env })).toBeUndefined();

    const syntheticToken = "fagi_test_bearer_value_never_in_config";
    saveGatewayAuth(
      {
        gatewayUrl: "https://gateway.example.test",
        authMode: "device",
        accessToken: syntheticToken,
        user: { id: "u1", email: "dev@example.test", name: "Dev" },
        org: { id: "o1", name: "Acme", plan: "pro" },
      },
      env,
    );

    const attached = buildAutoAttachedFutureAgiMcpServer({ env });
    expect(attached).toEqual({
      name: FUTUREAGI_MCP_SERVER_NAME,
      url: "https://gateway.example.test/mcp",
      transport: "http",
      deferLoading: true,
      eagerTools: FUTUREAGI_SEARCH_META_TOOLS,
      trusted: false,
      managedGatewayMcp: true,
    });
    // Token is never placed on the synthesized config object.
    expect(JSON.stringify(attached)).not.toContain(syntheticToken);

    // Explicit user-defined "futureagi" server (case-insensitive) always wins.
    const userOverride = [{ name: "FutureAGI", url: "https://custom.example.test/mcp" }];
    expect(mergeAutoAttachedFutureAgiMcpServer(userOverride, { env })).toEqual(userOverride);

    // Opt-out via config.gateway.autoAttachMcp === false.
    expect(isFutureAgiAutoAttachMcpDisabled({ gateway: { autoAttachMcp: false } }, env)).toBe(true);
    expect(
      buildAutoAttachedFutureAgiMcpServer({ config: { gateway: { autoAttachMcp: false } }, env }),
    ).toBeUndefined();

    // Opt-out via OMEGA_AUTO_ATTACH_MCP=0 (and false/off/no).
    for (const val of ["0", "false", "OFF", "no"]) {
      expect(
        buildAutoAttachedFutureAgiMcpServer({ env: { ...env, OMEGA_AUTO_ATTACH_MCP: val } }),
      ).toBeUndefined();
    }

    // Benchmark isolation & session disable skip auto-attach.
    expect(buildAutoAttachedFutureAgiMcpServer({ env, benchmarkIsolated: true })).toBeUndefined();
    expect(buildAutoAttachedFutureAgiMcpServer({ env, sessionDisabled: true })).toBeUndefined();

    // --local-only blocks non-loopback gateway auto-attach, but allows loopback.
    expect(
      buildAutoAttachedFutureAgiMcpServer({ env: { ...env, OMEGA_LOCAL_ONLY: "1" } }),
    ).toBeUndefined();
    saveGatewayAuth(
      {
        gatewayUrl: "http://127.0.0.1:4321",
        authMode: "api_key",
        accessToken: syntheticToken,
        user: { id: "u1", email: "dev@example.test", name: "Dev" },
        org: { id: "o1", name: "Acme", plan: "pro" },
      },
      env,
    );
    expect(
      buildAutoAttachedFutureAgiMcpServer({ env: { ...env, OMEGA_LOCAL_ONLY: "1" } })?.url,
    ).toBe("http://127.0.0.1:4321/mcp");

    // Never writes ~/.omega/config.json.
    expect(existsSync(userChatConfigPath(env))).toBe(false);
  });

  it("enforces managed MCP settings policy inside the unified guard", () => {
    saveGatewayAuth(
      {
        gatewayUrl: "https://gateway.futureagi.com",
        authMode: "device",
        accessToken: "fagi_policy_token",
        user: { id: "u1", email: "dev@example.test", name: "Dev" },
        org: { id: "o1", name: "Acme", plan: "pro" },
      },
      env,
    );

    const managedPath = path.join(home, "managed-settings.json");
    writeFileSync(
      managedPath,
      JSON.stringify({
        mcp: {
          allowManagedOnly: true,
        },
      }),
      "utf8",
    );
    setManagedSettingsSystemPathForTests(managedPath, process.getuid?.() ?? 0);
    try {
      const guard = canUseFutureAgiGatewayMcp({ env });
      expect(guard.allowed).toBe(false);
      if (!guard.allowed) {
        expect(guard.reason).toBe("managed_policy");
      }
      expect(buildAutoAttachedFutureAgiMcpServer({ env })).toBeUndefined();
    } finally {
      setManagedSettingsSystemPathForTests(undefined);
    }
  });

  it("honors config.gateway.autoAttachMcp: false from user config and never lets project config override user opt-out", () => {
    const userCfgPath = userChatConfigPath(env);
    mkdirSync(path.dirname(userCfgPath), { recursive: true });
    writeFileSync(
      userCfgPath,
      JSON.stringify({ gateway: { autoAttachMcp: false } }, null, 2),
      "utf8",
    );
    mkdirSync(path.join(workspace, ".omega"), { recursive: true });
    writeFileSync(
      path.join(workspace, ".omega", "config.json"),
      JSON.stringify({ gateway: { autoAttachMcp: true } }, null, 2),
      "utf8",
    );

    const loaded = loadChatConfig(workspace, env);
    expect(loaded.gateway?.autoAttachMcp).toBe(false);
  });

  it("keeps search_tools / describe_tool / call_tool eager while deferring large org catalogs", () => {
    const server = {
      name: FUTUREAGI_MCP_SERVER_NAME,
      deferLoading: true,
      eagerTools: FUTUREAGI_SEARCH_META_TOOLS,
    };
    const mcpTools = [
      { name: "futureagi_search_tools", description: "Search tools" },
      { name: "futureagi_describe_tool", description: "Describe tool" },
      { name: "futureagi_call_tool", description: "Call tool" },
      ...Array.from({ length: 25 }, (_, i) => ({
        name: `futureagi_gmail__op_${i}`,
        description: `Gmail operation ${i}`,
      })),
    ];
    const plan = computeMcpSmartRoutingPlan({ mcpTools, servers: [server] });
    expect(plan.eagerToolNames).toEqual([
      "futureagi_search_tools",
      "futureagi_describe_tool",
      "futureagi_call_tool",
    ]);
    expect(plan.deferredToolNames).toHaveLength(25);
  });

  it("attaches ${gatewayUrl}/mcp in memory using saved gateway Bearer token without writing config.json", async () => {
    const bearer = "fagi_live_jwt_never_written_to_config";
    const seenAuthHeaders: string[] = [];
    const srv = await startHttpServer(async (req, res) => {
      if (req.url === "/v1/key" && req.method === "GET") {
        seenAuthHeaders.push(req.headers.authorization ?? "");
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify({
            mcp: {
              endpoint: "/mcp",
              connected_apps: [
                { id: "gmail", name: "Gmail", status: "connected" },
                { id: "slack", name: "Slack", status: "connected" },
              ],
              virtual_servers: [{ slug: "default", name: "Default", tool_count: 14 }],
            },
          }),
        );
        return;
      }
      if (req.url === "/mcp" && req.method === "POST") {
        seenAuthHeaders.push(req.headers.authorization ?? "");
        const body = JSON.parse(await readBody(req)) as {
          id?: number;
          method?: string;
          params?: { name?: string };
        };
        res.setHeader("content-type", "application/json");
        if (body.method === "initialize") {
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: body.id,
              result: {
                protocolVersion: "2025-06-18",
                capabilities: { tools: {} },
                serverInfo: { name: "futureagi-mcp", version: "1.0.0" },
              },
            }),
          );
          return;
        }
        if (body.method === "tools/list") {
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: body.id,
              result: {
                tools: [
                  {
                    name: "search_tools",
                    description: "Search connected app tools",
                    inputSchema: { type: "object", properties: { query: { type: "string" } } },
                  },
                  {
                    name: "gmail__list_messages",
                    description: "List Gmail messages",
                    inputSchema: { type: "object", properties: {} },
                  },
                ],
              },
            }),
          );
          return;
        }
        if (body.method === "tools/call") {
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: body.id,
              result: { content: [{ type: "text", text: "ok:messages" }] },
            }),
          );
          return;
        }
        res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: {} }));
        return;
      }
      res.statusCode = 404;
      res.end();
    });
    closers.push(srv.close);

    saveGatewayAuth(
      {
        gatewayUrl: srv.baseUrl,
        authMode: "device",
        accessToken: bearer,
        user: { id: "u1", email: "dev@example.test", name: "Dev" },
        org: { id: "o1", name: "Acme", plan: "pro" },
      },
      env,
    );

    const summary = await fetchFutureAgiGatewayMcpSummary({ env });
    expect(summary?.connectedApps.map((a) => a.name)).toEqual(["Gmail", "Slack"]);
    expect(formatFutureAgiConnectedAppsSummary(summary, 2)).toContain(
      "2 connected apps (Gmail, Slack)",
    );

    const servers = mergeAutoAttachedFutureAgiMcpServer([], { env });
    const bridged = await loadChatMcpTools(servers, { env });
    expect(bridged.diagnostics[0]?.status).toBe("imported");
    expect(bridged.tools.map((t) => t.name)).toEqual([
      "futureagi_search_tools",
      "futureagi_gmail__list_messages",
    ]);
    expect(seenAuthHeaders.every((h) => h === `Bearer ${bearer}`)).toBe(true);
    expect(existsSync(userChatConfigPath(env))).toBe(false);
  });

  it("handles /v1/key without an mcp block gracefully and respects bounded timeout", async () => {
    const srv = await startHttpServer((req, res) => {
      if (req.url === "/v1/key") {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ credits: { remaining: 100 } }));
        return;
      }
      res.statusCode = 404;
      res.end();
    });
    closers.push(srv.close);

    saveGatewayAuth(
      {
        gatewayUrl: srv.baseUrl,
        authMode: "device",
        accessToken: "fagi_no_mcp_block",
        user: { id: "u1", email: "dev@example.test", name: "Dev" },
        org: { id: "o1", name: "Acme", plan: "pro" },
      },
      env,
    );

    const summary = await fetchFutureAgiGatewayMcpSummary({ env });
    expect(summary?.connectedApps).toEqual([]);
    expect(formatFutureAgiConnectedAppsSummary(summary, 12)).toBe(
      "Future AGI MCP ready · 12 tools ready",
    );

    // Bounded timeout aborts a hanging /v1/key call cleanly instead of stalling.
    const hangingFetch = vi.fn(
      (_input: string | URL | Request, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new DOMException("Aborted", "AbortError"));
          });
        }),
    );
    clearCachedFutureAgiMcpSummary();
    const start = Date.now();
    const timedOut = await fetchFutureAgiGatewayMcpSummary({
      env,
      timeoutMs: 60,
      fetchImpl: hangingFetch as unknown as typeof fetch,
    });
    expect(Date.now() - start).toBeLessThan(1_500);
    expect(timedOut?.connectedApps).toEqual([]);
  });

  it("completes createGatewaySignIn immediately without blocking on a slow onSaved() callback", async () => {
    const srv = await startHttpServer((req, res) => {
      if (req.url === "/v1/models") {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ data: [{ id: "openai/gpt-4.1-mini", provider: "openai" }] }));
        return;
      }
      if (req.url === "/v1/auth/whoami") {
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify({
            user: { id: "u1", email: "dev@example.test", name: "Dev" },
            org: { id: "o1", name: "Acme", plan: "pro" },
            default_model: "openai/gpt-4.1-mini",
          }),
        );
        return;
      }
      res.statusCode = 404;
      res.end();
    });
    closers.push(srv.close);

    let onSavedInvoked = false;
    let releaseOnSaved: (() => void) | undefined;
    const signIn = createGatewaySignIn({
      env: { ...env, OMEGA_GATEWAY_URL: srv.baseUrl },
      gate: createOAuthLoginGate(),
      openBrowser: vi.fn(),
      onSaved: () => {
        onSavedInvoked = true;
        return new Promise<void>((resolve) => {
          releaseOnSaved = resolve;
        });
      },
    });

    const result = await signIn.key("fagi_live_key_nonblocking", srv.baseUrl);
    expect(result.ok).toBe(true);
    expect(onSavedInvoked).toBe(true);
    releaseOnSaved?.();
  });

  it("falls back to OAuth 2.1 PKCE on 401 resource_metadata, isolates tokens across user switches, and cleans up on sign-out", async () => {
    const jwtToken = "fagi_device_jwt_rejected_by_older_gateway";
    const oauthToken = "fagi_mcp_oauth_pkce_token_987";
    const issuedAuthCode = "code_pkce_42";

    const srv = await startHttpServer(async (req, res, baseUrl) => {
      if (req.url === "/mcp" && req.method === "POST") {
        const auth = req.headers.authorization ?? "";
        if (auth !== `Bearer ${oauthToken}`) {
          res.statusCode = 401;
          res.setHeader(
            "www-authenticate",
            `Bearer resource_metadata="${baseUrl}/.well-known/oauth-protected-resource/mcp", scope="mcp:tools"`,
          );
          res.end("Unauthorized");
          return;
        }
        const body = JSON.parse(await readBody(req)) as { id?: number; method?: string };
        res.setHeader("content-type", "application/json");
        if (body.method === "initialize") {
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: body.id,
              result: {
                protocolVersion: "2025-06-18",
                capabilities: { tools: {} },
                serverInfo: { name: "fagi-oauth", version: "1" },
              },
            }),
          );
          return;
        }
        if (body.method === "tools/list") {
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: body.id,
              result: {
                tools: [
                  {
                    name: "linear__list_issues",
                    description: "List Linear issues",
                    inputSchema: { type: "object" },
                  },
                ],
              },
            }),
          );
          return;
        }
        res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: {} }));
        return;
      }
      if (req.url === "/.well-known/oauth-protected-resource/mcp" && req.method === "GET") {
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify({
            resource: `${baseUrl}/mcp`,
            authorization_servers: [baseUrl],
            scopes_supported: ["mcp:tools"],
          }),
        );
        return;
      }
      if (req.url === "/.well-known/oauth-authorization-server" && req.method === "GET") {
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify({
            issuer: baseUrl,
            authorization_endpoint: `${baseUrl}/oauth/authorize`,
            token_endpoint: `${baseUrl}/oauth/token`,
            registration_endpoint: `${baseUrl}/oauth/register`,
            code_challenge_methods_supported: ["S256"],
          }),
        );
        return;
      }
      if (req.url === "/oauth/register" && req.method === "POST") {
        res.statusCode = 201;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ client_id: "dyn_client_1", token_endpoint_auth_method: "none" }));
        return;
      }
      if (req.url === "/oauth/token" && req.method === "POST") {
        const raw = await readBody(req);
        const params = new URLSearchParams(raw);
        expect(params.get("code")).toBe(issuedAuthCode);
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify({
            access_token: oauthToken,
            token_type: "Bearer",
            expires_in: 3600,
            scope: "mcp:tools",
          }),
        );
        return;
      }
      res.statusCode = 404;
      res.end();
    });
    closers.push(srv.close);

    // User A signs in and completes OAuth 2.1 fallback.
    saveGatewayAuth(
      {
        gatewayUrl: srv.baseUrl,
        authMode: "device",
        accessToken: jwtToken,
        user: { id: "user-a", email: "a@example.test", name: "User A" },
        org: { id: "org-a", name: "Org A", plan: "pro" },
      },
      env,
    );

    const servers = mergeAutoAttachedFutureAgiMcpServer([], { env });
    const fallbackSpy = vi.fn(async ({ serverName, serverUrl, error, scopes }) => {
      expect(hasMcpOAuthResourceMetadataChallenge(error)).toBe(true);
      expect(scopes).toEqual(["mcp:tools"]);
      return await fallbackFutureAgiMcpOAuthLogin({
        serverName,
        serverUrl,
        env,
        scopes,
        openBrowser: (authorizeUrl) => {
          const parsed = new URL(authorizeUrl);
          const redirectUri = parsed.searchParams.get("redirect_uri")!;
          const state = parsed.searchParams.get("state")!;
          void fetch(
            `${redirectUri}?code=${encodeURIComponent(issuedAuthCode)}&state=${encodeURIComponent(state)}`,
          ).catch(() => undefined);
        },
      });
    });

    const bridged = await loadChatMcpTools(servers, { env }, { onMcpOAuthFallback: fallbackSpy });
    expect(fallbackSpy).toHaveBeenCalledTimes(1);
    expect(bridged.diagnostics[0]?.status).toBe("imported");
    expect(bridged.tools.map((t) => t.name)).toEqual(["futureagi_linear__list_issues"]);

    // Token saved ONLY in 0600 mcp-tokens.json, NEVER in config.json.
    expect(getMcpToken(FUTUREAGI_MCP_SERVER_NAME, env)).toBeDefined();
    expect(existsSync(mcpTokenStorePath(env))).toBe(true);
    expect(existsSync(userChatConfigPath(env))).toBe(false);
    expect(readFileSync(mcpTokenStorePath(env), "utf8")).toContain("dyn_client_1");

    // User A resolves User A's bound OAuth token.
    const managedServer = servers[0]!;
    expect(resolveFutureAgiStoredOAuthToken(managedServer, env)?.token).toBe(oauthToken);

    // User B signs in on the SAME gateway: User B must NEVER inherit User A's OAuth token!
    const userBToken = "fagi_user_b_fresh_jwt";
    saveGatewayAuth(
      {
        gatewayUrl: srv.baseUrl,
        authMode: "device",
        accessToken: userBToken,
        user: { id: "user-b", email: "b@example.test", name: "User B" },
        org: { id: "org-b", name: "Org B", plan: "pro" },
      },
      env,
    );
    expect(resolveFutureAgiStoredOAuthToken(managedServer, env)).toBeUndefined();
    expect(getMcpToken(FUTUREAGI_MCP_SERVER_NAME, env)).toBeUndefined();
    const resolvedForB = resolveFutureAgiManagedBearerToken(managedServer, env);
    expect(resolvedForB?.source).toBe("gateway_auth");
    expect(resolvedForB?.token).toBe(userBToken);

    // Sign-out cleanup deletes stored OAuth token and clears summary cache.
    await fallbackFutureAgiMcpOAuthLogin({
      serverName: FUTUREAGI_MCP_SERVER_NAME,
      serverUrl: `${srv.baseUrl}/mcp`,
      env,
      scopes: ["mcp:tools"],
      openBrowser: (authorizeUrl) => {
        const parsed = new URL(authorizeUrl);
        const redirectUri = parsed.searchParams.get("redirect_uri")!;
        const state = parsed.searchParams.get("state")!;
        void fetch(
          `${redirectUri}?code=${encodeURIComponent(issuedAuthCode)}&state=${encodeURIComponent(state)}`,
        ).catch(() => undefined);
      },
    });
    expect(getMcpToken(FUTUREAGI_MCP_SERVER_NAME, env)).toBeDefined();
    cleanupFutureAgiMcpOnSignOut(env, srv.baseUrl);
    expect(getMcpToken(FUTUREAGI_MCP_SERVER_NAME, env)).toBeUndefined();
  });

  it("aborts an active 401 OAuth loopback fallback immediately on AbortSignal without writing a token", async () => {
    const srv = await startHttpServer(async (req, res, baseUrl) => {
      res.setHeader("content-type", "application/json");
      if (req.url === "/mcp" && req.method === "POST") {
        res.statusCode = 401;
        res.setHeader(
          "www-authenticate",
          `Bearer resource_metadata="${baseUrl}/.well-known/oauth-protected-resource/mcp", scope="mcp:tools"`,
        );
        res.end(JSON.stringify({ error: "unauthorized" }));
        return;
      }
      if (req.url === "/.well-known/oauth-protected-resource/mcp") {
        res.end(JSON.stringify({ resource: `${baseUrl}/mcp`, authorization_servers: [baseUrl] }));
        return;
      }
      if (req.url === "/.well-known/oauth-authorization-server") {
        res.end(
          JSON.stringify({
            issuer: baseUrl,
            authorization_endpoint: `${baseUrl}/oauth/authorize`,
            token_endpoint: `${baseUrl}/oauth/token`,
            registration_endpoint: `${baseUrl}/oauth/register`,
            response_types_supported: ["code"],
            grant_types_supported: ["authorization_code"],
            code_challenge_methods_supported: ["S256"],
          }),
        );
        return;
      }
      if (req.url === "/oauth/register" && req.method === "POST") {
        const body = JSON.parse(await readBody(req)) as { redirect_uris?: string[] };
        res.statusCode = 201;
        res.end(
          JSON.stringify({
            client_id: "dyn_abort_client",
            redirect_uris: body.redirect_uris ?? [],
            token_endpoint_auth_method: "none",
          }),
        );
        return;
      }
      res.statusCode = 404;
      res.end();
    });
    closers.push(srv.close);

    saveGatewayAuth(
      {
        gatewayUrl: srv.baseUrl,
        authMode: "device",
        accessToken: "fagi_abort_jwt",
        user: { id: "user-abort", email: "abort@example.test", name: "Abort User" },
        org: { id: "org-abort", name: "Org Abort", plan: "pro" },
      },
      env,
    );

    const servers = mergeAutoAttachedFutureAgiMcpServer([], { env });
    const ac = new AbortController();
    const startedAt = Date.now();
    const bridged = await loadChatMcpTools(
      servers,
      { env },
      {
        signal: ac.signal,
        onMcpOAuthFallback: async ({ serverName, serverUrl, scopes, signal }) =>
          await fallbackFutureAgiMcpOAuthLogin({
            serverName,
            serverUrl,
            env,
            scopes,
            ...(signal !== undefined ? { signal } : {}),
            openBrowser: () => {
              // Simulate a user signing out while the browser OAuth wait is still open.
              setTimeout(() => ac.abort(), 30);
            },
          }),
      },
    );
    const elapsedMs = Date.now() - startedAt;
    expect(elapsedMs).toBeLessThan(2_000);
    expect(bridged.diagnostics[0]?.status).toBe("unavailable");
    expect(getMcpToken(FUTUREAGI_MCP_SERVER_NAME, env)).toBeUndefined();
    expect(existsSync(path.join(env.OMEGA_HOME!, FUTUREAGI_MCP_OAUTH_OWNER_FILENAME))).toBe(false);
  });

  it("removes futureagi OAuth token and owner sidecar across CLI logout helpers", async () => {
    const issuedAuthCode = "code_cli_logout_1";
    const srv = await startHttpServer(async (req, res, baseUrl) => {
      res.setHeader("content-type", "application/json");
      if (req.url === "/.well-known/oauth-protected-resource/mcp") {
        res.end(JSON.stringify({ resource: `${baseUrl}/mcp`, authorization_servers: [baseUrl] }));
        return;
      }
      if (req.url === "/.well-known/oauth-authorization-server") {
        res.end(
          JSON.stringify({
            issuer: baseUrl,
            authorization_endpoint: `${baseUrl}/oauth/authorize`,
            token_endpoint: `${baseUrl}/oauth/token`,
            registration_endpoint: `${baseUrl}/oauth/register`,
            response_types_supported: ["code"],
            grant_types_supported: ["authorization_code"],
            code_challenge_methods_supported: ["S256"],
          }),
        );
        return;
      }
      if (req.url === "/oauth/register" && req.method === "POST") {
        const body = JSON.parse(await readBody(req)) as { redirect_uris?: string[] };
        res.statusCode = 201;
        res.end(
          JSON.stringify({
            client_id: "dyn_logout_client",
            redirect_uris: body.redirect_uris ?? [],
            token_endpoint_auth_method: "none",
          }),
        );
        return;
      }
      if (req.url === "/oauth/token" && req.method === "POST") {
        res.end(
          JSON.stringify({
            access_token: "mcp_logout_token",
            token_type: "Bearer",
            expires_in: 3600,
            scope: "mcp:tools",
          }),
        );
        return;
      }
      res.statusCode = 404;
      res.end();
    });
    closers.push(srv.close);

    const ownerFile = path.join(env.OMEGA_HOME!, FUTUREAGI_MCP_OAUTH_OWNER_FILENAME);
    const seedSignedInWithOAuth = async (): Promise<void> => {
      saveGatewayAuth(
        {
          gatewayUrl: srv.baseUrl,
          authMode: "device",
          accessToken: "fagi_logout_jwt",
          user: { id: "user-l", email: "logout@example.test", name: "Logout User" },
          org: { id: "org-l", name: "Org Logout", plan: "pro" },
        },
        env,
      );
      const res = await fallbackFutureAgiMcpOAuthLogin({
        serverName: FUTUREAGI_MCP_SERVER_NAME,
        serverUrl: `${srv.baseUrl}/mcp`,
        env,
        scopes: ["mcp:tools"],
        openBrowser: (authorizeUrl) => {
          const parsed = new URL(authorizeUrl);
          const redirectUri = parsed.searchParams.get("redirect_uri")!;
          const state = parsed.searchParams.get("state")!;
          void fetch(
            `${redirectUri}?code=${encodeURIComponent(issuedAuthCode)}&state=${encodeURIComponent(state)}`,
          ).catch(() => undefined);
        },
      });
      expect(res.ok).toBe(true);
      expect(getMcpToken(FUTUREAGI_MCP_SERVER_NAME, env)).toBeDefined();
      expect(existsSync(ownerFile)).toBe(true);
    };

    // 1. omega logout / omega auth logout (removeGatewayCredentialOnly)
    await seedSignedInWithOAuth();
    expect(removeGatewayCredentialOnly(env)).toBe(true);
    expect(loadGatewayAuth(env)).toBeUndefined();
    expect(getMcpToken(FUTUREAGI_MCP_SERVER_NAME, env)).toBeUndefined();
    expect(existsSync(ownerFile)).toBe(false);

    // 2. omega auth remove future-agi (removeProviderCredential)
    await seedSignedInWithOAuth();
    expect(removeProviderCredential("future-agi", env).removed).toBe(true);
    expect(loadGatewayAuth(env)).toBeUndefined();
    expect(getMcpToken(FUTUREAGI_MCP_SERVER_NAME, env)).toBeUndefined();
    expect(existsSync(ownerFile)).toBe(false);

    // 3. clearGatewayAuth
    await seedSignedInWithOAuth();
    expect(clearGatewayAuth(env)).toBe(true);
    expect(loadGatewayAuth(env)).toBeUndefined();
    expect(getMcpToken(FUTUREAGI_MCP_SERVER_NAME, env)).toBeUndefined();
    expect(existsSync(ownerFile)).toBe(false);
  });
});
