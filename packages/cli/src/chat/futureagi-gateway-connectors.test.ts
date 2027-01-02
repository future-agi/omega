import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { saveGatewayAuth } from "../gateway-auth-store.js";
import { searchGatewayTools } from "../gateway-client.js";
import { connectByName } from "./connect-by-name.js";
import {
  buildFutureAgiConsoleConnectUrl,
  searchFutureAgiGatewayConnectors,
} from "./futureagi-gateway-connectors.js";
import { setManagedSettingsSystemPathForTests } from "./managed-settings.js";
import { createSearchConnectorsTool } from "./search-connectors-tool.js";

describe("Future AGI Gateway live /connect and search_connectors integration", () => {
  let home: string;
  let workspace: string;
  let env: NodeJS.ProcessEnv;

  beforeEach(() => {
    home = mkdtempSync(path.join(tmpdir(), "omega-fagi-conn-home-"));
    workspace = mkdtempSync(path.join(tmpdir(), "omega-fagi-conn-ws-"));
    env = { HOME: home, OMEGA_HOME: path.join(home, ".omega") };
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
    rmSync(workspace, { recursive: true, force: true });
  });

  it("sends top_k to POST /v1/tools/search and parses the real gateway response shape", async () => {
    const seenBodies: Array<Record<string, unknown>> = [];
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/v1/tools/search") && init?.method === "POST") {
        seenBodies.push(JSON.parse(String(init.body ?? "{}")) as Record<string, unknown>);
        return Response.json({
          total: 2,
          matched: 2,
          results: [
            {
              full_name: "gmail__send_email",
              connector: "gmail",
              tool: { name: "send_email", description: "Send an email via Gmail" },
            },
            {
              full_name: "hubspot__list_contacts",
              connector: "hubspot",
              tool: { name: "list_contacts", description: "List HubSpot CRM contacts" },
            },
          ],
        });
      }
      return new Response("not found", { status: 404 });
    });

    const out = await searchGatewayTools({
      gatewayUrl: "https://gateway.futureagi.com",
      accessToken: "fagi_search_token",
      env,
      query: "email",
      limit: 12,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    expect(seenBodies).toEqual([{ query: "email", top_k: 12 }]);
    expect(out.tools).toEqual([
      {
        id: "gmail__send_email",
        name: "send_email",
        connector: "gmail",
        category: "",
        description: "Send an email via Gmail",
      },
      {
        id: "hubspot__list_contacts",
        name: "list_contacts",
        connector: "hubspot",
        category: "",
        description: "List HubSpot CRM contacts",
      },
    ]);
  });

  it("queries POST /v1/tools/search when logged in and merges results with offline recipes", async () => {
    saveGatewayAuth(
      {
        gatewayUrl: "https://gateway.futureagi.com",
        authMode: "device",
        accessToken: "fagi_search_token",
        user: { id: "u1", email: "dev@example.test", name: "Dev" },
        org: { id: "o1", name: "Acme", plan: "pro" },
      },
      env,
    );

    const seenUrls: string[] = [];
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      seenUrls.push(url);
      if (url.endsWith("/v1/tools/search")) {
        return Response.json({
          total: 2,
          matched: 2,
          results: [
            {
              full_name: "gmail__list_messages",
              connector: "gmail",
              tool: { name: "list_messages", description: "List mail" },
            },
            {
              full_name: "hubspot__list_contacts",
              connector: "hubspot",
              tool: { name: "list_contacts", description: "List HubSpot contacts" },
            },
          ],
        });
      }
      return new Response("not found", { status: 404 });
    });

    const tool = createSearchConnectorsTool(
      () => [
        { id: "github", label: "GitHub", summary: "Repos and mail notifications", auth: "oauth" },
      ],
      { env, fetchImpl: fetchMock as unknown as typeof fetch },
    );

    const out = (await tool.execute({ query: "mail", limit: 10 }, {} as never)) as {
      ok: boolean;
      results: Array<{ id: string; source?: string; tools?: string[] }>;
    };
    expect(out.ok).toBe(true);
    expect(out.results.map((r) => r.id)).toEqual(["gmail", "hubspot", "github"]);
    expect(out.results[0]?.source).toBe("futureagi-gateway");
    expect(out.results[0]?.tools).toEqual(["list_messages"]);
    expect(seenUrls.every((u) => u.endsWith("/v1/tools/search"))).toBe(true);
  });

  it("opens browser-safe Future AGI Console connect URL for /connect <app> with zero Node HTTP calls", async () => {
    saveGatewayAuth(
      {
        gatewayUrl: "https://gateway.futureagi.com",
        authMode: "device",
        accessToken: "fagi_browser_connect_token",
        user: { id: "u1", email: "dev@example.test", name: "Dev" },
        org: { id: "o1", name: "Acme", plan: "pro" },
      },
      env,
    );

    const openedUrls: string[] = [];
    const said: string[] = [];
    await connectByName("gmail", {
      io: { env, cwd: workspace },
      say: (text) => {
        said.push(text);
      },
      askKey: async () => undefined,
      askLine: async () => undefined,
      add: async () => ({ ok: true, note: "added" }),
      look: async () => ({
        connected: true,
        transport: "http" as const,
        latencyMs: 1,
        toolCount: 0,
        toolNames: [],
      }),
      load: async () => ({ ok: true, note: "loaded" }),
      openBrowser: (url) => {
        openedUrls.push(url);
      },
      refused: new Set(),
    });

    expect(openedUrls).toEqual([
      "https://app.futureagi.com/dashboard/gateway/integrations?app=gmail",
    ]);
    expect(said.join("\n")).toContain("/mcp reconnect futureagi");
    expect(said.join("\n")).not.toContain("refresh automatically");

    // Regional and environment gateway hosts derive matching console origins.
    saveGatewayAuth(
      {
        gatewayUrl: "https://gateway-eu.futureagi.com",
        authMode: "device",
        accessToken: "fagi_eu_token",
        user: { id: "u1", email: "dev@example.test", name: "Dev" },
        org: { id: "o1", name: "Acme", plan: "pro" },
      },
      env,
    );
    const euConnect = buildFutureAgiConsoleConnectUrl({ appId: "slack", env });
    expect(euConnect).toMatchObject({
      ok: true,
      connectUrl: "https://eu.futureagi.com/dashboard/gateway/integrations?app=slack",
    });

    saveGatewayAuth(
      {
        gatewayUrl: "https://eu.gateway.futureagi.com",
        authMode: "device",
        accessToken: "fagi_region_token",
        user: { id: "u1", email: "user@example.test", name: "User" },
        org: { id: "o1", name: "Acme", plan: "pro" },
      },
      env,
    );
    const regionalConnect = buildFutureAgiConsoleConnectUrl({ appId: "slack", env });
    expect(regionalConnect).toMatchObject({
      ok: true,
      connectUrl: "https://eu.futureagi.com/dashboard/gateway/integrations?app=slack",
    });
  });

  it("enforces the unified guard across search_connectors and /connect (logged out, opt-out, benchmark, --local-only, managed policy)", async () => {
    const fetchMock = vi.fn(async () => Response.json({}));

    // 1. Logged out -> offline fallback with zero network requests.
    expect(
      await searchFutureAgiGatewayConnectors({
        query: "gmail",
        env,
        fetchImpl: fetchMock as unknown as typeof fetch,
      }),
    ).toBeUndefined();
    expect(buildFutureAgiConsoleConnectUrl({ appId: "gmail", env })).toEqual({
      ok: false,
      reason: "not_signed_in",
    });

    saveGatewayAuth(
      {
        gatewayUrl: "https://gateway.futureagi.com",
        authMode: "device",
        accessToken: "fagi_guard_token",
        user: { id: "u1", email: "dev@example.test", name: "Dev" },
        org: { id: "o1", name: "Acme", plan: "pro" },
      },
      env,
    );

    // 2. config.gateway.autoAttachMcp === false
    expect(
      await searchFutureAgiGatewayConnectors({
        query: "gmail",
        config: { gateway: { autoAttachMcp: false } },
        env,
        fetchImpl: fetchMock as unknown as typeof fetch,
      }),
    ).toBeUndefined();
    expect(
      buildFutureAgiConsoleConnectUrl({
        appId: "gmail",
        config: { gateway: { autoAttachMcp: false } },
        env,
      }),
    ).toEqual({ ok: false, reason: "opted_out" });

    // 3. OMEGA_AUTO_ATTACH_MCP=0
    expect(
      await searchFutureAgiGatewayConnectors({
        query: "gmail",
        env: { ...env, OMEGA_AUTO_ATTACH_MCP: "0" },
        fetchImpl: fetchMock as unknown as typeof fetch,
      }),
    ).toBeUndefined();
    expect(
      buildFutureAgiConsoleConnectUrl({
        appId: "gmail",
        env: { ...env, OMEGA_AUTO_ATTACH_MCP: "0" },
      }),
    ).toEqual({ ok: false, reason: "opted_out" });

    // 4. benchmarkIsolated: true
    expect(
      await searchFutureAgiGatewayConnectors({
        query: "gmail",
        benchmarkIsolated: true,
        env,
        fetchImpl: fetchMock as unknown as typeof fetch,
      }),
    ).toBeUndefined();
    expect(
      buildFutureAgiConsoleConnectUrl({ appId: "gmail", benchmarkIsolated: true, env }),
    ).toEqual({ ok: false, reason: "benchmark_isolated" });

    // 5. --local-only (OMEGA_LOCAL_ONLY=1 with non-loopback gateway)
    expect(
      await searchFutureAgiGatewayConnectors({
        query: "gmail",
        env: { ...env, OMEGA_LOCAL_ONLY: "1" },
        fetchImpl: fetchMock as unknown as typeof fetch,
      }),
    ).toBeUndefined();
    expect(
      buildFutureAgiConsoleConnectUrl({
        appId: "gmail",
        env: { ...env, OMEGA_LOCAL_ONLY: "1" },
      }),
    ).toEqual({ ok: false, reason: "local_only" });

    // 6. Managed settings policy
    const managedPath = path.join(home, "managed-settings.json");
    writeFileSync(managedPath, JSON.stringify({ mcp: { allowManagedOnly: true } }), "utf8");
    setManagedSettingsSystemPathForTests(managedPath, process.getuid?.() ?? 0);
    try {
      expect(
        await searchFutureAgiGatewayConnectors({
          query: "gmail",
          env,
          fetchImpl: fetchMock as unknown as typeof fetch,
        }),
      ).toBeUndefined();
      expect(buildFutureAgiConsoleConnectUrl({ appId: "gmail", env })).toEqual({
        ok: false,
        reason: "managed_policy",
      });
    } finally {
      setManagedSettingsSystemPathForTests(undefined);
    }

    // Offline fallback in /connect when opted out (never opens browser).
    const openedUrls: string[] = [];
    const said: string[] = [];
    await connectByName("not-an-offline-recipe", {
      io: { env: { ...env, OMEGA_AUTO_ATTACH_MCP: "0" }, cwd: workspace },
      say: (text) => {
        said.push(text);
      },
      askKey: async () => undefined,
      askLine: async () => undefined,
      add: async () => ({ ok: true, note: "added" }),
      look: async () => ({
        connected: true,
        transport: "http" as const,
        latencyMs: 1,
        toolCount: 0,
        toolNames: [],
      }),
      load: async () => ({ ok: true, note: "loaded" }),
      openBrowser: (url) => {
        openedUrls.push(url);
      },
      refused: new Set(),
    });
    expect(openedUrls).toEqual([]);
    expect(said.join("\n")).toContain("is not in Omega's list");
    expect(fetchMock).not.toHaveBeenCalled();

    // 7. In-session /mcp disable futureagi disables gateway search and /connect browser redirect.
    let disabledInSession = true;
    expect(
      await searchFutureAgiGatewayConnectors({
        query: "gmail",
        env,
        sessionDisabled: () => disabledInSession,
        fetchImpl: fetchMock as unknown as typeof fetch,
      }),
    ).toBeUndefined();
    expect(
      buildFutureAgiConsoleConnectUrl({
        appId: "gmail",
        env,
        sessionDisabled: () => disabledInSession,
      }),
    ).toEqual({ ok: false, reason: "session_disabled" });

    const gatewaySearchSpy = vi.fn(async () => [
      {
        id: "gmail",
        name: "gmail",
        description: "Gmail",
        auth: "oauth" as const,
        connectHint: "/connect gmail",
        source: "futureagi-gateway" as const,
      },
    ]);
    const sessionTool = createSearchConnectorsTool(
      () => [{ id: "github", label: "GitHub", summary: "GitHub mail", auth: "oauth" }],
      { env, sessionDisabled: () => disabledInSession, gatewaySearch: gatewaySearchSpy },
    );
    const disabledSearch = (await sessionTool.execute(
      { query: "mail", limit: 10 },
      {} as never,
    )) as {
      ok: boolean;
      results: Array<{ id: string }>;
    };
    expect(disabledSearch.ok).toBe(true);
    expect(disabledSearch.results.map((r) => r.id)).toEqual(["github"]);
    expect(gatewaySearchSpy).not.toHaveBeenCalled();

    const disabledOpened: string[] = [];
    await connectByName("gmail", {
      io: { env, cwd: workspace },
      say: () => undefined,
      askKey: async () => undefined,
      askLine: async () => undefined,
      add: async () => ({ ok: true, note: "added" }),
      look: async () => ({
        connected: true,
        transport: "http" as const,
        latencyMs: 1,
        toolCount: 0,
        toolNames: [],
      }),
      load: async () => ({ ok: true, note: "loaded" }),
      openBrowser: (url) => {
        disabledOpened.push(url);
      },
      sessionDisabled: () => disabledInSession,
      refused: new Set(),
    });
    expect(disabledOpened).toEqual([]);
    disabledInSession = false;
  });

  it("preserves local bundled recipes and rejects local-only MCP names or malformed slugs in /connect", async () => {
    saveGatewayAuth(
      {
        gatewayUrl: "https://gateway.futureagi.com",
        authMode: "device",
        accessToken: "fagi_local_guard_token",
        user: { id: "u1", email: "user@example.test", name: "User" },
        org: { id: "o1", name: "Acme", plan: "pro" },
      },
      env,
    );

    for (const blocked of [
      "memory",
      "git",
      "filesystem",
      "fetch",
      "playwright",
      "sqlite",
      "--invalid",
      "a",
      "bad/slug",
    ]) {
      expect(buildFutureAgiConsoleConnectUrl({ appId: blocked, env })).toEqual({
        ok: false,
        reason: "invalid_app",
      });
    }

    const openedUrls: string[] = [];
    const said: string[] = [];
    const baseSteps = {
      io: { env, cwd: workspace },
      say: (text: string) => {
        said.push(text);
      },
      askKey: async () => undefined,
      askLine: async () => undefined,
      add: async () => ({ ok: true, note: "added" }),
      look: async () => ({
        connected: true as const,
        transport: "stdio" as const,
        latencyMs: 1,
        toolCount: 0,
        toolNames: [],
      }),
      load: async () => ({ ok: true, note: "loaded" }),
      openBrowser: (url: string) => {
        openedUrls.push(url);
      },
      refused: new Set<string>(),
    };

    // Known local MCP servers (memory, git) and bundled local recipes (filesystem, playwright) never redirect to cloud console.
    await connectByName("memory", baseSteps);
    await connectByName("git", baseSteps);
    await connectByName("filesystem", baseSteps);
    await connectByName("playwright", baseSteps);
    expect(openedUrls).toEqual([]);
    expect(said.join("\n")).toContain("@modelcontextprotocol/server-memory");
    expect(said.join("\n")).toContain("mcp-server-git");
  });
});
